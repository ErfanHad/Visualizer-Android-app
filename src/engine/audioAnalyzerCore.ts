export interface AudioAnalysisResult {
  fps: number;
  duration: number;
  nBars: number;
  nFrames: number;
  /** Flattened bar levels [frame * nBars + bar], range [0..1] */
  barLevels: Float32Array;
  /** Energy curve [0..1] per frame */
  energyCurve: Float32Array;
  avgEnergy: number;
  sampleRate: number;
  channels: number;
}

export interface MonoPcmInput {
  mono: Float32Array;
  sampleRate: number;
  duration: number;
  channels: number;
}

export interface AnalyzeMonoOptions {
  onProgress?: (pct: number) => void;
  /** Yield to event loop every N frames when running on Main Thread fallback (0 = no yield, e.g. Web Worker) */
  yieldEveryFrames?: number;
  shouldAbort?: () => boolean;
}

const FPS = 30;
const N_BARS = 40;
const FMIN = 45.0;
const FMAX = 16000.0;
const DB_RANGE = 34.0;
const CONTRAST = 1.4;
const ATTACK_CALM = 200.0;
const ATTACK_ENERGETIC = 22.0;
const RELEASE_CALM = 480.0;
const RELEASE_ENERGETIC = 170.0;
const PUNCH_CALM = 0.20;
const PUNCH_ENERGETIC = 0.55;

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Analysis cancelled', 'AbortError');
  }
  const err = new Error('Analysis cancelled');
  err.name = 'AbortError';
  return err;
}

function createHannWindow(size: number): { win: Float32Array; sum: number } {
  const win = new Float32Array(size);
  let sum = 0;
  const denom = size - 1;
  for (let i = 0; i < size; i++) {
    const v = 0.5 * (1.0 - Math.cos((2.0 * Math.PI * i) / denom));
    win[i] = v;
    sum += v;
  }
  return { win, sum };
}

class RealFFT {
  readonly size: number;
  private readonly cosTable: Float32Array;
  private readonly sinTable: Float32Array;
  private readonly bitRev: Uint16Array;
  private readonly re: Float32Array;
  private readonly im: Float32Array;

  constructor(size: number) {
    this.size = size;
    const half = size >> 1;
    this.cosTable = new Float32Array(half);
    this.sinTable = new Float32Array(half);
    for (let i = 0; i < half; i++) {
      const angle = (-2.0 * Math.PI * i) / size;
      this.cosTable[i] = Math.cos(angle);
      this.sinTable[i] = Math.sin(angle);
    }

    this.bitRev = new Uint16Array(size);
    const bits = Math.round(Math.log2(size));
    for (let i = 0; i < size; i++) {
      let x = i;
      let y = 0;
      for (let b = 0; b < bits; b++) {
        y = (y << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = y;
    }

    this.re = new Float32Array(size);
    this.im = new Float32Array(size);
  }

  /** Computes magnitude spectrum of windowed signal (length size/2 + 1) into outMag */
  computeMagnitude(frame: Float32Array, outMag: Float32Array): void {
    const n = this.size;
    const re = this.re;
    const im = this.im;
    const bitRev = this.bitRev;

    for (let i = 0; i < n; i++) {
      re[i] = frame[bitRev[i]];
      im[i] = 0;
    }

    for (let len = 2; len <= n; len <<= 1) {
      const halfLen = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let j = 0; j < halfLen; j++) {
          const k = j * step;
          const cos = this.cosTable[k];
          const sin = this.sinTable[k];
          const idx1 = i + j;
          const idx2 = idx1 + halfLen;
          const tre = re[idx2] * cos - im[idx2] * sin;
          const tim = re[idx2] * sin + im[idx2] * cos;
          re[idx2] = re[idx1] - tre;
          im[idx2] = im[idx1] - tim;
          re[idx1] += tre;
          im[idx1] += tim;
        }
      }
    }

    const bins = (n >> 1) + 1;
    for (let i = 0; i < bins; i++) {
      outMag[i] = Math.hypot(re[i], im[i]);
    }
  }
}

function geomspace(start: number, stop: number, num: number): Float64Array {
  const out = new Float64Array(num);
  const logStart = Math.log(start);
  const logStop = Math.log(stop);
  for (let i = 0; i < num; i++) {
    out[i] = Math.exp(logStart + ((logStop - logStart) * i) / (num - 1));
  }
  return out;
}

