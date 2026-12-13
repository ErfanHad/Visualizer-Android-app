import { Muxer, StreamTarget } from 'mp4-muxer';
import type { AudioAnalysisResult } from './audioAnalyzer';
import {
  PreparedVisualizerScene,
  renderVisualizerFrame,
  VIDEO_H,
  VIDEO_W,
} from './visualizerRenderer';

export interface ExportProgress {
  phase: 'encoding' | 'finalizing';
  frame: number;
  totalFrames: number;
  percent: number;
  method: 'webcodecs' | 'mediarecorder';
}

export interface ExportResult {
  blob: Blob;
  mimeType: string;
  extension: 'mp4' | 'webm';
  method: 'webcodecs' | 'mediarecorder';
  durationSec: number;
  renderTimeMs: number;
  /** Optional cleanup callback for temporary disk-backed storage (e.g. OPFS file) */
  cleanup?: () => Promise<void> | void;
}

export interface Mp4StreamSink {
  readonly mode: 'opfs' | 'paged-memory';
  readonly error: Error | null;
  write: (data: Uint8Array, position: number) => void;
  flushBackpressure: () => Promise<void>;
  finalize: () => Promise<{ blob: Blob; cleanup: () => Promise<void> }>;
  abort: () => Promise<void>;
}

const H264_CODECS = ['avc1.42001f', 'avc1.4d001f', 'avc1.64001f'];
const STREAM_PAGE_SIZE = 512 * 1024; // 512 KiB pages avoid multi-MB contiguous reallocations
const OPFS_TEMP_PREFIX = 'avavision_export_';
const OPFS_STALE_MAX_AGE_MS = 12 * 60 * 60 * 1000;

