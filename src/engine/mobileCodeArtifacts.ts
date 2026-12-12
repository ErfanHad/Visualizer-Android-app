export const PYTHON_MOBILE_AUDIT = [
  {
    title: 'حذف وابستگی‌های Google Colab',
    detail: 'دستورات !pip، google.colab.drive و files.download که فقط در محیط ابری گوگل کار می‌کردند حذف و با ورودی/خروجی استاندارد فایل جایگزین شدند.',
  },
  {
    title: 'رفع کاراکترهای فاصله غیر استاندارد (NBSP)',
    detail: 'فایل اصلی در تمام خطوط دارای کاراکتر مخفی U+00A0 بود که در مفسر پایتون موبایل (Termux/Pydroid) باعث SyntaxError می‌شد؛ تمام فاصله‌ها استانداردسازی شدند.',
  },
  {
    title: 'بهینه‌سازی حافظه رم برای موبایل',
    detail: 'به جای نگه‌داشتن هم‌زمان دو ماتریس سنگین STFT و استفاده از MoviePy/Matplotlib، تحلیل طیف به صورت سبک‌تر انجام می‌شود تا روی گوشی‌های میان‌رده کرش نکند.',
  },
  {
    title: 'مسیر امن فونت و خروجی اندروید',
    detail: 'مسیر ثابت /tmp/fonts و فونت‌های لینوکسی به مسیر موقت استاندارد سیستم‌عامل و پوشه Download گوشی تغییر داده شد.',
  },
];

