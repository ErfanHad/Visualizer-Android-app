# =========================================================
# 720p MP3 Visualizer (Minimal - with requested tweaks)
# Single cell for Google Colab
# =========================================================

!pip -q install "moviepy>=2.1,<3" mutagen librosa pillow numpy soundfile arabic-reshaper python-bidi

import os
import math
import queue
import subprocess
import tempfile
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from PIL import Image, ImageFilter, ImageEnhance, ImageDraw, ImageFont, ImageOps, features
import re
from mutagen import File as MutagenFile
from mutagen.mp3 import MP3
from mutagen.id3 import ID3, TIT2, TPE1
import librosa
from scipy.ndimage import median_filter
from tqdm.auto import tqdm
from moviepy import AudioFileClip
from moviepy.config import FFMPEG_BINARY
from google.colab import drive, files
import shutil
from io import BytesIO

# -----------------------------
# 1) Take the MP3 from Google Drive
# -----------------------------
# Edit this: either the full path of one MP3 file, or a folder
# (then the most recently modified .mp3 inside it is used).
DRIVE_INPUT = "/content/drive/MyDrive/Music Visualizer/input"

if not os.path.isdir("/content/drive/MyDrive"):
    drive.mount("/content/drive")

if os.path.isdir(DRIVE_INPUT):
    candidates = [
        os.path.join(DRIVE_INPUT, name)
        for name in os.listdir(DRIVE_INPUT)
        if name.lower().endswith(".mp3") and not name.startswith(".")
    ]
    if not candidates:
        raise FileNotFoundError(f"No .mp3 file found in the Drive folder: {DRIVE_INPUT}")
    drive_song = max(candidates, key=os.path.getmtime)
elif os.path.isfile(DRIVE_INPUT):
    drive_song = DRIVE_INPUT
    if not drive_song.lower().endswith(".mp3"):
        raise ValueError(f"This is not an MP3 file: {DRIVE_INPUT}")
else:
    raise FileNotFoundError(
        f"Nothing found at: {DRIVE_INPUT}\n"
        "Check DRIVE_INPUT (the folder or file path inside Google Drive)."
    )

# Work on a local copy: faster and more reliable than reading from Drive again and again
mp3_path = os.path.basename(drive_song)
shutil.copyfile(drive_song, mp3_path)
print("Using song from Drive:", drive_song)

# -----------------------------
# 2) Metadata & cover extraction (stable)
# -----------------------------
def extract_metadata_and_cover(mp3_file):
    title = None
    artist = None
    cover_img = None
    fallback_title = os.path.splitext(os.path.basename(mp3_file))[0]
    fallback_artist = "Unknown Artist"

    try:
        audio = MP3(mp3_file, ID3=ID3)
        tags = audio.tags
        if tags:
            if "TIT2" in tags and tags["TIT2"].text:
                title = str(tags["TIT2"].text[0]).strip()
            if "TPE1" in tags and tags["TPE1"].text:
                artist = str(tags["TPE1"].text[0]).strip()
            apics = tags.getall("APIC") if hasattr(tags, "getall") else []
            if apics:
                chosen = next((a for a in apics if getattr(a, "type", 0) == 3), apics[0])
                cover_img = Image.open(BytesIO(chosen.data)).convert("RGB")
    except Exception:
        pass

    if not title or not artist or not cover_img:
        try:
            mf = MutagenFile(mp3_file)
            if mf and mf.tags:
                if not title:
                    for k in ["TIT2", "title", "\xa9nam"]:
                        v = mf.tags.get(k)
                        if v:
                            title = str(v[0]) if isinstance(v, list) else str(v)
                            break
                if not artist:
                    for k in ["TPE1", "artist", "\xa9ART"]:
                        v = mf.tags.get(k)
                        if v:
                            artist = str(v[0]) if isinstance(v, list) else str(v)
                            break
        except Exception:
            pass

    title = title if title else fallback_title
    artist = artist if artist else fallback_artist

    if cover_img is None:
        cover_img = Image.new("RGB", (1000, 1000), (20, 20, 20))
        d = ImageDraw.Draw(cover_img)
        d.ellipse((120, 120, 880, 880), outline=(240, 240, 240), width=12)

    return title, artist, cover_img

title, artist, cover = extract_metadata_and_cover(mp3_path)

# -----------------------------
# 3) Audio analysis (same core, precomputed)
# -----------------------------
FPS = 30
W, H = 1280, 720

print("Loading audio and analyzing...")
y, sr = librosa.load(mp3_path, sr=44100, mono=True)
DURATION = librosa.get_duration(y=y, sr=sr)
if DURATION <= 0.01:
    raise RuntimeError("Audio too short or unreadable.")