function buildBandWeightTable(sr: number, nFft: number, edges: Float64Array): {
  bins: Uint16Array[];
  weights: Float32Array[];
} {
  const nBins = (nFft >> 1) + 1;
  const binWidth = sr / nFft;
  const half = binWidth / 2;

  const bins: Uint16Array[] = [];
  const weights: Float32Array[] = [];

  for (let b = 0; b < N_BARS; b++) {
    const lo = edges[b];
    const hi = edges[b + 1];
    const idxList: number[] = [];
    const wList: number[] = [];
    for (let k = 0; k < nBins; k++) {
      const f = k * binWidth;
      const overlap = Math.min(f + half, hi) - Math.max(f - half, lo);
      if (overlap > 0) {
        idxList.push(k);
        wList.push(overlap / (2 * half));
      }
    }
    bins.push(new Uint16Array(idxList));
    weights.push(new Float32Array(wList));
  }
  return { bins, weights };
}

function hzToMel(hz: number): number {
  return 2595.0 * Math.log10(1.0 + hz / 700.0);
}

function melToHz(mel: number): number {
  return 700.0 * (Math.pow(10.0, mel / 2595.0) - 1.0);
}

function buildMelFilterbank(sr: number, nFft: number, nMels: number): {
  bins: Uint16Array[];
  weights: Float32Array[];
} {
  const nBins = (nFft >> 1) + 1;
  const melMin = hzToMel(0);
  const melMax = hzToMel(sr / 2);
  const melPoints = new Float64Array(nMels + 2);
  for (let i = 0; i < nMels + 2; i++) {
    melPoints[i] = melToHz(melMin + ((melMax - melMin) * i) / (nMels + 1));
  }
  const fftFreqs = new Float64Array(nBins);
  for (let k = 0; k < nBins; k++) {
    fftFreqs[k] = (k * sr) / nFft;
  }

  const bins: Uint16Array[] = [];
  const weights: Float32Array[] = [];

  for (let m = 0; m < nMels; m++) {
    const fLeft = melPoints[m];
    const fCenter = melPoints[m + 1];
    const fRight = melPoints[m + 2];
    const enorm = 2.0 / Math.max(1e-9, fRight - fLeft);
    const idxList: number[] = [];
    const wList: number[] = [];
    for (let k = 0; k < nBins; k++) {
      const f = fftFreqs[k];
      let w = 0;
      if (f >= fLeft && f <= fCenter) {
        w = (f - fLeft) / Math.max(1e-9, fCenter - fLeft);
      } else if (f > fCenter && f <= fRight) {
        w = (fRight - f) / Math.max(1e-9, fRight - fCenter);
      }
      if (w > 0) {
        idxList.push(k);
        wList.push(w * enorm);
      }
    }
    bins.push(new Uint16Array(idxList));
    weights.push(new Float32Array(wList));
  }
  return { bins, weights };
}

function movingAverage(x: Float32Array, winInput: number): Float32Array {
  const n = x.length;
  const win = Math.min(winInput, n) | 1;
  const half = win >> 1;
  const out = new Float32Array(n);
  if (n === 0) return out;

  // Prefix sum over edge-padded array
  const padLen = n + 2 * half;
  const prefix = new Float64Array(padLen + 1);
  for (let i = 0; i < padLen; i++) {
    const srcIdx = Math.min(n - 1, Math.max(0, i - half));
    prefix[i + 1] = prefix[i] + x[srcIdx];
  }
  for (let i = 0; i < n; i++) {
    out[i] = (prefix[i + win] - prefix[i]) / win;
  }
  return out;
}

