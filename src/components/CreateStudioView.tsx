import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Download,
  FileAudio,
  Film,
  FolderOpen,
  Pause,
  Play,
  RotateCcw,
  Share2,
  Square,
  Upload,
} from 'lucide-react';
import { analyzeAudioBuffer, type AudioAnalysisResult } from '../engine/audioAnalyzer';
import { extractMp3Metadata, type TrackMetadata } from '../engine/id3Parser';
import { exportVisualizerVideo, type ExportProgress, type ExportResult } from '../engine/videoExporter';
import { saveGeneratedVideo } from '../engine/videoStorage';
import {
  clearVisualizerSceneCache,
  FONT_PRESETS,
  fmtTime,
  isRtlText,
  preloadAllVisualizerFonts,
  prepareVisualizerScene,
  renderVisualizerFrame,
  VIDEO_H,
  VIDEO_W,
  type FontPresetId,
  type PreparedVisualizerScene,
} from '../engine/visualizerRenderer';

interface CreateStudioViewProps {
  onVideoSaved: () => void;
}

type StudioStage = 'idle' | 'analyzing' | 'ready' | 'exporting' | 'done';

function createAudioContextWithPreferredSampleRate(preferredSampleRate: number | null): {
  ctx: AudioContext;
  requestedSampleRate: number | null;
  rateMatched: boolean;
} {
  if (preferredSampleRate && preferredSampleRate > 0) {
    try {
      const ctx = new AudioContext({ sampleRate: preferredSampleRate });
      const rateMatched = ctx.sampleRate === preferredSampleRate;
      if (!rateMatched) {
        console.info(
          `[Audio] Requested sampleRate ${preferredSampleRate} Hz, browser selected ${ctx.sampleRate} Hz.`
        );
      }
      return { ctx, requestedSampleRate: preferredSampleRate, rateMatched };
    } catch (err) {
      console.warn(
        `[Audio] Requested sampleRate ${preferredSampleRate} Hz unsupported by AudioContext; using device default.`,
        err
      );
    }
  }
  const ctx = new AudioContext();
  return { ctx, requestedSampleRate: preferredSampleRate, rateMatched: false };
}