function createAbortError(): DOMException {
  return new DOMException('Export cancelled', 'AbortError');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createPagedStreamSink(pageSize = STREAM_PAGE_SIZE): Mp4StreamSink {
  const pages: (Uint8Array | undefined)[] = [];
  let totalSize = 0;

  return {
    mode: 'paged-memory',
    error: null,
    write(data: Uint8Array, position: number) {
      if (data.byteLength === 0) return;
      let srcOffset = 0;
      while (srcOffset < data.byteLength) {
        const absPos = position + srcOffset;
        const pageIdx = Math.floor(absPos / pageSize);
        const offsetInPage = absPos - pageIdx * pageSize;
        const writableLen = Math.min(pageSize - offsetInPage, data.byteLength - srcOffset);
        let page = pages[pageIdx];
        if (!page) {
          page = new Uint8Array(pageSize);
          pages[pageIdx] = page;
        }
        page.set(data.subarray(srcOffset, srcOffset + writableLen), offsetInPage);
        srcOffset += writableLen;
      }
      totalSize = Math.max(totalSize, position + data.byteLength);
    },
    async flushBackpressure() {
      // No async I/O queue to drain in paged-memory mode
    },
    async finalize() {
      const parts: BlobPart[] = [];
      const pageCount = Math.ceil(totalSize / pageSize);
      for (let i = 0; i < pageCount; i++) {
        const len = i === pageCount - 1 ? totalSize - i * pageSize : pageSize;
        const page = pages[i];
        if (page) {
          parts.push((len === pageSize ? page : page.subarray(0, len)) as BlobPart);
        } else {
          parts.push(new Uint8Array(len));
        }
      }
      pages.length = 0;
      totalSize = 0;
      const blob = new Blob(parts, { type: 'video/mp4' });
      parts.length = 0;
      return {
        blob,
        cleanup: async () => {},
      };
    },
    async abort() {
      pages.length = 0;
      totalSize = 0;
    },
  };
}

async function sweepStaleOpfsTempFiles(root: FileSystemDirectoryHandle): Promise<void> {
  try {
    const dirWithEntries = root as FileSystemDirectoryHandle & {
      entries?: () => AsyncIterable<[string, FileSystemHandle]>;
    };
    if (typeof dirWithEntries.entries !== 'function') return;
    const now = Date.now();
    for await (const [name] of dirWithEntries.entries()) {
      if (!name.startsWith(OPFS_TEMP_PREFIX)) continue;
      const tsPart = name.slice(OPFS_TEMP_PREFIX.length).split('_')[0];
      const createdTs = Number(tsPart);
      if (Number.isFinite(createdTs) && now - createdTs > OPFS_STALE_MAX_AGE_MS) {
        await root.removeEntry(name).catch(() => {});
      }
    }
  } catch {
    // Non-fatal
  }
}

async function createOpfsStreamSink(): Promise<Mp4StreamSink | null> {
  if (
    typeof navigator === 'undefined' ||
    typeof navigator.storage?.getDirectory !== 'function' ||
    typeof FileSystemFileHandle === 'undefined' ||
    typeof FileSystemFileHandle.prototype.createWritable !== 'function'
  ) {
    return null;
  }

  let root: FileSystemDirectoryHandle;
  let tempFileName = '';
  let writable: FileSystemWritableFileStream | null = null;

  try {
    root = await navigator.storage.getDirectory();
    await sweepStaleOpfsTempFiles(root);
    tempFileName = `${OPFS_TEMP_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`;
    const fileHandle = await root.getFileHandle(tempFileName, { create: true });
    writable = await fileHandle.createWritable();

    let writeChain: Promise<void> = Promise.resolve();
    let pendingWrites = 0;
    let sinkError: Error | null = null;
    let closed = false;
    let finalized = false;

    const sink: Mp4StreamSink = {
      mode: 'opfs',
      get error() {
        return sinkError;
      },
      write(data: Uint8Array, position: number) {
        if (closed || sinkError || data.byteLength === 0 || !writable) return;
        pendingWrites++;
        const activeWritable = writable;
        writeChain = writeChain
          .then(() =>
            activeWritable.write({
              type: 'write',
              position,
              data: data as BufferSource,
            })
          )
          .catch((err) => {
            if (!sinkError) {
              sinkError = err instanceof Error ? err : new Error(String(err));
            }
          })
          .finally(() => {
            pendingWrites = Math.max(0, pendingWrites - 1);
          });
      },
      async flushBackpressure() {
        if (sinkError) throw sinkError;
        if (pendingWrites >= 6) {
          await writeChain;
          if (sinkError) throw sinkError;
        }
      },
      async finalize() {
        await writeChain;
        if (sinkError) throw sinkError;
        if (!closed && writable) {
          await writable.close();
          closed = true;
        }
        finalized = true;
        const file = await fileHandle.getFile();
        return {
          blob: file,
          cleanup: async () => {
            await root.removeEntry(tempFileName).catch(() => {});
          },
        };
      },
      async abort() {
        if (finalized) {
          await root.removeEntry(tempFileName).catch(() => {});
          return;
        }
        await writeChain.catch(() => {});
        if (!closed && writable) {
          closed = true;
          try {
            await writable.abort();
          } catch {
            try {
              await writable.close();
            } catch {
              // ignore
            }
          }
        }
        await root.removeEntry(tempFileName).catch(() => {});
      },
    };

    return sink;
  } catch (err) {
    if (writable) {
      try {
        await writable.abort();
      } catch {
        // ignore
      }
    }
    if (tempFileName) {
      try {
        const dir = await navigator.storage.getDirectory();
        await dir.removeEntry(tempFileName).catch(() => {});
      } catch {
        // ignore
      }
    }
    console.info('[Export] OPFS stream sink unavailable; using paged-memory stream target.', err);
    return null;
  }
}

async function createBestMp4StreamSink(): Promise<Mp4StreamSink> {
  const opfsSink = await createOpfsStreamSink();
  if (opfsSink) return opfsSink;
  return createPagedStreamSink(STREAM_PAGE_SIZE);
}

async function findSupportedVideoConfig(fps: number): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === 'undefined') return null;
  for (const codec of H264_CODECS) {
    for (const hw of ['prefer-hardware', 'no-preference'] as const) {
      const cfg: VideoEncoderConfig = {
        codec,
        width: VIDEO_W,
        height: VIDEO_H,
        bitrate: 5_000_000,
        framerate: fps,
        hardwareAcceleration: hw,
      };
      try {
        const support = await VideoEncoder.isConfigSupported(cfg);
        if (support.supported) return cfg;
      } catch {
        // try next codec
      }
    }
  }
  return null;
}