function percentile(arr: Float32Array, q: number): number {
  const sorted = Float32Array.from(arr).sort();
  if (sorted.length === 0) return -60;
  const idx = (q / 100.0) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function medianOfWindow(buf: Float32Array, len: number): number {
  const tmp = buf.subarray(0, len);
  tmp.sort();
  return tmp[len >> 1];
}

export async function analyzeMonoPcm(
  input: MonoPcmInput,
  options: AnalyzeMonoOptions = {}
): Promise<AudioAnalysisResult> {
  const { mono, sampleRate: sr, duration, channels } = input;
  const { onProgress, yieldEveryFrames = 0, shouldAbort } = options;
  const totalSamples = mono.length;

  const checkAbort = () => {
    if (shouldAbort?.()) {
      throw createAbortError();
    }
  };
  checkAbort();

  const hopLength = Math.max(1, Math.floor(sr / FPS));
  const nFrames = Math.max(1, Math.floor(totalSamples / hopLength) + 1);

  const edges = geomspace(FMIN, FMAX, N_BARS + 1);
  const centers = new Float64Array(N_BARS);
  for (let b = 0; b < N_BARS; b++) {
    centers[b] = Math.sqrt(edges[b] * edges[b + 1]);
  }

  const { win: win2048, sum: sum2048 } = createHannWindow(2048);
  const { win: win4096, sum: sum4096 } = createHannWindow(4096);
  const fft2048 = new RealFFT(2048);
  const fft4096 = new RealFFT(4096);

  const bands2048 = buildBandWeightTable(sr, 2048, edges);
  const bands4096 = buildBandWeightTable(sr, 4096, edges);
  const nMels = 64;
  const melFb = buildMelFilterbank(sr, 2048, nMels);

  // Store bandDb [N_BARS * nFrames] and melPower [nMels * nFrames] without holding huge STFT matrices in RAM
  const bandDb = new Float32Array(N_BARS * nFrames);
  const melPower = new Float32Array(nMels * nFrames);

  const frame2048 = new Float32Array(2048);
  const frame4096 = new Float32Array(4096);
  const mag2048 = new Float32Array(1025);
  const mag4096 = new Float32Array(2049);
  const pow2048 = new Float32Array(1025);
  const pow4096 = new Float32Array(2049);

  const scale2048 = 2.0 / sum2048;
  const scale4096 = 2.0 / sum4096;

  let maxMelPower = 1e-12;
  let lastProgressPct = -1;
  const emitProgress = (pct: number) => {
    if (!onProgress || pct === lastProgressPct) return;
    lastProgressPct = pct;
    onProgress(pct);
  };

  for (let t = 0; t < nFrames; t++) {
    const centerSample = t * hopLength;

    // 2048 centered frame (reflect/zero pad at boundaries)
    const start2048 = centerSample - 1024;
    for (let i = 0; i < 2048; i++) {
      const idx = start2048 + i;
      const sample = idx >= 0 && idx < totalSamples ? mono[idx] : 0;
      frame2048[i] = sample * win2048[i];
    }
    fft2048.computeMagnitude(frame2048, mag2048);

    for (let k = 0; k < 1025; k++) {
      const p = mag2048[k] * scale2048;
      pow2048[k] = p * p;
    }

    // 4096 centered frame (only needed for bass < 250 Hz)
    const start4096 = centerSample - 2048;
    for (let i = 0; i < 4096; i++) {
      const idx = start4096 + i;
      const sample = idx >= 0 && idx < totalSamples ? mono[idx] : 0;
      frame4096[i] = sample * win4096[i];
    }
    fft4096.computeMagnitude(frame4096, mag4096);
    for (let k = 0; k < 2049; k++) {
      const p = mag4096[k] * scale4096;
      pow4096[k] = p * p;
    }

    // Band dB (4096 for <250Hz, 2048 for >=250Hz)
    for (let b = 0; b < N_BARS; b++) {
      const use4096 = centers[b] < 250.0;
      const bIdx = use4096 ? bands4096.bins[b] : bands2048.bins[b];
      const bW = use4096 ? bands4096.weights[b] : bands2048.weights[b];
      const powSrc = use4096 ? pow4096 : pow2048;
      let acc = 0;
      for (let j = 0; j < bIdx.length; j++) {
        acc += bW[j] * powSrc[bIdx[j]];
      }
      bandDb[b * nFrames + t] = 10.0 * Math.log10(acc + 1e-12);
    }

    // Mel spectrogram power (for mood/energy estimation)
    for (let m = 0; m < nMels; m++) {
      const mIdx = melFb.bins[m];
      const mW = melFb.weights[m];
      let acc = 0;
      for (let j = 0; j < mIdx.length; j++) {
        const mag = mag2048[mIdx[j]];
        acc += mW[j] * (mag * mag);
      }
      melPower[m * nFrames + t] = acc;
      if (acc > maxMelPower) maxMelPower = acc;
    }

    if (t % 90 === 0) {
      checkAbort();
      emitProgress(Math.round((t / nFrames) * 75));
    }
    if (yieldEveryFrames > 0 && t > 0 && t % yieldEveryFrames === 0) {
      await new Promise((r) => setTimeout(r, 0));
      checkAbort();
    }
  }

  checkAbort();
  emitProgress(75);

  // Compute music energy curve (0 = calm .. 1 = energetic)
  const melDb = new Float32Array(nMels * nFrames);
  const floorMel = 10.0 * Math.log10(maxMelPower) - 60.0;
  for (let i = 0; i < melPower.length; i++) {
    const db = 10.0 * Math.log10(Math.max(melPower[i], 1e-12));
    melDb[i] = Math.max(db, floorMel);
  }

  // Spectral flux across mel bands
  const flux = new Float32Array(nFrames);
  for (let t = 1; t < nFrames; t++) {
    let sumDiff = 0;
    for (let m = 0; m < nMels; m++) {
      const diff = melDb[m * nFrames + t] - melDb[m * nFrames + (t - 1)];
      if (diff > 0) sumDiff += diff;
    }
    flux[t] = sumDiff / nMels;
  }

  // Peak picking matching librosa.util.peak_pick(flux, pre_max=2, post_max=2, pre_avg=5, post_avg=5, delta=0.5, wait=3)
  const onsets = new Float32Array(nFrames);
  let lastPeak = -100;
  for (let t = 0; t < nFrames; t++) {
    if (t - lastPeak <= 3) continue;
    let maxVal = -Infinity;
    for (let k = Math.max(0, t - 2); k <= Math.min(nFrames - 1, t + 2); k++) {
      if (flux[k] > maxVal) maxVal = flux[k];
    }
    if (flux[t] < maxVal) continue;

    let avgSum = 0;
    let avgCount = 0;
    for (let k = Math.max(0, t - 5); k <= Math.min(nFrames - 1, t + 5); k++) {
      avgSum += flux[k];
      avgCount++;
    }
    if (flux[t] >= avgSum / avgCount + 0.5) {
      onsets[t] = FPS;
      lastPeak = t;
    }
  }

  // Fast HPSS approximation on 64-bin Mel magnitude for percussive energy share
  const melMag = new Float32Array(nMels * nFrames);
  for (let i = 0; i < melPower.length; i++) {
    melMag[i] = Math.sqrt(melPower[i]);
  }
  const percussiveRatio = new Float32Array(nFrames);
  const timeBuf = new Float32Array(31);
  const freqBuf = new Float32Array(17);

  for (let t = 0; t < nFrames; t++) {
    let percSum = 0;
    let totSum = 0;
    for (let m = 0; m < nMels; m++) {
      const sVal = melMag[m * nFrames + t];
      totSum += sVal * sVal;

      // Time median (harmonic)
      for (let dt = -15; dt <= 15; dt++) {
        const ti = Math.min(nFrames - 1, Math.max(0, t + dt));
        timeBuf[dt + 15] = melMag[m * nFrames + ti];
      }
      const harm = medianOfWindow(timeBuf, 31);

      // Freq median (percussive)
      for (let dm = -8; dm <= 8; dm++) {
        const mi = Math.min(nMels - 1, Math.max(0, m + dm));
        freqBuf[dm + 8] = melMag[mi * nFrames + t];
      }
      const perc = medianOfWindow(freqBuf, 17);

      const h2 = harm * harm;
      const p2 = perc * perc;
      const denom = h2 + p2;
      const maskPerc = denom > 0 ? p2 / denom : 0;
      const pVal = sVal * maskPerc;
      percSum += pVal * pVal;
    }
    percussiveRatio[t] = totSum > 1e-12 ? percSum / totSum : 0;

    if (t % 120 === 0) {
      checkAbort();
      emitProgress(75 + Math.round((t / nFrames) * 13));
    }
    if (yieldEveryFrames > 0 && t > 0 && t % yieldEveryFrames === 0) {
      await new Promise((r) => setTimeout(r, 0));
      checkAbort();
    }
  }

  checkAbort();

  const win6s = 6 * FPS;
  const rate = movingAverage(onsets, win6s);
  const change = movingAverage(flux, win6s);
  const drums = movingAverage(percussiveRatio, win6s);

  const rawEnergy = new Float32Array(nFrames);
  for (let t = 0; t < nFrames; t++) {
    const r = Math.min(1, Math.max(0, (rate[t] - 1.2) / 2.8));
    const c = Math.min(1, Math.max(0, (change[t] - 0.4) / 2.1));
    const d = Math.min(1, Math.max(0, (drums[t] - 0.03) / 0.15));
    rawEnergy[t] = 0.4 * r + 0.35 * c + 0.25 * d;
  }
  const energyCurve = movingAverage(rawEnergy, 2 * FPS);

  let avgEnergy = 0;
  for (let t = 0; t < nFrames; t++) avgEnergy += energyCurve[t];
  avgEnergy /= nFrames;

  emitProgress(88);
  if (yieldEveryFrames > 0) {
    await new Promise((r) => setTimeout(r, 0));
    checkAbort();
  }

  // 1) Loudness per band scaled to 99.5th percentile
  const peakDb = new Float32Array(N_BARS);
  let maxPeak = -Infinity;
  const rowBuf = new Float32Array(nFrames);
  for (let b = 0; b < N_BARS; b++) {
    rowBuf.set(bandDb.subarray(b * nFrames, (b + 1) * nFrames));
    const p = percentile(rowBuf, 99.5);
    peakDb[b] = p;
    if (p > maxPeak) maxPeak = p;
  }
  const peakFloor = Math.max(maxPeak - 30.0, -60.0);
  for (let b = 0; b < N_BARS; b++) {
    peakDb[b] = Math.max(peakDb[b], peakFloor);
  }

  checkAbort();
  emitProgress(93);

  // 2) Punch + neighbor blending
  const target = new Float32Array(N_BARS * nFrames);
  const clippedRow = new Float32Array(nFrames);

  for (let b = 0; b < N_BARS; b++) {
    const floorDb = peakDb[b] - DB_RANGE;
    const baseOffset = b * nFrames;
    for (let t = 0; t < nFrames; t++) {
      clippedRow[t] = Math.max(bandDb[baseOffset + t], floorDb);
    }
    const avgRow = movingAverage(clippedRow, FPS | 1);
    for (let t = 0; t < nFrames; t++) {
      const level = Math.min(1.0, Math.max(0.0, (bandDb[baseOffset + t] - floorDb) / DB_RANGE));
      const boost = Math.min(1.0, Math.max(0.0, 0.6 + (clippedRow[t] - avgRow[t]) / 10.0));
      const e = energyCurve[t];
      const punch = PUNCH_CALM + (PUNCH_ENERGETIC - PUNCH_CALM) * e;
      const val =
        (Math.pow(level, CONTRAST) * (1.0 - punch + punch * boost)) / (1.0 - punch * 0.1);
      target[baseOffset + t] = Math.min(1.0, Math.max(0.0, val));
    }
  }

  // Neighbor bar blending (0.12, 0.76, 0.12)
  const blended = new Float32Array(N_BARS * nFrames);
  for (let b = 0; b < N_BARS; b++) {
    const bPrev = Math.max(0, b - 1);
    const bNext = Math.min(N_BARS - 1, b + 1);
    for (let t = 0; t < nFrames; t++) {
      blended[b * nFrames + t] =
        0.12 * target[bPrev * nFrames + t] +
        0.76 * target[b * nFrames + t] +
        0.12 * target[bNext * nFrames + t];
    }
  }

  // 3) Attack / release smoothing (stored frame-major [t * N_BARS + b] for fast frame lookup)
  const barLevels = new Float32Array(nFrames * N_BARS);
  const current = new Float32Array(N_BARS);

  for (let t = 0; t < nFrames; t++) {
    const e = energyCurve[t];
    const attackMs = ATTACK_CALM * Math.pow(ATTACK_ENERGETIC / ATTACK_CALM, e);
    const releaseMs = RELEASE_CALM * Math.pow(RELEASE_ENERGETIC / RELEASE_CALM, e);
    const rise = 1.0 - Math.exp(-1000.0 / (FPS * attackMs));
    const fall = 1.0 - Math.exp(-1000.0 / (FPS * releaseMs));

    const outOffset = t * N_BARS;
    for (let b = 0; b < N_BARS; b++) {
      const targ = blended[b * nFrames + t];
      const cur = current[b];
      const speed = targ > cur ? rise : fall;
      const next = cur + speed * (targ - cur);
      current[b] = next;
      barLevels[outOffset + b] = next;
    }
  }

  checkAbort();
  emitProgress(100);

  return {
    fps: FPS,
    duration,
    nBars: N_BARS,
    nFrames,
    barLevels,
    energyCurve,
    avgEnergy,
    sampleRate: sr,
    channels,
  };
}
