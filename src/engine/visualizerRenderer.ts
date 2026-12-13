import type { AudioAnalysisResult } from './audioAnalyzer';

export type FontPresetId = 'bebas' | 'montserrat' | 'poppins' | 'lato' | 'anton' | 'pacifico';

export const FONT_PRESETS: {
  id: FontPresetId;
  label: string;
  family: string;
  titleWeight: 400 | 700;
}[] = [
  { id: 'bebas', label: 'Bebas Neue', family: '"Bebas Neue"', titleWeight: 400 },
  { id: 'montserrat', label: 'Montserrat', family: '"Montserrat"', titleWeight: 700 },
  { id: 'poppins', label: 'Poppins', family: '"Poppins"', titleWeight: 700 },
  { id: 'lato', label: 'Lato', family: '"Lato"', titleWeight: 700 },
  { id: 'anton', label: 'Anton', family: '"Anton"', titleWeight: 400 },
  { id: 'pacifico', label: 'Pacifico', family: '"Pacifico"', titleWeight: 400 },
];

export const VIDEO_W = 1280;
export const VIDEO_H = 720;

const MARGIN_LEFT = 100;
const MARGIN_RIGHT = 100;
const COVER_SIZE = 520;
const GAP = 10;
const COVER_X = VIDEO_W - MARGIN_RIGHT - COVER_SIZE; // 660
const COVER_Y = Math.floor((VIDEO_H - COVER_SIZE) / 2); // 100
const TEXT_X = MARGIN_LEFT; // 100
const TEXT_W = COVER_X - GAP - MARGIN_LEFT; // 550

const WAVE_Y_BASE = 540;
const WAVE_HEIGHT = 40;
const N_BARS = 40;
const BAR_W = 8;
const BAR_DRAW_W = BAR_W + 1; // 9
const BAR_STEP = 12;
const BARS_SPAN = (N_BARS - 1) * BAR_STEP + BAR_DRAW_W; // 477
const BARS_X0 = 102;
const WAVE_X0 = TEXT_X; // 100
const WAVE_X1 = BARS_X0 + BARS_SPAN; // 579
const BAR_MAX_H = 2 * Math.floor(WAVE_HEIGHT * 0.6); // 48
const BAR_MIN_H = BAR_DRAW_W; // 9
const BAR_RADIUS = Math.max(2, Math.floor(BAR_W / 2)); // 4
const PLAYED_SHADE = 120;

const RTL_RE = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

export function isRtlText(text: string): boolean {
  return RTL_RE.test(text);
}

export function fmtTime(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

export interface PreparedVisualizerScene {
  baseCanvas: HTMLCanvasElement;
  timeFont: string;
  timeYBaseline: number;
  totalText: string;
  duration: number;
  fontPreset: FontPresetId;
}

function getFontSpec(preset: FontPresetId, rtl: boolean): { family: string; titleWeight: number } {
  if (rtl) {
    return { family: '"Vazirmatn", sans-serif', titleWeight: 700 };
  }
  const found = FONT_PRESETS.find((f) => f.id === preset);
  return {
    family: `${found ? found.family : '"Bebas Neue"'}, "Vazirmatn", sans-serif`,
    titleWeight: found ? found.titleWeight : 400,
  };
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  font: string,
  maxWidth: number,
  maxLines = 2
): string[] {
  ctx.save();
  ctx.font = font;
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    ctx.restore();
    return [''];
  }

  const lines: string[] = [];
  while (words.length > 0 && lines.length < maxLines) {
    let current = words.shift()!;
    while (words.length > 0 && ctx.measureText(`${current} ${words[0]}`).width <= maxWidth) {
      current = `${current} ${words.shift()!}`;
    }
    lines.push(current);
  }

  for (let i = 0; i < lines.length; i++) {
    const cut = words.length > 0 && i === lines.length - 1;
    if (cut || ctx.measureText(lines[i]).width > maxWidth) {
      let trimmed = lines[i].trimEnd();
      while (trimmed.length > 0 && ctx.measureText(`${trimmed}…`).width > maxWidth) {
        trimmed = trimmed.slice(0, -1).trimEnd();
      }
      lines[i] = `${trimmed}…`;
    }
  }
  ctx.restore();
  return lines;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

export async function loadImageFromUrl(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = url;
  });
}

