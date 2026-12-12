import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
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
}

const H264_CODECS = ['avc1.42001f', 'avc1.4d001f', 'avc1.64001f'];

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
    {
      muxCodec: 'opus',
      config: {
        codec: 'opus',
        sampleRate: 48000,
        numberOfChannels: channels,
        bitrate: Math.min(256000, bitrateBps),
      },
    },
  ];
  for (const item of candidates) {
    try {
      const support = await AudioEncoder.isConfigSupported(item.config);
      if (support.supported) return item;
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

  const targetAudio = await resampleBufferIfNeeded(
    audioBuffer,
    audioSetup.config.sampleRate
  );

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: 'avc',
      width: VIDEO_W,
      height: VIDEO_H,
    },
    audio: {
      codec: audioSetup.muxCodec,
      numberOfChannels: targetAudio.numberOfChannels,
      sampleRate: targetAudio.sampleRate,
    },
    fastStart: 'in-memory',
  });

  let encodeError: Error | null = null;

  const videoEncoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      encodeError = err instanceof Error ? err : new Error(String(err));
    },
  });
  videoEncoder.configure(videoConfig);

  const audioEncoder = new AudioEncoder({
    output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
    error: (err) => {
      encodeError = err instanceof Error ? err : new Error(String(err));
    },
  });
  audioEncoder.configure(audioSetup.config);

  // Encode audio in 4096-sample chunks
  const nCh = targetAudio.numberOfChannels;
  const totalAudioSamples = targetAudio.length;
  const chunkSize = 4096;
  const channelArrays: Float32Array[] = [];
  for (let ch = 0; ch < nCh; ch++) {
    channelArrays.push(targetAudio.getChannelData(ch));
  }

  for (let offset = 0; offset < totalAudioSamples; offset += chunkSize) {
    if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');
    if (encodeError) throw encodeError;

    const framesInChunk = Math.min(chunkSize, totalAudioSamples - offset);
    const planar = new Float32Array(framesInChunk * nCh);
    for (let ch = 0; ch < nCh; ch++) {
      planar.set(channelArrays[ch].subarray(offset, offset + framesInChunk), ch * framesInChunk);
    }
    const audioData = new AudioData({
      format: 'f32-planar',
      sampleRate: targetAudio.sampleRate,
      numberOfFrames: framesInChunk,
      numberOfChannels: nCh,
      timestamp: Math.round((offset / targetAudio.sampleRate) * 1_000_000),
      data: planar,
    });
    audioEncoder.encode(audioData);
    audioData.close();

    while (audioEncoder.encodeQueueSize > 16) {
      await new Promise((r) => setTimeout(r, 2));
    }
  }

  // Render and encode video frames
  const renderCanvas = document.createElement('canvas');
  renderCanvas.width = VIDEO_W;
  renderCanvas.height = VIDEO_H;
  const ctx = renderCanvas.getContext('2d', { alpha: false })!;

  const frameDurationUs = Math.round(1_000_000 / fps);

  for (let k = 0; k < totalFrames; k++) {
    if (signal.aborted) {
      videoEncoder.close();
      audioEncoder.close();
      throw new DOMException('Export cancelled', 'AbortError');
    }
    if (encodeError) throw encodeError;

    renderVisualizerFrame(ctx, scene, analysis, k / fps);

    const frame = new VideoFrame(renderCanvas, {
      timestamp: k * frameDurationUs,
      duration: frameDurationUs,
    });
    videoEncoder.encode(frame, { keyFrame: k % (fps * 2) === 0 });
    frame.close();

    while (videoEncoder.encodeQueueSize > 6) {
      await new Promise((r) => setTimeout(r, 4));
    }

    if (k % 10 === 0 || k === totalFrames - 1) {
      onProgress({
        phase: 'encoding',
        frame: k + 1,
        totalFrames,
        percent: Math.round(((k + 1) / totalFrames) * 96),
        method: 'webcodecs',
      });
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  onProgress({
    phase: 'finalizing',
    frame: totalFrames,
    totalFrames,
    percent: 98,
    method: 'webcodecs',
  });

  await Promise.all([videoEncoder.flush(), audioEncoder.flush()]);
  videoEncoder.close();
  audioEncoder.close();
  muxer.finalize();

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  return {
    blob,
    mimeType: 'video/mp4',
    extension: 'mp4',
    method: 'webcodecs',
    durationSec: analysis.duration,
    renderTimeMs: performance.now() - startTime,
  };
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

  const audioCtx = new AudioContext();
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
      if (rafId) cancelAnimationFrame(rafId);
      try {
        source.stop();
      } catch {
        // ignore
      }
      audioCtx.close().catch(() => {});
    };

    signal.addEventListener(
      'abort',
      () => {
        stopped = true;
        if (recorder.state !== 'inactive') recorder.stop();
        cleanup();
        reject(new DOMException('Export cancelled', 'AbortError'));
      },
      { once: true }
    );

    recorder.onstop = () => {
      cleanup();
      if (stopped) return;
      const blob = new Blob(chunks, { type: chosenMime.split(';')[0] });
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
      cleanup();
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