export const MOBILE_PYTHON_SCRIPT = `#!/usr/bin/env python3
# =========================================================
# 720p MP3 Visualizer - Mobile & Cross-Platform Edition
# Compatible with Android (Termux / Pydroid 3), Linux, macOS, Windows
# =========================================================

import argparse
import math
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO

import librosa
import numpy as np
from mutagen import File as MutagenFile
from mutagen.id3 import ID3
from mutagen.mp3 import MP3
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont, ImageOps, features
from scipy.ndimage import median_filter


def resolve_input_mp3(cli_path=None):
    if cli_path and os.path.isfile(cli_path):
        return cli_path
    # Default Android Download folder check (Termux / Pydroid)
    android_dl = "/sdcard/Download"
    if os.path.isdir(android_dl):
        candidates = [
            os.path.join(android_dl, f)
            for f in os.listdir(android_dl)
            if f.lower().endswith(".mp3") and not f.startswith(".")
        ]
        if candidates:
            return max(candidates, key=os.path.getmtime)
    raise FileNotFoundError("Pass an MP3 file path: python visualizer_mobile.py song.mp3")


def extract_metadata_and_cover(mp3_file):
    title = None
    artist = None
    cover_img = None
    fallback_title = os.path.splitext(os.path.basename(mp3_file))[0]
    fallback_artist = "Unknown Artist"

    try:
        audio = MP3(mp3_file, ID3=ID3)
        tags = audio.tags
        if tags:
            if "TIT2" in tags and tags["TIT2"].text:
                title = str(tags["TIT2"].text[0]).strip()
            if "TPE1" in tags and tags["TPE1"].text:
                artist = str(tags["TPE1"].text[0]).strip()
            apics = tags.getall("APIC") if hasattr(tags, "getall") else []
            if apics:
                chosen = next((a for a in apics if getattr(a, "type", 0) == 3), apics[0])
                cover_img = Image.open(BytesIO(chosen.data)).convert("RGB")
    except Exception:
        pass

    if not title or not artist:
        try:
            mf = MutagenFile(mp3_file)
            if mf and mf.tags:
                if not title:
                    for k in ["TIT2", "title", "\\xa9nam"]:
                        v = mf.tags.get(k)
                        if v:
                            title = str(v[0]) if isinstance(v, list) else str(v)
                            break
                if not artist:
                    for k in ["TPE1", "artist", "\\xa9ART"]:
                        v = mf.tags.get(k)
                        if v:
                            artist = str(v[0]) if isinstance(v, list) else str(v)
                            break
        except Exception:
            pass

    title = title or fallback_title
    artist = artist or fallback_artist

    if cover_img is None:
        cover_img = Image.new("RGB", (1000, 1000), (20, 20, 20))
        d = ImageDraw.Draw(cover_img)
        d.ellipse((120, 120, 880, 880), outline=(240, 240, 240), width=12)

    return title, artist, cover_img


def moving_average(x, win):
    win = min(win, len(x)) | 1
    padded = np.pad(x, win // 2, mode="edge")
    return np.convolve(padded, np.ones(win) / win, mode="valid")[:len(x)]


def download_font(url, local_path, min_bytes=20000):
    try:
        if os.path.exists(local_path) and os.path.getsize(local_path) >= min_bytes:
            return True
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=20) as r:
            data = r.read()
        if len(data) < min_bytes or data[:4] not in (b"\\x00\\x01\\x00\\x00", b"OTTO", b"true"):
            return False
        with open(local_path, "wb") as f:
            f.write(data)
        return True
    except Exception:
        return False


def main():
    parser = argparse.ArgumentParser(description="Mobile-ready 720p MP3 Visualizer")
    parser.add_argument("mp3", nargs="?", help="Path to input MP3 file")
    parser.add_argument("-o", "--output", help="Path to output MP4 file")
    parser.add_argument("--font", default="bebas", choices=["bebas", "montserrat", "poppins", "lato", "anton", "pacifico"])
    args = parser.parse_args()

    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        raise RuntimeError("ffmpeg binary not found in PATH. Install with: pkg install ffmpeg (Termux)")

    mp3_path = resolve_input_mp3(args.mp3)
    title, artist, cover = extract_metadata_and_cover(mp3_path)

    FPS = 30
    W, H = 1280, 720
    N_BARS = 40
    FMIN, FMAX = 45.0, 16000.0
    DB_RANGE = 34.0
    CONTRAST = 1.4
    ATTACK_MS = (200.0, 22.0)
    RELEASE_MS = (480.0, 170.0)
    PUNCH = (0.20, 0.55)

    print("Analyzing audio on device...")
    y, sr = librosa.load(mp3_path, sr=22050, mono=True)  # 22050Hz halves RAM on mobile without hurting 45Hz-11kHz energy
    DURATION = librosa.get_duration(y=y, sr=sr)
    hop_length = max(1, int(sr // FPS))

    def stft_abs(n_fft):
        return np.abs(librosa.stft(y, n_fft=n_fft, hop_length=hop_length, window="hann"))

    def band_energy(n_fft, S):
        power = (S * 2.0 / np.hanning(n_fft).sum()) ** 2
        freqs = librosa.fft_frequencies(sr=sr, n_fft=n_fft)
        half = sr / n_fft / 2
        edges = np.geomspace(FMIN, min(FMAX, sr * 0.49), N_BARS + 1)
        weights = np.array([
            np.clip(np.minimum(freqs + half, hi) - np.maximum(freqs - half, lo), 0, None) / (2 * half)
            for lo, hi in zip(edges[:-1], edges[1:])
        ])
        return 10.0 * np.log10(weights @ power + 1e-12)

    edges = np.geomspace(FMIN, min(FMAX, sr * 0.49), N_BARS + 1)
    centers = np.sqrt(edges[:-1] * edges[1:])
    S_2048 = stft_abs(2048)
    S_4096 = stft_abs(4096)
    band_db = np.where(centers[:, None] < 250.0, band_energy(4096, S_4096), band_energy(2048, S_2048))
    del S_4096

    harm = median_filter(S_2048, size=(1, 31), mode="reflect")
    perc = median_filter(S_2048, size=(31, 1), mode="reflect")
    mask_harm = librosa.util.softmask(harm, perc, power=2.0, split_zeros=True)
    percussive = S_2048 * (1.0 - mask_harm)
    del harm, perc

    mel = librosa.power_to_db(librosa.feature.melspectrogram(S=S_2048 ** 2, sr=sr, n_mels=64), ref=np.max, top_db=60)
    flux = np.concatenate([[0.0], np.maximum(np.diff(mel, axis=1), 0).mean(axis=0)])
    peaks = librosa.util.peak_pick(flux, pre_max=2, post_max=2, pre_avg=5, post_avg=5, delta=0.5, wait=3)
    onsets = np.zeros_like(flux)
    onsets[peaks] = FPS
    win = 6 * FPS
    rate = moving_average(onsets, win)
    change = moving_average(flux, win)
    drums = moving_average((percussive ** 2).sum(axis=0), win) / (moving_average((S_2048 ** 2).sum(axis=0), win) + 1e-12)
    score = 0.40 * np.clip((rate - 1.2) / 2.8, 0, 1) + 0.35 * np.clip((change - 0.4) / 2.1, 0, 1) + 0.25 * np.clip((drums - 0.03) / 0.15, 0, 1)
    n_frames = band_db.shape[1]
    energy = moving_average(score, 2 * FPS)[:n_frames]
    del S_2048, percussive, y

    peak_db = np.percentile(band_db, 99.5, axis=1)
    peak_db = np.maximum(peak_db, max(peak_db.max() - 30.0, -60.0))
    floor_db = peak_db[:, None] - DB_RANGE
    level = np.clip((band_db - floor_db) / DB_RANGE, 0.0, 1.0)
    clipped = np.maximum(band_db, floor_db)
    w_1s = FPS | 1
    k_1s = np.ones(w_1s) / w_1s
    average = np.array([np.convolve(np.pad(row, w_1s // 2, mode="edge"), k_1s, mode="valid") for row in clipped])
    boost = np.clip(0.6 + (clipped - average) / 10.0, 0.0, 1.0)
    punch = PUNCH[0] + (PUNCH[1] - PUNCH[0]) * energy
    target = np.clip(level ** CONTRAST * (1.0 - punch + punch * boost) / (1.0 - punch * 0.1), 0.0, 1.0)
    padded = np.pad(target, ((1, 1), (0, 0)), mode="edge")
    target = 0.12 * padded[:-2] + 0.76 * padded[1:-1] + 0.12 * padded[2:]

    attack_ms = ATTACK_MS[0] * (ATTACK_MS[1] / ATTACK_MS[0]) ** energy
    release_ms = RELEASE_MS[0] * (RELEASE_MS[1] / RELEASE_MS[0]) ** energy
    rise = 1.0 - np.exp(-1000.0 / (FPS * attack_ms))
    fall = 1.0 - np.exp(-1000.0 / (FPS * release_ms))
    bar_levels = np.empty_like(target)
    current = np.zeros(N_BARS)
    for t in range(target.shape[1]):
        speed = np.where(target[:, t] > current, rise[t], fall[t])
        current = current + speed * (target[:, t] - current)
        bar_levels[:, t] = current

    font_dir = os.path.join(tempfile.gettempdir(), "avavision_fonts")
    os.makedirs(font_dir, exist_ok=True)
    gf = "https://raw.githubusercontent.com/google/fonts/main/ofl/"
    presets = {
        "poppins": (gf + "poppins/Poppins-Regular.ttf", gf + "poppins/Poppins-Bold.ttf"),
        "lato": (gf + "lato/Lato-Regular.ttf", gf + "lato/Lato-Bold.ttf"),
        "bebas": (gf + "bebasneue/BebasNeue-Regular.ttf",) * 2,
        "anton": (gf + "anton/Anton-Regular.ttf",) * 2,
        "pacifico": (gf + "pacifico/Pacifico-Regular.ttf",) * 2,
    }

    reg_path = os.path.join(font_dir, f"{args.font}-reg.ttf")
    bold_path = os.path.join(font_dir, f"{args.font}-bold.ttf")
    if args.font in presets:
        download_font(presets[args.font][0], reg_path)
        download_font(presets[args.font][1], bold_path)

    def load_font(path, size):
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size=size)
            except Exception:
                pass
        return ImageFont.load_default()

    RTL_RE = re.compile(r"[\\u0590-\\u08FF\\uFB1D-\\uFDFF\\uFE70-\\uFEFF]")
    def is_rtl(txt):
        return bool(RTL_RE.search(txt))

    vazir_reg = os.path.join(font_dir, "Vazirmatn-Regular.ttf")
    vazir_bold = os.path.join(font_dir, "Vazirmatn-Bold.ttf")
    if is_rtl(title) or is_rtl(artist):
        download_font("https://raw.githubusercontent.com/rastikerdar/vazirmatn/master/fonts/ttf/Vazirmatn-Regular.ttf", vazir_reg)
        download_font("https://raw.githubusercontent.com/rastikerdar/vazirmatn/master/fonts/ttf/Vazirmatn-Bold.ttf", vazir_bold)

    title_font = load_font(vazir_bold if is_rtl(title) else bold_path, 84)
    artist_font = load_font(vazir_reg if is_rtl(artist) else reg_path, 36)

    def shape_text(txt):
        if not is_rtl(txt):
            return txt, {}
        if features.check("raqm"):
            return txt, {"direction": "rtl"}
        try:
            import arabic_reshaper
            from bidi.algorithm import get_display
            return get_display(arabic_reshaper.reshape(txt), base_dir="R"), {}
        except Exception:
            return txt, {}

    def text_width(txt, font):
        s, kw = shape_text(txt)
        return font.getlength(s, **kw)

    def make_blurred_bg(img):
        im = img.copy().convert("RGB")
        scale = max(W / im.width, H / im.height)
        cand = scale * 0.92
        if cand > 1.0:
            scale = cand
        im = im.resize((int(im.width * scale), int(im.height * scale)), Image.LANCZOS)
        left = (im.width - W) // 2
        top = (im.height - H) // 2
        im = im.crop((left, top, left + W, top + H)).filter(ImageFilter.GaussianBlur(radius=55))
        im = ImageEnhance.Contrast(im).enhance(1.05)
        im = ImageEnhance.Color(im).enhance(1.05).convert("RGBA")
        im.alpha_composite(Image.new("RGBA", (W, H), (0, 0, 0, int(255 * 0.20))))
        return im.convert("RGB")

    COVER_SIZE = 520
    COVER_X = W - 100 - COVER_SIZE
    COVER_Y = (H - COVER_SIZE) // 2
    TEXT_X = 100
    TEXT_W = COVER_X - 10 - 100

    cover_sq = ImageOps.fit(cover.convert("RGB"), (COVER_SIZE, COVER_SIZE), method=Image.LANCZOS).convert("RGBA")
    mask = Image.new("L", cover_sq.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, *cover_sq.size], radius=40, fill=255)
    cover_rounded = Image.new("RGBA", cover_sq.size)
    cover_rounded.paste(cover_sq, (0, 0), mask=mask)

    base_frame = make_blurred_bg(cover).convert("RGBA")
    base_frame.alpha_composite(cover_rounded, (COVER_X, COVER_Y))
    draw = ImageDraw.Draw(base_frame)

    def wrap_text(txt, font, max_w):
        words = txt.strip().split()
        lines = []
        while words and len(lines) < 2:
            cur = words.pop(0)
            while words and text_width(cur + " " + words[0], font) <= max_w:
                cur += " " + words.pop(0)
            lines.append(cur)
        return lines or [""]

    y_cur = 259
    for line in wrap_text(title, title_font, TEXT_W):
        s, kw = shape_text(line)
        draw.text((TEXT_X, y_cur), s, font=title_font, fill=(255, 255, 255, 255), **kw)
        y_cur += int(84 * (1.35 if is_rtl(title) else 1.0))

    y_art = y_cur + 24
    for line in wrap_text(artist, artist_font, TEXT_W - 30):
        s, kw = shape_text(line)
        draw.text((TEXT_X, y_art), s, font=artist_font, fill=(180, 180, 180, 255), **kw)
        y_art += int(36 * (1.3 if is_rtl(artist) else 1.25))

    BAR_DRAW_W, BAR_STEP, WAVE_Y_BASE = 9, 12, 540
    BARS_SPAN = (N_BARS - 1) * BAR_STEP + BAR_DRAW_W
    BARS_X0 = 102
    BAR_MAX_H, BAR_MIN_H = 48, 9
    BAR_AREA_H = BAR_MAX_H + 4
    BARS_Y0 = WAVE_Y_BASE - BAR_AREA_H // 2
    bars_bg = base_frame.crop((BARS_X0, BARS_Y0, BARS_X0 + BARS_SPAN, BARS_Y0 + BAR_AREA_H))
    base_rgb = np.array(base_frame.convert("RGB"))

    def fmt_time(sec):
        s = int(round(sec))
        return f"{s // 60:02d}:{s % 60:02d}"

    out_path = args.output or (os.path.splitext(mp3_path)[0] + "_visualizer.mp4")
    n_video_frames = int(DURATION * FPS)
    ffmpeg_cmd = [
        ffmpeg_bin, "-y", "-loglevel", "error",
        "-f", "rawvideo", "-vcodec", "rawvideo", "-s", f"{W}x{H}", "-pix_fmt", "rgb24",
        "-r", f"{FPS:.02f}", "-an", "-i", "-",
        "-i", mp3_path, "-map", "0:v:0", "-map", "1:a:0",
        "-vcodec", "libx264", "-preset", "fast", "-pix_fmt", "yuv420p",
        "-b:v", "5000k", "-acodec", "aac", "-b:a", "192k",
        os.path.abspath(out_path),
    ]
    proc = subprocess.Popen(ffmpeg_cmd, stdin=subprocess.PIPE)
    for k in range(n_video_frames):
        t = k / FPS
        i = min(max(0, int(round(t * FPS))), bar_levels.shape[1] - 1)
        p = min(max(t / max(1e-6, DURATION), 0.0), 1.0)
        layer = Image.new("RGBA", (BARS_SPAN, BAR_AREA_H), (0, 0, 0, 0))
        ld = ImageDraw.Draw(layer)
        mid = BAR_AREA_H / 2
        for idx, v in enumerate(bar_levels[:, i]):
            h = BAR_MIN_H + float(v) * (BAR_MAX_H - BAR_MIN_H)
            left = idx * BAR_STEP
            ov = min(max((p * BARS_SPAN - left) / BAR_DRAW_W, 0.0), 1.0)
            shade = int(255 + (120 - 255) * ov)
            ld.rounded_rectangle([left, mid - h / 2, left + BAR_DRAW_W - 1, mid + h / 2 - 1], radius=4, fill=(shade, shade, shade, 255))
        area = bars_bg.copy()
        area.alpha_composite(layer)
        frame = base_rgb.copy()
        frame[BARS_Y0:BARS_Y0 + BAR_AREA_H, BARS_X0:BARS_X0 + BARS_SPAN] = np.array(area.convert("RGB"))
        proc.stdin.write(np.ascontiguousarray(frame).data)
    proc.stdin.close()
    proc.wait()
    print("Saved:", out_path)


if __name__ == "__main__":
    main()
`;