async function findSupportedAudioConfig(
  sampleRate: number,
  channels: number,
  bitrateBps: number
): Promise<{ config: AudioEncoderConfig; muxCodec: 'aac' | 'opus' } | null> {
  if (typeof AudioEncoder === 'undefined') return null;

  const candidates: { config: AudioEncoderConfig; muxCodec: 'aac' | 'opus' }[] = [
    {
      muxCodec: 'aac',
      config: {
        codec: 'mp4a.40.2',
        sampleRate,
        numberOfChannels: channels,
        bitrate: bitrateBps,
      },
    },
  ];

  // Only try standard AAC rates if the source rate itself is rejected by the AAC encoder
  for (const fallbackRate of [44100, 48000]) {
    if (fallbackRate !== sampleRate) {
      candidates.push({
        muxCodec: 'aac',
        config: {
          codec: 'mp4a.40.2',
          sampleRate: fallbackRate,
          numberOfChannels: channels,
          bitrate: bitrateBps,
        },
      });
    }
  }

  candidates.push({
    muxCodec: 'opus',
    config: {
      codec: 'opus',
      sampleRate: 48000,
      numberOfChannels: channels,
      bitrate: Math.min(256000, bitrateBps),
    },
  });

  for (const item of candidates) {
    try {
      const support = await AudioEncoder.isConfigSupported(item.config);
      if (support.supported) {
        if (item.config.sampleRate !== sampleRate) {
          console.info(
            `[Export] Encoder rejected ${sampleRate} Hz; encoding audio at ${item.config.sampleRate} Hz (${item.muxCodec}).`
          );
        }
        return item;
      }
    } catch {
      // try next
    }
  }
  return null;
}

function resampleBufferIfNeeded(buffer: AudioBuffer, targetRate: number): Promise<AudioBuffer> {
  if (buffer.sampleRate === targetRate) return Promise.resolve(buffer);
  const offline = new OfflineAudioContext(
    buffer.numberOfChannels,
    Math.ceil(buffer.duration * targetRate),
    targetRate
  );
  const src = offline.createBufferSource();
  src.buffer = buffer;
  src.connect(offline.destination);
  src.start(0);
  return offline.startRendering();
}

