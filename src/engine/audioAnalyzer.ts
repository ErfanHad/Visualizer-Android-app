import { analyzeMonoPcm, type AudioAnalysisResult } from './audioAnalyzerCore';
import type {
  AudioAnalyzerWorkerRequest,
  AudioAnalyzerWorkerResponse,
} from './audioAnalyzer.worker';

export type { AudioAnalysisResult } from './audioAnalyzerCore';
export { analyzeMonoPcm } from './audioAnalyzerCore';

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Analysis cancelled', 'AbortError');
  }
  const err = new Error('Analysis cancelled');
  err.name = 'AbortError';
  return err;
}

export function extractMonoPcm(audioBuffer: AudioBuffer): Float32Array {
  const channels = audioBuffer.numberOfChannels;
  const totalSamples = audioBuffer.length;
  const mono = new Float32Array(totalSamples);

  if (channels === 1) {
    mono.set(audioBuffer.getChannelData(0));
  } else {
    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = audioBuffer.getChannelData(1);
    for (let i = 0; i < totalSamples; i++) {
      mono[i] = 0.5 * (ch0[i] + ch1[i]);
    }
  }
  return mono;
}

function analyzeInWorker(
  mono: Float32Array,
  sampleRate: number,
  duration: number,
  channels: number,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal
): Promise<AudioAnalysisResult> {
  return new Promise<AudioAnalysisResult>((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    let worker: Worker;
    try {
      worker = new Worker(new URL('./audioAnalyzer.worker.ts', import.meta.url), {
        type: 'module',
      });
    } catch (err) {
      reject(err);
      return;
    }

    let settled = false;

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', handleAbort);
      }
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      worker.terminate();
    };

    const handleAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };

    if (signal) {
      signal.addEventListener('abort', handleAbort, { once: true });
    }

    worker.onmessage = (ev: MessageEvent<AudioAnalyzerWorkerResponse>) => {
      if (settled) return;
      const msg = ev.data;
      if (!msg) return;

      if (msg.type === 'progress') {
        onProgress?.(msg.pct);
      } else if (msg.type === 'done') {
        settled = true;
        cleanup();
        resolve(msg.result);
      } else if (msg.type === 'error') {
        settled = true;
        cleanup();
        if (msg.isAbort) {
          reject(createAbortError());
        } else {
          reject(new Error(msg.message || 'Worker analysis error'));
        }
      }
    };

    worker.onerror = (ev) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(ev.message || 'Audio analysis worker failed'));
    };

    worker.onmessageerror = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Audio analysis worker message error'));
    };

    const request: AudioAnalyzerWorkerRequest = {
      type: 'analyze',
      monoBuffer: mono.buffer as ArrayBuffer,
      sampleRate,
      duration,
      channels,
    };

    // Transfer mono.buffer without copying; audioBufferRef remains intact on main thread for playback/export
    worker.postMessage(request, [mono.buffer]);
  });
}

export async function analyzeAudioBuffer(
  audioBuffer: AudioBuffer,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal
): Promise<AudioAnalysisResult> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const mono = extractMonoPcm(audioBuffer);

  if (typeof Worker !== 'undefined') {
    try {
      return await analyzeInWorker(
        mono,
        audioBuffer.sampleRate,
        audioBuffer.duration,
        audioBuffer.numberOfChannels,
        onProgress,
        signal
      );
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      if (signal?.aborted) {
        throw createAbortError();
      }
      console.warn('[AudioAnalyzer] Worker failed; falling back to chunked main-thread analysis.', err);
    }
  }

  // Fallback path if Worker is unsupported or failed: re-extract if mono buffer was detached by postMessage
  const fallbackMono = mono.byteLength > 0 ? mono : extractMonoPcm(audioBuffer);
  return analyzeMonoPcm(
    {
      mono: fallbackMono,
      sampleRate: audioBuffer.sampleRate,
      duration: audioBuffer.duration,
      channels: audioBuffer.numberOfChannels,
    },
    {
      yieldEveryFrames: 60,
      onProgress,
      shouldAbort: () => Boolean(signal?.aborted),
    }
  );
}