export async function ensureVisualizerFontsLoaded(
  preset: FontPresetId,
  sampleText = 'Sample Track 01:23'
): Promise<void> {
  if (typeof document === 'undefined' || !('fonts' in document)) return;
  const info = FONT_PRESETS.find((f) => f.id === preset) ?? FONT_PRESETS[0];
  const family = info.family.replace(/"/g, '');
  try {
    await document.fonts.ready;
    await Promise.allSettled([
      document.fonts.load(`${info.titleWeight} 84px "${family}"`, `${sampleText} ABCabc0123456789:`),
      document.fonts.load(`400 36px "${family}"`, `${sampleText} ABCabc0123456789:`),
      document.fonts.load(`700 84px "Vazirmatn"`, `آهنگ نمونه ${sampleText}`),
      document.fonts.load(`400 36px "Vazirmatn"`, `خواننده نمونه ${sampleText}`),
    ]);
  } catch {
    // Non-fatal: browser uses fallback if offline before cache warm
  }
}

export function preloadAllVisualizerFonts(): void {
  for (const preset of FONT_PRESETS) {
    void ensureVisualizerFontsLoaded(preset.id);
  }
}

let cachedBgKey = '';
let cachedBgCanvas: HTMLCanvasElement | null = null;

async function getBackgroundAndCoverCanvas(coverUrl: string): Promise<HTMLCanvasElement> {
  if (cachedBgKey === coverUrl && cachedBgCanvas) {
    return cachedBgCanvas;
  }

  const coverImg = await loadImageFromUrl(coverUrl);
  const bgCanvas = document.createElement('canvas');
  bgCanvas.width = VIDEO_W;
  bgCanvas.height = VIDEO_H;
  const ctx = bgCanvas.getContext('2d')!;

  // 1) Blurred background with zoom_out_factor=0.92, blur_radius=55, darken_alpha=0.20
  const baseScale = Math.max(VIDEO_W / coverImg.width, VIDEO_H / coverImg.height);
  const candidate = baseScale * 0.92;
  const scale = candidate > 1.0 ? candidate : baseScale;
  const drawW = coverImg.width * scale;
  const drawH = coverImg.height * scale;
  const drawX = (VIDEO_W - drawW) / 2;
  const drawY = (VIDEO_H - drawH) / 2;

  ctx.save();
  ctx.fillStyle = '#0B0C10';
  ctx.fillRect(0, 0, VIDEO_W, VIDEO_H);
  const pad = 120;
  ctx.filter = 'blur(55px) contrast(1.05) saturate(1.05)';
  ctx.drawImage(coverImg, drawX - pad * 0.15, drawY - pad * 0.15, drawW + pad * 0.3, drawH + pad * 0.3);
  ctx.restore();

  // Darken overlay (0.20)
  ctx.fillStyle = 'rgba(0, 0, 0, 0.20)';
  ctx.fillRect(0, 0, VIDEO_W, VIDEO_H);

  // 2) Cover square on right (center-cropped, radius=40)
  ctx.save();
  drawRoundedRectPath(ctx, COVER_X, COVER_Y, COVER_SIZE, COVER_SIZE, 40);
  ctx.clip();
  const minSide = Math.min(coverImg.width, coverImg.height);
  const sx = (coverImg.width - minSide) / 2;
  const sy = (coverImg.height - minSide) / 2;
  ctx.drawImage(coverImg, sx, sy, minSide, minSide, COVER_X, COVER_Y, COVER_SIZE, COVER_SIZE);
  ctx.restore();

  cachedBgKey = coverUrl;
  cachedBgCanvas = bgCanvas;
  return bgCanvas;
}

export function clearVisualizerSceneCache(): void {
  if (cachedBgCanvas) {
    cachedBgCanvas.width = 0;
    cachedBgCanvas.height = 0;
    cachedBgCanvas = null;
  }
  cachedBgKey = '';
}

export async function prepareVisualizerScene(options: {
  title: string;
  artist: string;
  coverUrl: string;
  duration: number;
  fontPreset: FontPresetId;
}): Promise<PreparedVisualizerScene> {
  const { title, artist, coverUrl, duration, fontPreset } = options;
  await ensureVisualizerFontsLoaded(fontPreset, `${title} ${artist}`);

  const bgOnlyCanvas = await getBackgroundAndCoverCanvas(coverUrl);
  const baseCanvas = document.createElement('canvas');
  baseCanvas.width = VIDEO_W;
  baseCanvas.height = VIDEO_H;
  const ctx = baseCanvas.getContext('2d')!;
  ctx.drawImage(bgOnlyCanvas, 0, 0);

  // 3) Title & Artist text
  const titleRtl = isRtlText(title);
  const artistRtl = isRtlText(artist);
  const titleSpec = getFontSpec(fontPreset, titleRtl);
  const artistSpec = getFontSpec(fontPreset, artistRtl);
  const timeSpec = getFontSpec(fontPreset, false);

  const titleFont = `${titleSpec.titleWeight} 84px ${titleSpec.family}`;
  const artistFont = `400 36px ${artistSpec.family}`;
  const timeFont = `400 36px ${timeSpec.family}`;

  const titleLines = wrapTextLines(ctx, title, titleFont, TEXT_W, 2);
  const artistLines = wrapTextLines(ctx, artist, artistFont, TEXT_W - 30, 2);

  const TITLE_STEP = Math.floor(84 * (titleRtl ? 1.35 : 1.0));
  const ARTIST_STEP = Math.floor(36 * (artistRtl ? 1.3 : 1.25));
  const TITLE_UP = 15;
  const ARTIST_DOWN = 16;

  let yStart = 274 - TITLE_UP;
  const ARTIST_GAP = 366 + ARTIST_DOWN - yStart - 84;
  const bottomEst =
    yStart +
    titleLines.length * TITLE_STEP +
    ARTIST_GAP +
    (artistLines.length - 1) * ARTIST_STEP +
    36;
  yStart -= Math.min(Math.max(0, bottomEst - 480), 150);

  // Draw title lines
  ctx.save();
  ctx.font = titleFont;
  ctx.fillStyle = '#FFFFFF';
  ctx.textBaseline = 'top';
  let yCursor = yStart;
  for (const line of titleLines) {
    if (titleRtl) {
      ctx.direction = 'rtl';
      ctx.textAlign = 'right';
      ctx.fillText(line, TEXT_X + TEXT_W, yCursor);
    } else {
      ctx.direction = 'ltr';
      ctx.textAlign = 'left';
      ctx.fillText(line, TEXT_X, yCursor);
    }
    yCursor += TITLE_STEP;
  }
  ctx.restore();

  // Draw artist lines
  ctx.save();
  ctx.font = artistFont;
  ctx.fillStyle = 'rgb(180, 180, 180)';
  ctx.textBaseline = 'top';
  let artistY = yCursor + ARTIST_GAP;
  for (const line of artistLines) {
    if (artistRtl) {
      ctx.direction = 'rtl';
      ctx.textAlign = 'right';
      ctx.fillText(line, TEXT_X + TEXT_W, artistY);
    } else {
      ctx.direction = 'ltr';
      ctx.textAlign = 'left';
      ctx.fillText(line, TEXT_X, artistY);
    }
    artistY += ARTIST_STEP;
  }
  ctx.restore();

  return {
    baseCanvas,
    timeFont,
    timeYBaseline: COVER_Y + COVER_SIZE,
    totalText: fmtTime(duration),
    duration,
    fontPreset,
  };
}

export function renderVisualizerFrame(
  ctx: CanvasRenderingContext2D,
  scene: PreparedVisualizerScene,
  analysis: AudioAnalysisResult,
  t: number
): void {
  const { fps, nBars, nFrames, barLevels, duration } = analysis;
  const clampedT = Math.max(0, Math.min(t, duration));
  const frameIdx = Math.min(nFrames - 1, Math.max(0, Math.round(clampedT * fps)));
  const p = Math.min(1, Math.max(0, clampedT / Math.max(1e-6, duration)));

  // Copy pre-rendered static background + cover + title/artist
  ctx.globalAlpha = 1;
  ctx.drawImage(scene.baseCanvas, 0, 0);

  // Draw 40 pill-shaped equalizer bars
  const offset = frameIdx * nBars;
  for (let idx = 0; idx < nBars; idx++) {
    const v = barLevels[offset + idx];
    const h = BAR_MIN_H + v * (BAR_MAX_H - BAR_MIN_H);
    const left = BARS_X0 + idx * BAR_STEP;
    const overlap = Math.min(1.0, Math.max(0.0, (p * BARS_SPAN - (idx * BAR_STEP)) / BAR_DRAW_W));
    const shade = Math.round(255 + (PLAYED_SHADE - 255) * overlap);

    ctx.fillStyle = `rgb(${shade}, ${shade}, ${shade})`;
    drawRoundedRectPath(ctx, left, WAVE_Y_BASE - h / 2, BAR_DRAW_W, h, BAR_RADIUS);
    ctx.fill();
  }

  // Draw elapsed & total time aligned to bottom edge of cover
  ctx.save();
  ctx.font = scene.timeFont;
  ctx.fillStyle = 'rgb(200, 200, 200)';
  ctx.textBaseline = 'alphabetic';
  ctx.direction = 'ltr';
  ctx.textAlign = 'left';
  ctx.fillText(fmtTime(clampedT), WAVE_X0, scene.timeYBaseline);
  ctx.textAlign = 'right';
  ctx.fillText(scene.totalText, WAVE_X1, scene.timeYBaseline);
  ctx.restore();

  // 1-second fade-in / fade-out
  let alpha = 1.0;
  const fadeDur = 1.0;
  if (clampedT < fadeDur) {
    alpha = Math.max(0, clampedT / fadeDur);
  } else if (clampedT > duration - fadeDur) {
    alpha = Math.max(0, (duration - clampedT) / fadeDur);
  }
  if (alpha < 0.999) {
    ctx.fillStyle = `rgba(0, 0, 0, ${1 - alpha})`;
    ctx.fillRect(0, 0, VIDEO_W, VIDEO_H);
  }
}