async function exportWithWebCodecs(params: {
  scene: PreparedVisualizerScene;
  analysis: AudioAnalysisResult;
  audioBuffer: AudioBuffer;
  audioBitrateKbps: number;
  videoConfig: VideoEncoderConfig;
  audioSetup: { config: AudioEncoderConfig; muxCodec: 'aac' | 'opus' };
  onProgress: (p: ExportProgress) => void;
  signal: AbortSignal;
}): Promise<ExportResult> {
  const { scene, analysis, audioBuffer, videoConfig, audioSetup, onProgress, signal } = params;
  const startTime = performance.now();
  const fps = analysis.fps;
  const totalFrames = Math.max(1, Math.floor(analysis.duration * fps));

  if (signal.aborted) throw createAbortError();

  let targetAudio: AudioBuffer | null = await resampleBufferIfNeeded(
    audioBuffer,
    audioSetup.config.sampleRate
  );
  if (signal.aborted) {
    targetAudio = null;
    throw createAbortError();
  }

  const nCh = targetAudio.numberOfChannels;
  const totalAudioSamples = targetAudio.length;
  const audioSampleRate = targetAudio.sampleRate;
  const audioDurationSec = targetAudio.duration;

  const expectedVideoChunks = totalFrames + 16;
  const expectedAudioChunks =
    audioSetup.muxCodec === 'aac'
      ? Math.ceil(totalAudioSamples / 900) + 64
      : Math.ceil(audioDurationSec * 60) + 64;

  const sink = await createBestMp4StreamSink();
  let encodeError: Error | null = null;
  let videoEncoder: VideoEncoder | null = null;
  let audioEncoder: AudioEncoder | null = null;
  let renderCanvas: HTMLCanvasElement | null = null;
  let planarBuffer: Float32Array<ArrayBuffer> | null = null;
  const channelArrays: Float32Array[] = [];
  let completedSuccessfully = false;

  try {
    const target = new StreamTarget({
      onData: (data, position) => sink.write(data, position),
      chunked: true,
      chunkSize: STREAM_PAGE_SIZE,
    });

    const muxer = new Muxer({
      target,
      video: {
        codec: 'avc',
        width: VIDEO_W,
        height: VIDEO_H,
      },
      audio: {
        codec: audioSetup.muxCodec,
        numberOfChannels: nCh,
        sampleRate: audioSampleRate,
      },
      fastStart: {
        expectedVideoChunks,
        expectedAudioChunks,
      },
    });

    videoEncoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (err) => {
        if (!encodeError) {
          encodeError = err instanceof Error ? err : new Error(String(err));
        }
      },
    });
    videoEncoder.configure(videoConfig);

    audioEncoder = new AudioEncoder({
      output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
      error: (err) => {
        if (!encodeError) {
          encodeError = err instanceof Error ? err : new Error(String(err));
        }
      },
    });
    audioEncoder.configure(audioSetup.config);

    // Encode audio in 4096-sample chunks using a single reusable planar buffer
    const chunkSize = 4096;
    for (let ch = 0; ch < nCh; ch++) {
      channelArrays.push(targetAudio.getChannelData(ch));
    }
    planarBuffer = new Float32Array(chunkSize * nCh);

    let audioChunkCounter = 0;
    for (let offset = 0; offset < totalAudioSamples; offset += chunkSize) {
      while (audioEncoder.encodeQueueSize >= 8) {
        if (signal.aborted) throw createAbortError();
        if (encodeError) throw encodeError;
        if (sink.error) throw sink.error;
        await sleep(2);
      }
      if (signal.aborted) throw createAbortError();
      if (encodeError) throw encodeError;
      if (sink.error) throw sink.error;

      const framesInChunk = Math.min(chunkSize, totalAudioSamples - offset);
      const planarView =
        framesInChunk === chunkSize
          ? planarBuffer
          : planarBuffer.subarray(0, framesInChunk * nCh);

      for (let ch = 0; ch < nCh; ch++) {
        planarView.set(channelArrays[ch].subarray(offset, offset + framesInChunk), ch * framesInChunk);
      }

      const audioData = new AudioData({
        format: 'f32-planar',
        sampleRate: audioSampleRate,
        numberOfFrames: framesInChunk,
        numberOfChannels: nCh,
        timestamp: Math.round((offset / audioSampleRate) * 1_000_000),
        data: planarView,
      });
      try {
        audioEncoder.encode(audioData);
      } finally {
        audioData.close();
      }

      audioChunkCounter++;
      if ((audioChunkCounter & 31) === 0) {
        await sink.flushBackpressure();
        await sleep(0);
      }
    }

    // Flush and close audio encoder early, and release resampled/planar audio memory before video encoding
    await audioEncoder.flush();
    if (audioEncoder.state !== 'closed') {
      audioEncoder.close();
    }
    audioEncoder = null;
    planarBuffer = null;
    channelArrays.length = 0;
    targetAudio = null;

    if (signal.aborted) throw createAbortError();
    if (encodeError) throw encodeError;
    if (sink.error) throw sink.error;

    // Render and encode video frames with strict queue backpressure
    renderCanvas = document.createElement('canvas');
    renderCanvas.width = VIDEO_W;
    renderCanvas.height = VIDEO_H;
    const ctx = renderCanvas.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('Failed to create 2D rendering context for video export');
    }

    const frameDurationUs = Math.round(1_000_000 / fps);

    for (let k = 0; k < totalFrames; k++) {
      while (videoEncoder.encodeQueueSize >= 4) {
        if (signal.aborted) throw createAbortError();
        if (encodeError) throw encodeError;
        if (sink.error) throw sink.error;
        await sleep(4);
      }
      if (signal.aborted) throw createAbortError();
      if (encodeError) throw encodeError;
      if (sink.error) throw sink.error;

      renderVisualizerFrame(ctx, scene, analysis, k / fps);

      const frame = new VideoFrame(renderCanvas, {
        timestamp: k * frameDurationUs,
        duration: frameDurationUs,
      });
      try {
        videoEncoder.encode(frame, { keyFrame: k % (fps * 2) === 0 });
      } finally {
        frame.close();
      }

      if (k % 5 === 0) {
        await sink.flushBackpressure();
      }

      if (k % 10 === 0 || k === totalFrames - 1) {
        onProgress({
          phase: 'encoding',
          frame: k + 1,
          totalFrames,
          percent: Math.round(((k + 1) / totalFrames) * 96),
          method: 'webcodecs',
        });
        await sleep(0);
      } else if (k % 5 === 0) {
        await sleep(0);
      }
    }

    onProgress({
      phase: 'finalizing',
      frame: totalFrames,
      totalFrames,
      percent: 98,
      method: 'webcodecs',
    });

    await videoEncoder.flush();
    if (videoEncoder.state !== 'closed') {
      videoEncoder.close();
    }
    videoEncoder = null;

    if (signal.aborted) throw createAbortError();
    if (encodeError) throw encodeError;
    if (sink.error) throw sink.error;

    muxer.finalize();
    const { blob, cleanup } = await sink.finalize();

    if (signal.aborted) {
      await cleanup();
      throw createAbortError();
    }

    completedSuccessfully = true;
    return {
      blob,
      mimeType: 'video/mp4',
      extension: 'mp4',
      method: 'webcodecs',
      durationSec: analysis.duration,
      renderTimeMs: performance.now() - startTime,
      cleanup,
    };
  } finally {
    if (videoEncoder && videoEncoder.state !== 'closed') {
      try {
        videoEncoder.close();
      } catch {
        // ignore
      }
    }
    if (audioEncoder && audioEncoder.state !== 'closed') {
      try {
        audioEncoder.close();
      } catch {
        // ignore
      }
    }
    if (renderCanvas) {
      renderCanvas.width = 0;
      renderCanvas.height = 0;
      renderCanvas = null;
    }
    planarBuffer = null;
    channelArrays.length = 0;
    targetAudio = null;

    if (!completedSuccessfully) {
      await sink.abort().catch(() => {});
    }
  }
}

