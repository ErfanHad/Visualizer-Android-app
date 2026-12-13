import { analyzeMonoPcm, type AudioAnalysisResult } from './audioAnalyzerCore';

export interface AudioAnalyzerWorkerRequest {
  type: 'analyze';
  monoBuffer: ArrayBuffer;
  sampleRate: number;
  duration: number;
  channels: number;
}

export type AudioAnalyzerWorkerResponse =
  | { type: 'progress'; pct: number }
  | { type: 'done'; result: AudioAnalysisResult }
  | { type: 'error'; message: string; isAbort?: boolean };

interface WorkerSelfScope {
  onmessage: ((ev: MessageEvent<AudioAnalyzerWorkerRequest>) => void) | null;
  postMessage: (message: AudioAnalyzerWorkerResponse, transfer?: Transferable[]) => void;
}

const workerScope = self as unknown as WorkerSelfScope;

workerScope.onmessage = async (ev: MessageEvent<AudioAnalyzerWorkerRequest>) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'analyze') return;

  try {
    const mono = new Float32Array(msg.monoBuffer);
    const result = await analyzeMonoPcm(
      {
        mono,
        sampleRate: msg.sampleRate,
        duration: msg.duration,
        channels: msg.channels,
      },
      {
        yieldEveryFrames: 0,
        onProgress: (pct) => {
          workerScope.postMessage({ type: 'progress', pct });
        },
      }
    );

    workerScope.postMessage(
      { type: 'done', result },
      [result.barLevels.buffer, result.energyCurve.buffer]
    );
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    workerScope.postMessage({
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
      isAbort,
    });
  }
};