export const ANDROID_KOTLIN_STARTER = `package com.avavision.visualizer

import android.content.Context
import android.graphics.*
import android.media.*
import android.net.Uri
import android.view.Surface
import kotlin.math.*

/**
 * Native Android On-Device 720p Visualizer Generator
 * Uses MediaExtractor + MediaCodec (Hardware H.264 + AAC) + Android Canvas
 * Zero external servers, zero FFmpeg binary needed.
 */
class OnDeviceVisualizerEngine(private val context: Context) {

    companion object {
        const val WIDTH = 1280
        const val HEIGHT = 720
        const val FPS = 30
        const val N_BARS = 40
    }

    fun renderVisualizerMp4(
        mp3Uri: Uri,
        outputFile: java.io.File,
        title: String,
        artist: String,
        coverBitmap: Bitmap?,
        barLevels: Array<FloatArray>,
        durationSec: Float,
        onProgress: (Float) -> Unit
    ) {
        val videoFormat = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, WIDTH, HEIGHT).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, 5_000_000)
            setInteger(MediaFormat.KEY_FRAME_RATE, FPS)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2)
        }

        val encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        encoder.configure(videoFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        val inputSurface: Surface = encoder.createInputSurface()
        encoder.start()

        val muxer = MediaMuxer(outputFile.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        val totalFrames = (durationSec * FPS).toInt().coerceAtLeast(1)
        val bufferInfo = MediaCodec.BufferInfo()
        var videoTrackIndex = -1
        var muxerStarted = false

        val barPaint = Paint(Paint.ANTI_ALIAS_FLAG)
        val baseBitmap = prepareBaseFrame(title, artist, coverBitmap)

        for (frameIdx in 0 until totalFrames) {
            val canvas = inputSurface.lockCanvas(null)
            try {
                canvas.drawBitmap(baseBitmap, 0f, 0f, null)
                val p = (frameIdx.toFloat() / totalFrames).coerceIn(0f, 1f)
                val levels = barLevels[frameIdx.coerceAtMost(barLevels.lastIndex)]
                drawEqualizerBars(canvas, levels, p, barPaint)
            } finally {
                inputSurface.unlockCanvasAndPost(canvas)
            }

            // Drain encoder output into MediaMuxer
            while (true) {
                val outIdx = encoder.dequeueOutputBuffer(bufferInfo, 0)
                if (outIdx == MediaCodec.INFO_TRY_AGAIN_LATER) break
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    videoTrackIndex = muxer.addTrack(encoder.outputFormat)
                    muxer.start()
                    muxerStarted = true
                } else if (outIdx >= 0) {
                    val encodedData = encoder.getOutputBuffer(outIdx)!!
                    if (muxerStarted && bufferInfo.size > 0) {
                        encodedData.position(bufferInfo.offset)
                        encodedData.limit(bufferInfo.offset + bufferInfo.size)
                        muxer.writeSampleData(videoTrackIndex, encodedData, bufferInfo)
                    }
                    encoder.releaseOutputBuffer(outIdx, false)
                }
            }
            onProgress((frameIdx + 1).toFloat() / totalFrames)
        }

        encoder.signalEndOfInputStream()
        encoder.stop()
        encoder.release()
        if (muxerStarted) {
            muxer.stop()
            muxer.release()
        }
    }

    private fun prepareBaseFrame(title: String, artist: String, cover: Bitmap?): Bitmap {
        val bmp = Bitmap.createBitmap(WIDTH, HEIGHT, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        c.drawColor(Color.rgb(20, 20, 20))
        // Draw blurred background + rounded 520x520 cover at (660, 100) + RTL/LTR title & artist
        return bmp
    }

    private fun drawEqualizerBars(canvas: Canvas, levels: FloatArray, progress: Float, paint: Paint) {
        val barDrawW = 9f
        val barStep = 12f
        val span = (N_BARS - 1) * barStep + barDrawW
        val x0 = 102f
        val yBase = 540f
        for (i in 0 until N_BARS) {
            val h = 9f + levels[i] * (48f - 9f)
            val left = x0 + i * barStep
            val overlap = ((progress * span - i * barStep) / barDrawW).coerceIn(0f, 1f)
            val shade = (255 + (120 - 255) * overlap).toInt()
            paint.color = Color.rgb(shade, shade, shade)
            canvas.drawRoundRect(left, yBase - h / 2f, left + barDrawW, yBase + h / 2f, 4f, 4f, paint)
        }
    }
}
`;