async function exportWithMediaRecorder(params: {
  scene: PreparedVisualizerScene;
  analysis: AudioAnalysisResult;
  audioBuffer: AudioBuffer;
  audioBitrateKbps: number;
  onProgress: (p: ExportProgress) => void;
  signal: AbortSignal;
}): Promise<ExportResult> {
  const { scene, analysis, audioBuffer, audioBitrateKbps, onProgress, signal } = params;
  const startTime = performance.now();
  const fps = analysis.fps;
  const totalFrames = Math.max(1, Math.floor(analysis.duration * fps));

  const renderCanvas = document.createElement('canvas');
  renderCanvas.width = VIDEO_W;
  renderCanvas.height = VIDEO_H;
  const ctx = renderCanvas.getContext('2d', { alpha: false })!;

  let audioCtx: AudioContext;
  try {
    audioCtx = new AudioContext({ sampleRate: audioBuffer.sampleRate });
  } catch {
    audioCtx = new AudioContext();
  }
  if (audioCtx.sampleRate !== audioBuffer.sampleRate) {
    console.info(
      `[Export] MediaRecorder AudioContext running at ${audioCtx.sampleRate} Hz (AudioBuffer was ${audioBuffer.sampleRate} Hz).`
    );
  }
  const dest = audioCtx.createMediaStreamDestination();
  const source = audioCtx.createBufferSource();
  source.buffer = audioBuffer;
  source.connect(dest);

  const canvasStream = renderCanvas.captureStream(fps);
  const combinedStream = new MediaStream([
    ...canvasStream.getVideoTracks(),
    ...dest.stream.getAudioTracks(),
  ]);

  const mimeCandidates = [
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  const chosenMime =
    mimeCandidates.find((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) ??
    'video/webm';
  const extension: 'mp4' | 'webm' = chosenMime.includes('mp4') ? 'mp4' : 'webm';

  const recorder = new MediaRecorder(combinedStream, {
    mimeType: chosenMime,
    videoBitsPerSecond: 5_000_000,
    audioBitsPerSecond: audioBitrateKbps * 1000,
  });

  const chunks: BlobPart[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  return new Promise<ExportResult>((resolve, reject) => {
    let rafId = 0;
    let stopped = false;

    const cleanup = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      try {
        source.stop();
      } catch {
        // ignore
      }
      try {
        source.disconnect();
      } catch {
        // ignore
      }
      source.buffer = null;
      for (const track of combinedStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      for (const track of canvasStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      renderCanvas.width = 0;
      renderCanvas.height = 0;
      audioCtx.close().catch(() => {});
    };

    const handleAbort = () => {
      stopped = true;
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // ignore
        }
      }
      cleanup();
      chunks.length = 0;
      reject(createAbortError());
    };

    if (signal.aborted) {
      handleAbort();
      return;
    }

    signal.addEventListener('abort', handleAbort, { once: true });

    recorder.onstop = () => {
      signal.removeEventListener('abort', handleAbort);
      cleanup();
      if (stopped) {
        chunks.length = 0;
        return;
      }
      const blob = new Blob(chunks, { type: chosenMime.split(';')[0] });
      chunks.length = 0;
      resolve({
        blob,
        mimeType: blob.type,
        extension,
        method: 'mediarecorder',
        durationSec: analysis.duration,
        renderTimeMs: performance.now() - startTime,
      });
    };

    recorder.onerror = () => {
      signal.removeEventListener('abort', handleAbort);
      stopped = true;
      cleanup();
      chunks.length = 0;
      reject(new Error('MediaRecorder failed during recording'));
    };

    renderVisualizerFrame(ctx, scene, analysis, 0);
    recorder.start(250);
    const t0 = audioCtx.currentTime;
    source.start(0);

    const tick = () => {
      if (stopped) return;
      const elapsed = audioCtx.currentTime - t0;
      if (elapsed >= analysis.duration) {
        renderVisualizerFrame(ctx, scene, analysis, analysis.duration);
        onProgress({
          phase: 'finalizing',
          frame: totalFrames,
          totalFrames,
          percent: 98,
          method: 'mediarecorder',
        });
        if (recorder.state !== 'inactive') recorder.stop();
        return;
      }

      renderVisualizerFrame(ctx, scene, analysis, elapsed);
      const curFrame = Math.min(totalFrames, Math.floor(elapsed * fps));
      onProgress({
        phase: 'encoding',
        frame: curFrame,
        totalFrames,
        percent: Math.round((elapsed / analysis.duration) * 96),
        method: 'mediarecorder',
      });
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  });
}

export async function exportVisualizerVideo(params: {
  scene: PreparedVisualizerScene;
  analysis: AudioAnalysisResult;
  audioBuffer: AudioBuffer;
  audioBitrateKbps: number;
  onProgress: (p: ExportProgress) => void;
  signal: AbortSignal;
}): Promise<ExportResult> {
  const { analysis, audioBuffer, audioBitrateKbps } = params;
  const videoConfig = await findSupportedVideoConfig(analysis.fps);
  const audioSetup = await findSupportedAudioConfig(
    audioBuffer.sampleRate,
    audioBuffer.numberOfChannels,
    audioBitrateKbps * 1000
  );

  if (videoConfig && audioSetup) {
    return exportWithWebCodecs({
      ...params,
      videoConfig,
      audioSetup,
    });
  }

  return exportWithMediaRecorder(params);
}