hop_length = max(1, int(sr // FPS))  # one analysis step per video frame

# ----- Equalizer motion settings -----
N_BARS = 40
FMIN, FMAX = 45.0, 16000.0  # low (left) to high (right)
DB_RANGE = 34.0             # smaller = bars travel more
CONTRAST = 1.4              # larger = deeper dips
# The next three follow the mood of the music: (calm value, energetic value)
ATTACK_MS = (200.0, 22.0)   # rise time (smaller = snappier)
RELEASE_MS = (480.0, 170.0) # fall time (larger = softer)
PUNCH = (0.20, 0.55)        # how strongly beats / changes stand out
ENERGY_OVERRIDE = None      # None = automatic, or force 0.0 (calm) .. 1.0 (energetic)

def moving_average(x, win):
    win = min(win, len(x)) | 1
    padded = np.pad(x, win // 2, mode="edge")
    return np.convolve(padded, np.ones(win) / win, mode="valid")[:len(x)]

def stft_abs(n_fft):
    return np.abs(librosa.stft(y, n_fft=n_fft, hop_length=hop_length, window="hann"))

def percussive_part(S):
    """Drum-like part of the spectrogram (same result as librosa's hpss,
    but its two slow median filters run side by side)."""
    try:
        harm = np.empty_like(S)
        perc = np.empty_like(S)
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = [
                pool.submit(median_filter, S, size=(1, 31), mode="reflect", output=harm),
                pool.submit(median_filter, S, size=(31, 1), mode="reflect", output=perc),
            ]
            for job in jobs:
                job.result()
        mask_harm = librosa.util.softmask(harm, perc, power=2.0, split_zeros=True)
        return S * (1.0 - mask_harm)
    except Exception:
        return librosa.decompose.hpss(S)[1]

def music_energy(S, percussive):
    """0 (calm) .. 1 (energetic) for every video frame, judged over ~6 s."""
    mel = librosa.power_to_db(
        librosa.feature.melspectrogram(S=S**2, sr=sr, n_mels=64), ref=np.max, top_db=60
    )
    # how much new sound appears from one frame to the next
    flux = np.concatenate([[0.0], np.maximum(np.diff(mel, axis=1), 0).mean(axis=0)])
    peaks = librosa.util.peak_pick(
        flux, pre_max=2, post_max=2, pre_avg=5, post_avg=5, delta=0.5, wait=3
    )
    onsets = np.zeros_like(flux)
    onsets[peaks] = FPS
    # share of drum-like (percussive) energy
    win = 6 * FPS
    rate = moving_average(onsets, win)  # hits per second
    change = moving_average(flux, win)
    drums = moving_average((percussive**2).sum(axis=0), win) / (
        moving_average((S**2).sum(axis=0), win) + 1e-12
    )
    # fixed (not per-song) scales, so a calm song stays calm
    score = (
        0.40 * np.clip((rate - 1.2) / 2.8, 0, 1)
        + 0.35 * np.clip((change - 0.4) / 2.1, 0, 1)
        + 0.25 * np.clip((drums - 0.03) / 0.15, 0, 1)
    )
    return moving_average(score, 2 * FPS)

def band_energy(n_fft, S):
    """Total energy (dB) inside each log-spaced band, for every video frame."""
    power = (S * 2.0 / np.hanning(n_fft).sum()) ** 2
    freqs = librosa.fft_frequencies(sr=sr, n_fft=n_fft)
    half = sr / n_fft / 2
    edges = np.geomspace(FMIN, FMAX, N_BARS + 1)
    weights = np.array([
        np.clip(np.minimum(freqs + half, hi) - np.maximum(freqs - half, lo), 0, None) / (2 * half)
        for lo, hi in zip(edges[:-1], edges[1:])
    ])
    return 10.0 * np.log10(weights @ power + 1e-12)

# Long window for bass (frequency detail), short window above (sharp timing)
centers = np.sqrt(np.geomspace(FMIN, FMAX, N_BARS + 1)[:-1] * np.geomspace(FMIN, FMAX, N_BARS + 1)[1:])
# The two spectrograms are computed side by side; the 2048 one is shared with the mood analysis
with ThreadPoolExecutor(max_workers=3) as pool:
    job_2048 = pool.submit(stft_abs, 2048)
    job_4096 = pool.submit(stft_abs, 4096)
    S_2048, S_4096 = job_2048.result(), job_4096.result()
    job_drums = pool.submit(percussive_part, S_2048) if ENERGY_OVERRIDE is None else None
    band_db = np.where(centers[:, None] < 250.0, band_energy(4096, S_4096), band_energy(2048, S_2048))
    percussive = job_drums.result() if job_drums is not None else None
del S_4096

# 1) Loudness of each band, scaled to its own loud level
peak_db = np.percentile(band_db, 99.5, axis=1)
peak_db = np.maximum(peak_db, max(peak_db.max() - 30.0, -60.0))
floor_db = peak_db[:, None] - DB_RANGE
level = np.clip((band_db - floor_db) / DB_RANGE, 0.0, 1.0)

# 2) Punch: compare each band with its recent (~1 s) average
clipped = np.maximum(band_db, floor_db)
win = FPS | 1
kernel = np.ones(win) / win
average = np.array([
    np.convolve(np.pad(row, win // 2, mode="edge"), kernel, mode="valid") for row in clipped
])
boost = np.clip(0.6 + (clipped - average) / 10.0, 0.0, 1.0)

n_frames = band_db.shape[1]
if ENERGY_OVERRIDE is None:
    energy = music_energy(S_2048, percussive)[:n_frames]
else:
    energy = np.full(n_frames, float(ENERGY_OVERRIDE))
print(f"Music energy (0 calm .. 1 energetic): average {energy.mean():.2f}, "
      f"range {energy.min():.2f} - {energy.max():.2f}")

punch = PUNCH[0] + (PUNCH[1] - PUNCH[0]) * energy
target = level ** CONTRAST * (1.0 - punch + punch * boost) / (1.0 - punch * 0.1)
target = np.clip(target, 0.0, 1.0)

# Light blending with neighbor bars
padded = np.pad(target, ((1, 1), (0, 0)), mode="edge")
target = 0.12 * padded[:-2] + 0.76 * padded[1:-1] + 0.12 * padded[2:]

# 3) Rise and fall speed follow the music (always rises faster than it falls)
attack_ms = ATTACK_MS[0] * (ATTACK_MS[1] / ATTACK_MS[0]) ** energy
release_ms = RELEASE_MS[0] * (RELEASE_MS[1] / RELEASE_MS[0]) ** energy
rise = 1.0 - np.exp(-1000.0 / (FPS * attack_ms))
fall = 1.0 - np.exp(-1000.0 / (FPS * release_ms))
bar_levels = np.empty_like(target)
current = np.zeros(N_BARS)
for t in range(target.shape[1]):
    speed = np.where(target[:, t] > current, rise[t], fall[t])
    current = current + speed * (target[:, t] - current)
    bar_levels[:, t] = current

# -----------------------------
# 4) Fonts (try to download a nicer modern font if missing)
# -----------------------------
def download_font(url, local_path, min_bytes=20000):
    """Download a font; the file is kept only if it really looks like a TTF/OTF."""
    try:
        if os.path.exists(local_path) and os.path.getsize(local_path) >= min_bytes:
            return True
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=30) as r:
            data = r.read()
        if len(data) < min_bytes or data[:4] not in (b"\x00\x01\x00\x00", b"OTTO", b"true"):
            raise ValueError("downloaded file is not a font")
        with open(local_path, "wb") as f:
            f.write(data)
        print("Downloaded font:", local_path)
        return True
    except Exception as e:
        print("Font download failed:", e)
        try:
            if os.path.exists(local_path):
                os.remove(local_path)
        except Exception:
            pass
        return False

FONT_DIR = "/tmp/fonts"
os.makedirs(FONT_DIR, exist_ok=True)

# ---- FONT CHOICE: change this one word to change the font of title / artist / time ----
#   "montserrat" (default) | "poppins" | "lato" | "bebas" | "anton" | "pacifico" | "liberation" | "dejavu"
FONT_CHOICE = "bebas"

_GF = "https://raw.githubusercontent.com/google/fonts/main/ofl/"
FONT_PRESETS = {   # name: (regular file URL, bold file URL)
    "poppins":  (_GF + "poppins/Poppins-Regular.ttf", _GF + "poppins/Poppins-Bold.ttf"),
    "lato":     (_GF + "lato/Lato-Regular.ttf",       _GF + "lato/Lato-Bold.ttf"),
    "bebas":    (_GF + "bebasneue/BebasNeue-Regular.ttf",) * 2,   # single weight (capital letters only)
    "anton":    (_GF + "anton/Anton-Regular.ttf",)  * 2,          # single weight, heavy
    "pacifico": (_GF + "pacifico/Pacifico-Regular.ttf",) * 2,     # single weight, handwritten
}

# Montserrat (modern, clean). Google Fonts now ships it only as ONE variable font file;
# regular = weight 400, bold = weight 700 of that file.
montserrat_var = os.path.join(FONT_DIR, "Montserrat-VF.ttf")
_chosen_reg, _chosen_bold = [], []
if FONT_CHOICE in FONT_PRESETS:
    for _url, _lst in zip(FONT_PRESETS[FONT_CHOICE], (_chosen_reg, _chosen_bold)):
        _p = os.path.join(FONT_DIR, FONT_CHOICE + "-" + os.path.basename(_url))
        if download_font(_url, _p):
            _lst.append(_p)
elif FONT_CHOICE == "dejavu":
    _chosen_reg = ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", None]
    _chosen_bold = ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", None]
if FONT_CHOICE == "montserrat" or (FONT_CHOICE in FONT_PRESETS and not _chosen_reg):
    download_font(
        "https://raw.githubusercontent.com/google/fonts/main/ofl/montserrat/Montserrat%5Bwght%5D.ttf",
        montserrat_var,
    )

def _matplotlib_font(name):
    try:
        import matplotlib
        return os.path.join(matplotlib.get_data_path(), "fonts", "ttf", name)
    except Exception:
        return ""

class MplFont:
    """Backup text drawer built on matplotlib's own FreeType (used only when Pillow's text drawing is broken)."""
    def __init__(self, path, size):
        from matplotlib.ft2font import FT2Font
        self.path, self.size = path, size
        self._f = FT2Font(path)
        self._f.set_size(size, 72)
        upm = float(self._f.units_per_EM)
        self._asc = int(math.ceil(self._f.ascender / upm * size))
        self._desc = int(math.ceil(-self._f.descender / upm * size))

    def _render(self, text):
        try:
            from matplotlib.ft2font import LoadFlags
            flags = LoadFlags.NO_HINTING
        except Exception:
            from matplotlib.ft2font import LOAD_NO_HINTING as flags
        self._f.set_text(text, 0.0, flags=flags)
        self._f.draw_glyphs_to_bitmap(antialiased=True)
        arr = np.asarray(self._f.get_image(), dtype=np.uint8)
        top = self._asc - (arr.shape[0] - int(round(self._f.get_descent() / 64.0)))
        return arr, top

    def getlength(self, text, **kw):
        self._f.set_text(text, 0.0)
        return self._f.get_width_height()[0] / 64.0

    def getmetrics(self):
        return self._asc, self._desc

    def getbbox(self, text, **kw):
        arr, top = self._render(text)
        return (0, top, arr.shape[1], top + arr.shape[0])

    def paste(self, img, xy, text, fill):
        arr, top = self._render(text)
        h, w = arr.shape
        layer = np.zeros((h, w, 4), dtype=np.uint8)
        layer[..., 0], layer[..., 1], layer[..., 2] = fill[0], fill[1], fill[2]
        layer[..., 3] = (arr.astype(np.float32) * (fill[3] if len(fill) > 3 else 255) / 255.0).astype(np.uint8)
        x, y = int(round(xy[0])), int(round(xy[1])) + top
        img.alpha_composite(Image.fromarray(layer, "RGBA"), (x, y))

def draw_text(draw, xy, text, font, fill, **kw):
    if isinstance(font, MplFont):
        font.paste(draw._image, xy, text, fill)
    else:
        draw.text(xy, text, font=font, fill=fill, **kw)

def font_really_draws(font):
    """True only if this font actually puts visible pixels on an image (real drawing test)."""
    try:
        t = Image.new("RGBA", (400, 160), (0, 0, 0, 255))
        draw_text(ImageDraw.Draw(t), (10, 10), "Test Song 00:04", font, (255, 255, 255, 255))
        box = t.convert("L").point(lambda v: 255 if v > 60 else 0).getbbox()
        return bool(box) and (box[2] - box[0]) > 40 and (box[3] - box[1]) > 6
    except Exception:
        return False

BASIC_LAYOUT_USED = False   # set to True if the (optional) raqm text engine is broken on this machine

def get_font(preferred, size):
    """preferred: list of paths, or (path, weight) pairs for variable fonts.
    The first font that really draws visible text is used. Each font is tried with
    the default text engine first, then with Pillow's basic engine (some Colab images
    have a broken raqm engine that draws nothing)."""
    global BASIC_LAYOUT_USED
    for engine in (None, ImageFont.Layout.BASIC):
        for item in preferred:
            path, weight = item if isinstance(item, tuple) else (item, None)
            if not path or not os.path.exists(path):
                continue
            try:
                kw = {} if engine is None else {"layout_engine": engine}
                f = ImageFont.truetype(path, size=size, **kw)
                if weight is not None:
                    f.set_variation_by_axes([weight])
                if font_really_draws(f):
                    f._path_used = path + ("" if engine is None else "  (basic text engine)")
                    if engine is not None:
                        BASIC_LAYOUT_USED = True
                    return f
            except Exception as e:
                print("Font skipped:", path, "-", e)
    for item in preferred:                       # Pillow cannot draw text here: use matplotlib's FreeType
        path = item[0] if isinstance(item, tuple) else item
        if isinstance(item, tuple) or not path or not os.path.exists(path):
            continue
        try:
            f = MplFont(path, size)
            if font_really_draws(f):
                f._path_used = path + "  (matplotlib text engine)"
                BASIC_LAYOUT_USED = True
                return f
        except Exception as e:
            print("Backup text engine failed for", path, "-", e)
    try:
        f = ImageFont.load_default(size)         # Pillow >= 10.1: scalable built-in font
    except Exception:
        f = ImageFont.load_default()
    f._path_used = "built-in default"
    return f

FONT_BOLD = _chosen_bold + [
    (montserrat_var, 700),
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    _matplotlib_font("DejaVuSans-Bold.ttf"),
]
FONT_REG = _chosen_reg + [
    (montserrat_var, 400),
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    _matplotlib_font("DejaVuSans.ttf"),
]

title_font = get_font(FONT_BOLD, 84)   # title larger
artist_font = get_font(FONT_REG, 36)

print("Title font :", getattr(title_font, "_path_used", "?"))
print("Other text :", getattr(artist_font, "_path_used", "?"))
import PIL
print("Pillow", PIL.__version__, "| raqm:", features.check("raqm"))

# --- Persian / Arabic (right-to-left) text support ---
RTL_RE = re.compile(r"[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]")
HAS_RAQM = features.check("raqm") and not BASIC_LAYOUT_USED

def is_rtl(text):
    return bool(RTL_RE.search(text))

def shape_text(text):
    """Return (text to draw, extra Pillow arguments) so Persian shows correctly."""
    if not is_rtl(text):
        return text, {}
    if HAS_RAQM:
        return text, {"direction": "rtl"}
    import arabic_reshaper                      # fallback when Pillow has no raqm
    from bidi.algorithm import get_display
    return get_display(arabic_reshaper.reshape(text), base_dir="R"), {}

def text_width(text, font):
    shaped, kw = shape_text(text)
    return font.getlength(shaped, **kw)

vazir_reg = os.path.join(FONT_DIR, "Vazirmatn-Regular.ttf")
vazir_bold = os.path.join(FONT_DIR, "Vazirmatn-Bold.ttf")
if is_rtl(title) or is_rtl(artist):
    for _name, _path in (("Vazirmatn-Regular.ttf", vazir_reg), ("Vazirmatn-Bold.ttf", vazir_bold)):
        download_font("https://raw.githubusercontent.com/rastikerdar/vazirmatn/master/fonts/ttf/" + _name, _path)
if is_rtl(title):
    title_font = get_font([vazir_bold, _matplotlib_font("DejaVuSans-Bold.ttf")] + FONT_BOLD, 84)
if is_rtl(artist):
    artist_font = get_font([vazir_reg, _matplotlib_font("DejaVuSans.ttf")] + FONT_REG, 36)

# -----------------------------
# 5) Background & cover layout (adjusted zoom + darken)
# -----------------------------
def make_blurred_background(cover_img, zoom_out_factor=0.95, darken_alpha=0.18, blur_radius=55):
    # scale so image covers, but slightly reduce effective zoom (zoom_out_factor <=1)
    img = cover_img.copy().convert("RGB")
    scale = max(W / img.width, H / img.height)
    # ensure not under-scaling below 1.0 coverage
    candidate = scale * zoom_out_factor
    if candidate > 1.0:
        scale = candidate
    # resize and center-crop
    img = img.resize((int(img.width * scale), int(img.height * scale)), Image.LANCZOS)
    left = (img.width - W) // 2
    top = (img.height - H) // 2
    img = img.crop((left, top, left + W, top + H))
    img = img.filter(ImageFilter.GaussianBlur(radius=blur_radius))
    # slight contrast/color boost, then darken with a subtle translucent black overlay
    img = ImageEnhance.Contrast(img).enhance(1.05)
    img = ImageEnhance.Color(img).enhance(1.05)
    img = img.convert("RGBA")
    # darken overlay
    overlay = Image.new("RGBA", (W, H), (0, 0, 0, int(255 * darken_alpha)))
    img.alpha_composite(overlay)
    return img.convert("RGB")

def rounded_corners(img, radius=26):
    img = img.convert("RGBA")
    mask = Image.new("L", img.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, *img.size], radius=radius, fill=255)
    out = Image.new("RGBA", img.size)
    out.paste(img, (0, 0), mask=mask)
    return out

# Layout
MARGIN_LEFT = 100
MARGIN_RIGHT = 100
COVER_SIZE = 520
GAP = 10   # text column is 550 px wide, like the reference layout
COVER_X = W - MARGIN_RIGHT - COVER_SIZE
COVER_Y = (H - COVER_SIZE) // 2
TEXT_X = MARGIN_LEFT
TEXT_W = COVER_X - GAP - MARGIN_LEFT

# Prepare images
_cover_rgb = cover.copy().convert("RGB")
if _cover_rgb.width == _cover_rgb.height:
    _cover_rgb = _cover_rgb.resize((COVER_SIZE, COVER_SIZE), Image.LANCZOS)
else:  # non-square cover: crop from the center instead of stretching
    _cover_rgb = ImageOps.fit(_cover_rgb, (COVER_SIZE, COVER_SIZE), method=Image.LANCZOS)
cover_sq = rounded_corners(_cover_rgb, radius=40)
# decrease zoom a bit and darken background a bit
bg_static = make_blurred_background(cover, zoom_out_factor=0.92, darken_alpha=0.20, blur_radius=55)

# -----------------------------
# 6) Text wrap & precompose static layer
# -----------------------------
def add_ellipsis(text, font, max_w):
    text = text.rstrip()
    while text and text_width(text + "…", font) > max_w:
        text = text[:-1].rstrip()
    return text + "…"

def wrap_text(text, font, max_w, max_lines=2):
    words = text.strip().split()
    if not words:
        return [""]
    lines = []
    while words and len(lines) < max_lines:
        current = words.pop(0)
        while words and text_width(current + " " + words[0], font) <= max_w:
            current += " " + words.pop(0)
        lines.append(current)
    # "…" on the last line if words were left out, and on any line that is still too wide
    for idx, line in enumerate(lines):
        cut = bool(words) and idx == len(lines) - 1
        if cut or text_width(line, font) > max_w:
            lines[idx] = add_ellipsis(line, font, max_w)
    return lines

title_lines = wrap_text(title, title_font, TEXT_W, max_lines=2)
artist_lines = wrap_text(artist, artist_font, TEXT_W - 30, max_lines=2)  # a bit narrower: stays clear of the cover

# Pre-compose static part (bg + cover + text) once for performance
base_frame = bg_static.copy().convert("RGBA")
base_draw = ImageDraw.Draw(base_frame)

# Place cover (right)
base_frame.alpha_composite(cover_sq, (COVER_X, COVER_Y))

# Text: lower and with larger gap between title and artist per request
# moved lower: start y_cursor bigger (was 160)
TITLE_STEP = int(title_font.size * (1.35 if is_rtl(title) else 1.0))
ARTIST_STEP = int(artist_font.size * (1.3 if is_rtl(artist) else 1.25))
# Reference placement (top edge of the capital letters): title y=274, artist y=366
_title_ref = get_font(FONT_BOLD, 84)
_artist_ref = get_font(FONT_REG, 36)
TITLE_UP = 15      # title moved up by this many pixels (reference position: 0)
ARTIST_DOWN = 16   # artist moved down by this many pixels (reference position: 0)
y_start = 274 - TITLE_UP - _title_ref.getbbox("T")[1]
ARTIST_GAP = (366 + ARTIST_DOWN - _artist_ref.getbbox("T")[1]) - y_start - int(_title_ref.size)  # gap under a one-line title
# Long names: move the text block up just enough to keep clear of the waveform
_bottom = y_start + len(title_lines) * TITLE_STEP + ARTIST_GAP + (len(artist_lines) - 1) * ARTIST_STEP + artist_font.size
y_start -= min(max(0, _bottom - 480), 150)

y_cursor = y_start
for line in title_lines:
    shaped, kw = shape_text(line)
    draw_text(base_draw, (TEXT_X, y_cursor), shaped, title_font, (255, 255, 255, 255), **kw)
    y_cursor += TITLE_STEP

artist_y = y_cursor + ARTIST_GAP  # gap between title and artist
for line in artist_lines:
    shaped, kw = shape_text(line)
    draw_text(base_draw, (TEXT_X, artist_y), shaped, artist_font, (180, 180, 180, 255), **kw)
    artist_y += ARTIST_STEP

# check: the text must really be visible in the finished frame
_diff = np.abs(np.asarray(base_frame.crop((TEXT_X, 200, TEXT_X + TEXT_W, 460)).convert("RGB"), dtype=np.int16)
               - np.asarray(bg_static.convert("RGB").crop((TEXT_X, 200, TEXT_X + TEXT_W, 460)), dtype=np.int16))
print("Text check:", "OK - title/artist are drawn" if (_diff.max(axis=2) > 60).sum() > 300
      else "PROBLEM - no text pixels found in the frame!")

# -----------------------------
# 7) Waveform config (raised, thicker bars, gap between bars)
# -----------------------------
WAVE_Y_BASE = 540   # moved higher (was 600), user wanted slightly higher
WAVE_HEIGHT = 40

# Positions use a whole-pixel step so gaps are identical
bar_w = 8
radius = max(2, bar_w // 2)
BAR_DRAW_W = bar_w + 1  # visible width in pixels
BAR_STEP = 12
BARS_SPAN = (N_BARS - 1) * BAR_STEP + BAR_DRAW_W
BARS_X0 = 102
WAVE_X0 = TEXT_X                 # left time label starts at the text column
WAVE_X1 = BARS_X0 + BARS_SPAN    # right time label ends where the bars end
BAR_MAX_H = 2 * int(WAVE_HEIGHT * 0.6)  # same maximum length as before
BAR_MIN_H = BAR_DRAW_W                  # silence = round dot
SS = 4  # draw 4x larger then shrink: smooth sub-pixel movement
PLAYED_SHADE = 120  # gray level of bars already played (255 = white, lower = darker)

# helper: minutes:seconds format
def fmt_time(seconds):
    s = int(round(seconds))
    m = s // 60
    sec = s % 60
    return f"{m:02d}:{sec:02d}"

# -----------------------------
# 8) Frame renderer with fade-in/out and progress-based color change
# -----------------------------
# Everything except the bars and the time labels never changes, so it is
# prepared once; each frame only redraws those two small areas.
BAR_AREA_H = BAR_MAX_H + 4
BARS_Y0 = WAVE_Y_BASE - BAR_AREA_H // 2
bars_bg = base_frame.crop((BARS_X0, BARS_Y0, BARS_X0 + BARS_SPAN, BARS_Y0 + BAR_AREA_H))
base_rgb = np.array(base_frame.convert("RGB"))

# The bottom edge (baseline) of the time numbers is lined up with the bottom edge of the cover.
# It is measured from the real drawn pixels of the chosen font, so it holds for every font/size.
_probe = Image.new("RGBA", (300, 300), (0, 0, 0, 255))
draw_text(ImageDraw.Draw(_probe), (20, 20), "1", artist_font, (255, 255, 255, 255))
_ink = _probe.convert("L").point(lambda v: 255 if v > 100 else 0).getbbox()
_ink_bottom = (_ink[3] - 20) if _ink else int(artist_font.getmetrics()[0])   # ink bottom below the text origin
TIME_Y = COVER_Y + COVER_SIZE - _ink_bottom
TOTAL_TEXT = fmt_time(DURATION)
TOTAL_W = artist_font.getlength(TOTAL_TEXT)
_asc, _desc = artist_font.getmetrics()
STRIP_X0, STRIP_X1 = WAVE_X0 - 6, WAVE_X1 + 6
STRIP_Y0, STRIP_Y1 = TIME_Y - 6, TIME_Y + _asc + _desc + 6
_time_cache = {}

def time_strip(elapsed_text):
    """Both time labels as pixels (re-drawn only when the second changes)."""
    strip = _time_cache.get(elapsed_text)
    if strip is None:
        im = base_frame.crop((STRIP_X0, STRIP_Y0, STRIP_X1, STRIP_Y1))
        d = ImageDraw.Draw(im)
        draw_text(d, (WAVE_X0 - STRIP_X0, TIME_Y - STRIP_Y0), elapsed_text, artist_font, (200, 200, 200, 255))
        draw_text(d, (WAVE_X1 - TOTAL_W - STRIP_X0, TIME_Y - STRIP_Y0), TOTAL_TEXT, artist_font, (200, 200, 200, 255))
        strip = np.array(im.convert("RGB"))
        if len(_time_cache) > 8:
            _time_cache.clear()
        _time_cache[elapsed_text] = strip
    return strip

def make_frame(t):
    # clamp frame index
    i = int(round(t * FPS))
    i = min(max(0, i), bar_levels.shape[1] - 1)

    # progress fraction (0..1)
    p = float(t / max(1e-6, DURATION))
    p = min(max(p, 0.0), 1.0)

    # Pill-shaped bars; color turns white -> gray as the song progresses
    layer = Image.new("RGBA", (BARS_SPAN * SS, BAR_AREA_H * SS), (0, 0, 0, 0))
    layer_draw = ImageDraw.Draw(layer)
    mid = BAR_AREA_H * SS / 2

    for idx, v in enumerate(bar_levels[:, i]):
        h = (BAR_MIN_H + float(v) * (BAR_MAX_H - BAR_MIN_H)) * SS
        left = idx * BAR_STEP
        overlap = min(max((p * BARS_SPAN - left) / BAR_DRAW_W, 0.0), 1.0)
        shade = int(255 + (PLAYED_SHADE - 255) * overlap)
        layer_draw.rounded_rectangle(
            [left * SS, mid - h / 2, (left + BAR_DRAW_W) * SS - 1, mid + h / 2 - 1],
            radius=radius * SS,
            fill=(shade, shade, shade, 255),
        )

    layer = layer.resize((BARS_SPAN, BAR_AREA_H), Image.BOX)
    bars_area = bars_bg.copy()
    bars_area.alpha_composite(layer)

    frame = base_rgb.copy()
    frame[BARS_Y0:BARS_Y0 + BAR_AREA_H, BARS_X0:BARS_X0 + BARS_SPAN] = np.array(bars_area.convert("RGB"))
    frame[STRIP_Y0:STRIP_Y1, STRIP_X0:STRIP_X1] = time_strip(fmt_time(t))

    # Fade-in / Fade-out (1 second each)
    alpha = 1.0
    fade_dur = 1.0
    if t < fade_dur:
        alpha = max(0.0, t / fade_dur)
    elif t > (DURATION - fade_dur):
        alpha = max(0.0, (DURATION - t) / fade_dur)

    if alpha < 0.999:
        # blend with black background smoothly
        black = Image.new("RGB", (W, H), (0, 0, 0))
        frame = np.array(Image.blend(black, Image.fromarray(frame), alpha))

    return frame

# -----------------------------
# 9) Render & Download
# -----------------------------
print("Rendering video...")
audio_clip = AudioFileClip(mp3_path)
video_duration = audio_clip.duration
audio_clip.close()

# Output name: <input file name>_visualizer.mp4
out_path = os.path.splitext(os.path.basename(mp3_path))[0] + "_visualizer.mp4"
n_video_frames = int(video_duration * FPS)

# ---- Audio: AAC at the SAME bitrate as the input MP3 (never above 320k) ----
# (MP3s of 128 kbps or less get x1.5, since the AAC step adds a little loss of its own.)
# Quality protection: same sample rate and channels as the source (no resampling),
# one direct decode -> encode step (no temporary WAV), and the AAC encoder's
# "noise substitution" (PNS) is switched off, because it replaces real sound
# detail with synthetic noise. Together this gave the closest copy of the source.
LOW_BITRATE_LIMIT = 128      # MP3s at or below this bitrate get a boost (kbps)
LOW_BITRATE_FACTOR = 1.5     # boost: 128 -> 192, 64 -> 96 (keeps the 2nd lossy step closer to the source)
UNKNOWN_BITRATE_KBPS = 320   # used when the MP3 bitrate cannot be read
try:
    _info = MP3(mp3_path).info
    _src_kbps = int(round(_info.bitrate / 1000.0))
    if str(getattr(_info, "bitrate_mode", "")).endswith("VBR"):
        _src_kbps = int(math.ceil(_src_kbps / 16.0) * 16)     # VBR: average, rounded up
    print(f"Input MP3: {_src_kbps} kbps, {_info.sample_rate} Hz, {_info.channels} channel(s)")
except Exception as _e:
    _src_kbps = UNKNOWN_BITRATE_KBPS
    print("Could not read the MP3 bitrate (", _e, ") - using", UNKNOWN_BITRATE_KBPS, "kbps")
_factor = LOW_BITRATE_FACTOR if _src_kbps <= LOW_BITRATE_LIMIT else 1.0
AUDIO_KBPS = int(min(320, max(32, round(_src_kbps * _factor))))
print(f"Output audio: AAC {AUDIO_KBPS} kbps")

# Video: H.264 5000k "medium", 1280x720; the audio is encoded in the same ffmpeg run.
ffmpeg_cmd = [
    FFMPEG_BINARY, "-y", "-loglevel", "error",
    "-f", "rawvideo", "-vcodec", "rawvideo", "-s", f"{W}x{H}", "-pix_fmt", "rgb24",
    "-r", f"{FPS:.02f}", "-an", "-i", "-",
    "-i", mp3_path, "-map", "0:v:0", "-map", "1:a:0",
    "-vcodec", "libx264", "-preset", "medium", "-pix_fmt", "yuv420p",
    "-b:v", "5000k", "-threads", "4",
    "-acodec", "aac", "-b:a", f"{AUDIO_KBPS}k", "-aac_pns", "0",
    os.path.abspath(out_path),
]
ffmpeg_log = tempfile.TemporaryFile()
ffmpeg_proc = subprocess.Popen(ffmpeg_cmd, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=ffmpeg_log)

# Frames are prepared in a helper thread while the main thread feeds ffmpeg
frame_queue = queue.Queue(maxsize=24)
stop_flag = threading.Event()

def frame_producer():
    try:
        for k in range(n_video_frames):
            if stop_flag.is_set():
                return
            frame_queue.put(make_frame(k / FPS))
        frame_queue.put(None)
    except BaseException as exc:  # hand the error to the main thread
        frame_queue.put(exc)

producer = threading.Thread(target=frame_producer, daemon=True)
producer.start()
try:
    with tqdm(total=n_video_frames, desc="Rendering", unit="frame") as bar:
        while True:
            item = frame_queue.get()
            if item is None:
                break
            if isinstance(item, BaseException):
                raise item
            ffmpeg_proc.stdin.write(np.ascontiguousarray(item).data)
            bar.update(1)
    ffmpeg_proc.stdin.close()
    ffmpeg_proc.wait()
except BrokenPipeError:
    ffmpeg_proc.wait()
finally:
    stop_flag.set()
    try:
        while True:
            frame_queue.get_nowait()
    except queue.Empty:
        pass
    if ffmpeg_proc.poll() is None:
        ffmpeg_proc.kill()
if ffmpeg_proc.returncode != 0:
    ffmpeg_log.seek(0)
    raise RuntimeError("ffmpeg failed:\n" + ffmpeg_log.read().decode("utf-8", "replace")[-2000:])
ffmpeg_log.close()
print(f"Saved: {out_path}")

print("Done. Downloading...")
files.download(out_path)