export const CreateStudioView: React.FC<CreateStudioViewProps> = ({ onVideoSaved }) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const audioBufferRef = useRef<AudioBuffer | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceNodeRef = useRef<AudioBufferSourceNode | null>(null);
  const rafRef = useRef<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const analysisAbortRef = useRef<AbortController | null>(null);
  const exportVideoUrlRef = useRef<string | null>(null);
  const exportResultRef = useRef<ExportResult | null>(null);
  const coverUrlRef = useRef<string | null>(null);

  const [stage, setStage] = useState<StudioStage>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const [metadata, setMetadata] = useState<TrackMetadata | null>(null);
  const [titleInput, setTitleInput] = useState('');
  const [artistInput, setArtistInput] = useState('');
  const [fontPreset, setFontPreset] = useState<FontPresetId>('bebas');

  const [analysisPct, setAnalysisPct] = useState(0);
  const [analysis, setAnalysis] = useState<AudioAnalysisResult | null>(null);
  const [scene, setScene] = useState<PreparedVisualizerScene | null>(null);

  // Live preview playback state & refs for fresh access inside RAF loop
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(false);
  const [previewTime, setPreviewTime] = useState(0);
  const playStartCtxTimeRef = useRef(0);
  const playOffsetRef = useRef(0);
  const sceneRef = useRef<PreparedVisualizerScene | null>(null);
  const analysisRef = useRef<AudioAnalysisResult | null>(null);
  const previewTimeRef = useRef(0);
  const isPreviewPlayingRef = useRef(false);

  sceneRef.current = scene;
  analysisRef.current = analysis;
  previewTimeRef.current = previewTime;
  isPreviewPlayingRef.current = isPreviewPlaying;

  // Export state
  const [exportProgress, setExportProgress] = useState<ExportProgress | null>(null);
  const [exportResult, setExportResult] = useState<ExportResult | null>(null);
  const [exportVideoUrl, setExportVideoUrl] = useState<string | null>(null);

  exportVideoUrlRef.current = exportVideoUrl;
  exportResultRef.current = exportResult;
  coverUrlRef.current = metadata?.coverUrl ?? null;

  const stopPreviewPlayback = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    if (sourceNodeRef.current) {
      try {
        sourceNodeRef.current.stop();
        sourceNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      sourceNodeRef.current = null;
    }
    setIsPreviewPlaying(false);
  }, []);

  // Preload all preset fonts on mount so switching fonts is instant
  useEffect(() => {
    preloadAllVisualizerFonts();
  }, []);

  // Cleanup URLs, buffers, workers, and OPFS temp files on unmount
  useEffect(() => {
    return () => {
      stopPreviewPlayback();
      if (analysisAbortRef.current) {
        analysisAbortRef.current.abort();
        analysisAbortRef.current = null;
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
      audioBufferRef.current = null;
      if (exportVideoUrlRef.current) {
        URL.revokeObjectURL(exportVideoUrlRef.current);
      }
      if (coverUrlRef.current) {
        URL.revokeObjectURL(coverUrlRef.current);
      }
      void exportResultRef.current?.cleanup?.();
      clearVisualizerSceneCache();
    };
  }, [stopPreviewPlayback]);

  // Rebuild static scene whenever title, artist, or font changes
  useEffect(() => {
    if (!metadata || !analysis) return;
    let cancelled = false;
    prepareVisualizerScene({
      title: titleInput || metadata.title,
      artist: artistInput || metadata.artist,
      coverUrl: metadata.coverUrl,
      duration: analysis.duration,
      fontPreset,
    }).then((prepared) => {
      if (cancelled) return;
      sceneRef.current = prepared;
      setScene(prepared);
      // Immediately repaint canvas if paused and canvas is mounted
      if (!isPreviewPlayingRef.current && previewCanvasRef.current) {
        const ctx = previewCanvasRef.current.getContext('2d');
        if (ctx) {
          renderVisualizerFrame(ctx, prepared, analysis, previewTimeRef.current);
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [metadata, analysis, titleInput, artistInput, fontPreset]);

  // Draw current frame whenever scene, stage, or previewTime changes while paused
  useEffect(() => {
    if (!scene || !analysis || !previewCanvasRef.current || isPreviewPlaying || stage === 'done') return;
    const ctx = previewCanvasRef.current.getContext('2d');
    if (ctx) {
      renderVisualizerFrame(ctx, scene, analysis, previewTime);
    }
  }, [scene, analysis, previewTime, isPreviewPlaying, stage]);

  const handleFileSelected = async (file: File) => {
    stopPreviewPlayback();
    if (analysisAbortRef.current) {
      analysisAbortRef.current.abort();
    }
    const analysisController = new AbortController();
    analysisAbortRef.current = analysisController;
    const { signal } = analysisController;

    if (exportVideoUrl) {
      URL.revokeObjectURL(exportVideoUrl);
      setExportVideoUrl(null);
    }
    if (exportResult?.cleanup) {
      void exportResult.cleanup();
    }
    if (metadata?.coverUrl) {
      URL.revokeObjectURL(metadata.coverUrl);
    }
    audioBufferRef.current = null;
    clearVisualizerSceneCache();

    setErrorMsg(null);
    setExportResult(null);
    setExportProgress(null);
    setScene(null);
    setAnalysis(null);
    setPreviewTime(0);
    playOffsetRef.current = 0;

    setSourceFile(file);
    setStage('analyzing');
    setAnalysisPct(5);

    try {
      let buffer: ArrayBuffer | null = await file.arrayBuffer();
      if (signal.aborted) throw new DOMException('Analysis cancelled', 'AbortError');

      const meta = await extractMp3Metadata(file, buffer);
      if (signal.aborted) {
        URL.revokeObjectURL(meta.coverUrl);
        throw new DOMException('Analysis cancelled', 'AbortError');
      }
      setMetadata(meta);
      setTitleInput(meta.title);
      setArtistInput(meta.artist);
      setAnalysisPct(15);

      const { ctx: decodeCtx } = createAudioContextWithPreferredSampleRate(
        meta.sampleRateDetected ? meta.sampleRate : null
      );
      let decoded: AudioBuffer;
      try {
        // extractMp3Metadata has finished reading bytes, so pass buffer directly without duplicating in memory
        decoded = await decodeCtx.decodeAudioData(buffer);
      } finally {
        buffer = null;
        decodeCtx.close().catch(() => {});
      }

      if (signal.aborted) throw new DOMException('Analysis cancelled', 'AbortError');

      if (decoded.duration <= 0.05) {
        throw new Error('مدت زمان فایل صوتی بسیار کوتاه یا غیرقابل خواندن است.');
      }

      if (meta.sampleRateDetected && decoded.sampleRate !== meta.sampleRate) {
        console.info(
          `[Audio] Actual decoded AudioBuffer sampleRate is ${decoded.sampleRate} Hz (MP3 header was ${meta.sampleRate} Hz).`
        );
      } else {
        console.info(
          `[Audio] Using sampleRate ${decoded.sampleRate} Hz, ${decoded.numberOfChannels} ch (${meta.bitrateMode} ${meta.bitrateKbps} kbps -> AAC ${meta.recommendedAudioKbps} kbps).`
        );
      }

      audioBufferRef.current = decoded;
      const result = await analyzeAudioBuffer(
        decoded,
        (pct) => {
          if (!signal.aborted) {
            setAnalysisPct(15 + Math.round(pct * 0.85));
          }
        },
        signal
      );

      if (signal.aborted) throw new DOMException('Analysis cancelled', 'AbortError');

      setAnalysis(result);
      setPreviewTime(Math.min(1.5, result.duration * 0.15));
      playOffsetRef.current = Math.min(1.5, result.duration * 0.15);
      setStage('ready');
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (analysisAbortRef.current === analysisController) {
          setStage('idle');
        }
        return;
      }
      const message =
        err instanceof Error
          ? err.message
          : 'فایل صوتی قابل پردازش نبود. لطفاً یک فایل MP3 معتبر انتخاب کنید.';
      setErrorMsg(message);
      setStage('idle');
    } finally {
      if (analysisAbortRef.current === analysisController) {
        analysisAbortRef.current = null;
      }
    }
  };

  const togglePreviewPlay = async () => {
    if (!audioBufferRef.current || !analysis || !scene) return;

    if (isPreviewPlaying) {
      const ctx = audioCtxRef.current;
      if (ctx) {
        const elapsed = ctx.currentTime - playStartCtxTimeRef.current;
        const pos = Math.min(analysis.duration, playOffsetRef.current + elapsed);
        playOffsetRef.current = pos;
        setPreviewTime(pos);
      }
      stopPreviewPlayback();
      return;
    }

    let ctx = audioCtxRef.current;
    if (ctx && ctx.state !== 'closed' && ctx.sampleRate !== audioBufferRef.current.sampleRate) {
      ctx.close().catch(() => {});
      ctx = null;
      audioCtxRef.current = null;
    }
    if (!ctx || ctx.state === 'closed') {
      ctx = createAudioContextWithPreferredSampleRate(audioBufferRef.current.sampleRate).ctx;
      audioCtxRef.current = ctx;
    }
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }

    const startOffset = previewTime >= analysis.duration - 0.1 ? 0 : previewTime;
    playOffsetRef.current = startOffset;

    const src = ctx.createBufferSource();
    src.buffer = audioBufferRef.current;
    src.connect(ctx.destination);
    playStartCtxTimeRef.current = ctx.currentTime;
    src.start(0, startOffset);
    sourceNodeRef.current = src;
    setIsPreviewPlaying(true);

    const loop = () => {
      const currentScene = sceneRef.current;
      const currentAnalysis = analysisRef.current;
      if (!audioCtxRef.current || !sourceNodeRef.current || !currentScene || !currentAnalysis) return;
      const elapsed = audioCtxRef.current.currentTime - playStartCtxTimeRef.current;
      const cur = startOffset + elapsed;
      if (cur >= currentAnalysis.duration) {
        playOffsetRef.current = 0;
        setPreviewTime(0);
        stopPreviewPlayback();
        return;
      }
      setPreviewTime(cur);
      const canvasCtx = previewCanvasRef.current?.getContext('2d');
      if (canvasCtx) {
        renderVisualizerFrame(canvasCtx, currentScene, currentAnalysis, cur);
      }
      rafRef.current = requestAnimationFrame(loop);
    };
    rafRef.current = requestAnimationFrame(loop);
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Number(e.target.value);
    const wasPlaying = isPreviewPlaying;
    if (wasPlaying) stopPreviewPlayback();
    playOffsetRef.current = val;
    setPreviewTime(val);
  };

  const handleGenerateVideo = async () => {
    if (!scene || !analysis || !audioBufferRef.current || !metadata || !sourceFile) return;
    stopPreviewPlayback();
    setErrorMsg(null);
    setStage('exporting');
    setExportProgress({
      phase: 'encoding',
      frame: 0,
      totalFrames: Math.floor(analysis.duration * analysis.fps),
      percent: 0,
      method: 'webcodecs',
    });

    const controller = new AbortController();
    abortControllerRef.current = controller;

    let pendingResult: ExportResult | null = null;
    let pendingUrl: string | null = null;

    try {
      const result = await exportVisualizerVideo({
        scene,
        analysis,
        audioBuffer: audioBufferRef.current,
        audioBitrateKbps: metadata.recommendedAudioKbps,
        onProgress: (p) => setExportProgress(p),
        signal: controller.signal,
      });
      pendingResult = result;

      const baseName = sourceFile.name.replace(/\.[^/.]+$/, '').trim() || 'visualizer';
      const outFileName = `${baseName}_visualizer.${result.extension}`;
      const url = URL.createObjectURL(result.blob);
      pendingUrl = url;

      await saveGeneratedVideo({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        title: titleInput || metadata.title,
        artist: artistInput || metadata.artist,
        fileName: outFileName,
        mimeType: result.mimeType,
        durationSec: result.durationSec,
        sizeBytes: result.blob.size,
        createdAt: Date.now(),
        videoBlob: result.blob,
        coverBlob: metadata.coverBlob,
      });

      if (exportVideoUrl) {
        URL.revokeObjectURL(exportVideoUrl);
      }
      if (exportResult?.cleanup) {
        void exportResult.cleanup();
      }

      setExportResult(result);
      setExportVideoUrl(url);
      pendingResult = null;
      pendingUrl = null;
      setStage('done');
      onVideoSaved();
    } catch (err) {
      if (pendingUrl) {
        URL.revokeObjectURL(pendingUrl);
      }
      if (pendingResult?.cleanup) {
        void pendingResult.cleanup();
      }
      if (err instanceof DOMException && err.name === 'AbortError') {
        setStage('ready');
      } else {
        setErrorMsg(
          err instanceof Error
            ? `خطا در ساخت ویدیو: ${err.message}`
            : 'تولید ویدیو با خطا مواجه شد.'
        );
        setStage('ready');
      }
    } finally {
      abortControllerRef.current = null;
    }
  };

  const handleCancelExport = () => {
    abortControllerRef.current?.abort();
  };

  const handleDownloadVideo = () => {
    if (!exportVideoUrl || !exportResult || !sourceFile) return;
    const baseName = sourceFile.name.replace(/\.[^/.]+$/, '').trim() || 'visualizer';
    const a = document.createElement('a');
    a.href = exportVideoUrl;
    a.download = `${baseName}_visualizer.${exportResult.extension}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleShareVideo = async () => {
    if (!exportResult || !sourceFile) return;
    const baseName = sourceFile.name.replace(/\.[^/.]+$/, '').trim() || 'visualizer';
    const fileName = `${baseName}_visualizer.${exportResult.extension}`;
    const videoFile = new File([exportResult.blob], fileName, { type: exportResult.mimeType });
    if (navigator.canShare && navigator.canShare({ files: [videoFile] })) {
      try {
        await navigator.share({
          title: titleInput || metadata?.title || 'Visualizer Video',
          files: [videoFile],
        });
      } catch {
        // user cancelled share
      }
    } else {
      handleDownloadVideo();
    }
  };

  const handleReset = () => {
    stopPreviewPlayback();
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
    if (exportVideoUrl) URL.revokeObjectURL(exportVideoUrl);
    if (exportResult?.cleanup) void exportResult.cleanup();
    if (metadata?.coverUrl) URL.revokeObjectURL(metadata.coverUrl);
    audioBufferRef.current = null;
    clearVisualizerSceneCache();
    setExportVideoUrl(null);
    setExportResult(null);
    setMetadata(null);
    setAnalysis(null);
    setScene(null);
    setSourceFile(null);
    setErrorMsg(null);
    setStage('idle');
  };

  const usesAutoPersianFont = isRtlText(titleInput) || isRtlText(artistInput);

  return (
    <div className="space-y-6">
      <input
        ref={fileInputRef}
        type="file"
        accept=".mp3,audio/mpeg,audio/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleFileSelected(f);
          e.target.value = '';
        }}
      />

      {errorMsg && (
        <div
          role="alert"
          className="flex items-center justify-between gap-4 rounded-2xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200"
        >
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            className="min-h-[36px] shrink-0 rounded-lg px-3 text-xs font-medium text-red-200 hover:bg-red-500/20"
          >
            بستن
          </button>
        </div>
      )}

      {stage === 'idle' && (
        <section className="mx-auto max-w-2xl pt-2 sm:pt-8">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              const f = e.dataTransfer.files?.[0];
              if (f) handleFileSelected(f);
            }}
            className={`rounded-3xl border-2 border-dashed p-8 sm:p-12 text-center transition-colors ${
              isDragging
                ? 'border-amber-400 bg-amber-500/10'
                : 'border-zinc-800 bg-[#14161D] hover:border-zinc-700'
            }`}
          >
            <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-zinc-900 border border-zinc-800 text-amber-400">
              <FileAudio className="h-8 w-8" />
            </div>

            <h1 className="mt-6 text-2xl sm:text-3xl font-bold tracking-tight text-white [text-wrap:balance]">
              تبدیل خودکار MP3 به ویدیو ویژوالایزر
            </h1>
            <p className="mx-auto mt-3 max-w-md text-sm sm:text-base leading-7 text-zinc-400">
              فایل موزیک را از حافظه گوشی انتخاب کنید. تمام تحلیل ریتم، کاور، متن فارسی و ساخت ویدیو 720p مستقیماً روی خود گوشی انجام می‌شود.
            </p>

            <div className="mt-8 flex flex-col sm:flex-row items-center justify-center gap-3">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex min-h-[48px] w-full sm:w-auto items-center justify-center gap-2.5 rounded-xl bg-amber-500 px-7 py-3 text-sm font-semibold text-zinc-950 transition-colors hover:bg-amber-400 active:scale-[0.98] whitespace-nowrap shrink-0"
              >
                <Upload className="h-5 w-5" />
                <span>انتخاب فایل MP3 از گوشی</span>
              </button>
            </div>

            <div className="mt-8 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-zinc-500">
              <span>خروجی HD 1280×720</span>
              <span aria-hidden="true">·</span>
              <span>پشتیبانی خودکار از کاور و تگ فارسی</span>
              <span aria-hidden="true">·</span>
              <span>پردازش ۱۰۰٪ آفلاین روی دستگاه</span>
            </div>
          </div>
        </section>
      )}

      {stage === 'analyzing' && (
        <section className="mx-auto max-w-xl pt-6">
          <div className="rounded-3xl border border-zinc-800 bg-[#14161D] p-6 sm:p-8">
            <div className="flex items-center gap-4">
              {metadata?.coverUrl ? (
                <img
                  src={metadata.coverUrl}
                  alt={metadata.title}
                  className="h-16 w-16 rounded-2xl object-cover shrink-0 border border-zinc-800"
                />
              ) : (
                <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-zinc-900 border border-zinc-800 shrink-0">
                  <FileAudio className="h-7 w-7 text-amber-400" />
                </div>
              )}
              <div className="min-w-0 flex-1">
                <p className="truncate text-base font-semibold text-white">
                  {metadata?.title || sourceFile?.name}
                </p>
                <p className="mt-0.5 truncate text-sm text-zinc-400">
                  {metadata?.artist || 'در حال خواندن اطلاعات آهنگ...'}
                </p>
              </div>
            </div>

            <div className="mt-6">
              <div className="flex items-center justify-between text-xs text-zinc-400">
                <span>در حال تحلیل فرکانس و ریتم موزیک روی گوشی</span>
                <span className="font-mono-tabular text-amber-400">{analysisPct}%</span>
              </div>
              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-zinc-800">
                <div
                  className="h-full rounded-full bg-amber-500 transition-[width] duration-200"
                  style={{ width: `${analysisPct}%` }}
                />
              </div>
            </div>
          </div>
        </section>
      )}

      {(stage === 'ready' || stage === 'exporting' || stage === 'done') && metadata && analysis && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
          {/* Visual Preview / Rendered Video Stage */}
          <div className="lg:col-span-7 flex flex-col rounded-3xl border border-zinc-800 bg-[#14161D] overflow-hidden">
            <div className="relative aspect-video w-full bg-black">
              {stage === 'done' && exportVideoUrl ? (
                <video
                  src={exportVideoUrl}
                  controls
                  playsInline
                  autoPlay
                  className="h-full w-full object-contain bg-black"
                />
              ) : (
                <canvas
                  ref={previewCanvasRef}
                  width={VIDEO_W}
                  height={VIDEO_H}
                  className="h-full w-full object-contain"
                />
              )}

              {stage === 'exporting' && exportProgress && (
                <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/75 backdrop-blur-sm p-6 text-center">
                  <Film className="h-9 w-9 text-amber-400" />
                  <p className="mt-3 text-base font-semibold text-white">
                    {exportProgress.phase === 'finalizing'
                      ? 'در حال نهایی‌سازی فایل ویدیو...'
                      : 'در حال ساخت ویدیوی 720p روی گوشی'}
                  </p>
                  <p className="mt-1 text-xs text-zinc-300 font-mono-tabular">
                    فریم {exportProgress.frame.toLocaleString('fa-IR')} از{' '}
                    {exportProgress.totalFrames.toLocaleString('fa-IR')} · {exportProgress.percent}%
                  </p>
                  <div className="mt-4 h-2 w-full max-w-xs overflow-hidden rounded-full bg-zinc-800">
                    <div
                      className="h-full rounded-full bg-amber-500 transition-[width] duration-150"
                      style={{ width: `${exportProgress.percent}%` }}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={handleCancelExport}
                    className="mt-5 inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                  >
                    <Square className="h-3.5 w-3.5" />
                    <span>توقف تولید</span>
                  </button>
                </div>
              )}
            </div>

            {/* Live Scrubber when not in 'done' mode */}
            {stage !== 'done' ? (
              <div className="flex items-center gap-3 border-t border-zinc-800/80 px-4 py-3">
                <button
                  type="button"
                  onClick={togglePreviewPlay}
                  disabled={stage === 'exporting' || !scene}
                  aria-label={isPreviewPlaying ? 'توقف پیش‌نمایش' : 'پخش پیش‌نمایش'}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-zinc-900 border border-zinc-700 text-white hover:bg-zinc-800 disabled:opacity-50"
                >
                  {isPreviewPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                </button>
                <span className="font-mono-tabular text-xs text-zinc-400 shrink-0">
                  {fmtTime(previewTime)}
                </span>
                <input
                  type="range"
                  dir="ltr"
                  min={0}
                  max={analysis.duration}
                  step={0.05}
                  value={previewTime}
                  disabled={stage === 'exporting'}
                  onChange={handleSeek}
                  aria-label="تایم‌لاین پیش‌نمایش"
                  className="h-2 flex-1 cursor-pointer accent-amber-500"
                />
                <span className="font-mono-tabular text-xs text-zinc-400 shrink-0">
                  {fmtTime(analysis.duration)}
                </span>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/80 px-4 py-3.5">
                <div className="text-xs text-zinc-300">
                  <span>ویدیو آماده و در گالری اپ ذخیره شد</span>
                  {exportResult && (
                    <>
                      <span className="mx-2 text-zinc-600" aria-hidden="true">·</span>
                      <span className="font-mono-tabular text-zinc-400">
                        {(exportResult.blob.size / (1024 * 1024)).toFixed(1)} MB
                      </span>
                      <span className="mx-2 text-zinc-600" aria-hidden="true">·</span>
                      <span className="font-mono-tabular text-zinc-400">
                        {exportResult.extension.toUpperCase()}
                      </span>
                    </>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleDownloadVideo}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-amber-400 whitespace-nowrap shrink-0"
                  >
                    <Download className="h-4 w-4" />
                    <span>ذخیره در گوشی</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleShareVideo}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800 whitespace-nowrap shrink-0"
                  >
                    <Share2 className="h-4 w-4" />
                    <span>اشتراک‌گذاری</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Controls Panel */}
          <div className="lg:col-span-5 flex flex-col justify-between rounded-3xl border border-zinc-800 bg-[#14161D] p-5 sm:p-6">
            <div className="space-y-5">
              {/* Track Info Header */}
              <div className="flex items-center gap-4">
                <img
                  src={metadata.coverUrl}
                  alt={titleInput || metadata.title}
                  className="h-16 w-16 rounded-2xl object-cover shrink-0 border border-zinc-800"
                />
                <div className="min-w-0 flex-1">
                  <h2 className="truncate text-lg font-bold text-white">
                    {titleInput || metadata.title}
                  </h2>
                  <p className="truncate text-sm text-zinc-400">
                    {artistInput || metadata.artist}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-zinc-500 font-mono-tabular">
                    <span>{fmtTime(analysis.duration)}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {metadata.bitrateKbps} kbps
                      {metadata.bitrateMode !== 'UNKNOWN' ? ` ${metadata.bitrateMode}` : ''}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>{Number((analysis.sampleRate / 1000).toFixed(1))} kHz</span>
                  </div>
                </div>
              </div>

              {/* Optional Title / Artist quick edit */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-3 pt-2 border-t border-zinc-800/80">
                <div>
                  <label htmlFor="track-title" className="block text-xs font-medium text-zinc-400 mb-1.5">
                    عنوان آهنگ روی ویدیو
                  </label>
                  <input
                    id="track-title"
                    type="text"
                    value={titleInput}
                    disabled={stage === 'exporting'}
                    onChange={(e) => {
                      if (stage === 'done') setStage('ready');
                      setTitleInput(e.target.value);
                    }}
                    className="w-full min-h-[44px] rounded-xl border border-zinc-800 bg-[#0B0C10] px-3.5 text-sm text-white focus:border-amber-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="track-artist" className="block text-xs font-medium text-zinc-400 mb-1.5">
                    نام خواننده
                  </label>
                  <input
                    id="track-artist"
                    type="text"
                    value={artistInput}
                    disabled={stage === 'exporting'}
                    onChange={(e) => {
                      if (stage === 'done') setStage('ready');
                      setArtistInput(e.target.value);
                    }}
                    className="w-full min-h-[44px] rounded-xl border border-zinc-800 bg-[#0B0C10] px-3.5 text-sm text-white focus:border-amber-500 focus:outline-none"
                  />
                </div>
              </div>

              {/* Font Selection */}
              <div className="pt-2 border-t border-zinc-800/80">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-medium text-zinc-400">فونت تیتر ویدیو</span>
                  {usesAutoPersianFont && (
                    <span className="text-xs text-amber-400">فونت فارسی وزیرمتن خودکار فعال است</span>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {FONT_PRESETS.map((preset) => {
                    const active = fontPreset === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        disabled={stage === 'exporting'}
                        onClick={() => {
                          if (stage === 'done') setStage('ready');
                          setFontPreset(preset.id);
                        }}
                        className={`min-h-[44px] rounded-xl border px-2 text-xs font-medium transition-colors whitespace-nowrap truncate ${
                          active
                            ? 'border-amber-500 bg-amber-500/15 text-amber-300'
                            : 'border-zinc-800 bg-[#0B0C10] text-zinc-300 hover:border-zinc-700 hover:text-white'
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Bottom Actions */}
            <div className="mt-6 space-y-2.5 pt-4 border-t border-zinc-800/80">
              {stage !== 'done' ? (
                <button
                  type="button"
                  onClick={handleGenerateVideo}
                  disabled={stage === 'exporting' || !scene}
                  className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-amber-500 px-5 py-3 text-sm font-semibold text-zinc-950 transition-colors hover:bg-amber-400 active:scale-[0.98] disabled:opacity-50 whitespace-nowrap"
                >
                  <Film className="h-5 w-5" />
                  <span>{stage === 'exporting' ? 'در حال ساخت ویدیو...' : 'ساخت و تحویل ویدیو (720p)'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setStage('ready')}
                  className="inline-flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-5 py-3 text-sm font-medium text-white hover:bg-zinc-800 whitespace-nowrap"
                >
                  <RotateCcw className="h-4 w-4" />
                  <span>ویرایش و رندر مجدد همین آهنگ</span>
                </button>
              )}

              <button
                type="button"
                disabled={stage === 'exporting'}
                onClick={() => {
                  if (stage === 'done') handleReset();
                  fileInputRef.current?.click();
                }}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-zinc-800 bg-transparent px-4 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-900 hover:text-white disabled:opacity-50 whitespace-nowrap"
              >
                <FolderOpen className="h-4 w-4" />
                <span>انتخاب آهنگ دیگر</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
