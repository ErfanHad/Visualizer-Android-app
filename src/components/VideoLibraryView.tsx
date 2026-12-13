import React, { useEffect, useRef, useState } from 'react';
import { Download, Film, Play, Share2, Trash2 } from 'lucide-react';
import {
  deleteGeneratedVideo,
  listGeneratedVideos,
  type SavedVideoRecord,
} from '../engine/videoStorage';
import { fmtTime } from '../engine/visualizerRenderer';

interface VideoLibraryViewProps {
  refreshTrigger: number;
  onGoToCreate: () => void;
}

export const VideoLibraryView: React.FC<VideoLibraryViewProps> = ({
  refreshTrigger,
  onGoToCreate,
}) => {
  const [videos, setVideos] = useState<SavedVideoRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeVideoId, setActiveVideoId] = useState<string | null>(null);
  const [objectUrls, setObjectUrls] = useState<Record<string, { video: string; cover?: string }>>({});
  const objectUrlsRef = useRef<Record<string, { video: string; cover?: string }>>({});
  objectUrlsRef.current = objectUrls;

  useEffect(() => {
    return () => {
      Object.values(objectUrlsRef.current).forEach((u) => {
        URL.revokeObjectURL(u.video);
        if (u.cover) URL.revokeObjectURL(u.cover);
      });
    };
  }, []);

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    listGeneratedVideos()
      .then((items) => {
        const urls: Record<string, { video: string; cover?: string }> = {};
        for (const item of items) {
          urls[item.id] = {
            video: URL.createObjectURL(item.videoBlob),
            cover: item.coverBlob ? URL.createObjectURL(item.coverBlob) : undefined,
          };
        }
        if (!mounted) {
          Object.values(urls).forEach((u) => {
            URL.revokeObjectURL(u.video);
            if (u.cover) URL.revokeObjectURL(u.cover);
          });
          return;
        }
        setObjectUrls((prev) => {
          Object.values(prev).forEach((u) => {
            URL.revokeObjectURL(u.video);
            if (u.cover) URL.revokeObjectURL(u.cover);
          });
          return urls;
        });
        setVideos(items);
        if (items.length > 0 && !activeVideoId) {
          setActiveVideoId(items[0].id);
        }
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });

    return () => {
      mounted = false;
    };
  }, [refreshTrigger]);

  const handleDownload = (item: SavedVideoRecord) => {
    const url = objectUrls[item.id]?.video;
    if (!url) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = item.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleShare = async (item: SavedVideoRecord) => {
    const file = new File([item.videoBlob], item.fileName, { type: item.mimeType });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ title: item.title, files: [file] });
      } catch {
        // cancelled
      }
    } else {
      handleDownload(item);
    }
  };

  const handleDelete = async (id: string) => {
    await deleteGeneratedVideo(id);
    setObjectUrls((prev) => {
      const entry = prev[id];
      if (entry) {
        URL.revokeObjectURL(entry.video);
        if (entry.cover) URL.revokeObjectURL(entry.cover);
      }
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setVideos((prev) => {
      const next = prev.filter((v) => v.id !== id);
      if (activeVideoId === id) {
        setActiveVideoId(next[0]?.id ?? null);
      }
      return next;
    });
  };

  if (loading) {
    return (
      <div className="rounded-3xl border border-zinc-800 bg-[#14161D] p-12 text-center text-sm text-zinc-400">
        در حال بارگذاری ویدیوهای ذخیره شده...
      </div>
    );
  }

  if (videos.length === 0) {
    return (
      <div className="mx-auto max-w-lg rounded-3xl border border-zinc-800 bg-[#14161D] p-10 text-center">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-zinc-900 border border-zinc-800 text-zinc-400">
          <Film className="h-7 w-7" />
        </div>
        <h2 className="mt-4 text-lg font-semibold text-white">هنوز ویدیویی ساخته نشده است</h2>
        <p className="mt-2 text-sm text-zinc-400">
          وقتی اولین آهنگ MP3 را تبدیل کنید، ویدیوی خروجی برای پخش و دانلود مجدد اینجا ذخیره می‌شود.
        </p>
        <button
          type="button"
          onClick={onGoToCreate}
          className="mt-6 inline-flex min-h-[44px] items-center justify-center rounded-xl bg-amber-500 px-6 py-2.5 text-sm font-semibold text-zinc-950 hover:bg-amber-400"
        >
          ساخت اولین ویدیو
        </button>
      </div>
    );
  }

  const activeVideo = videos.find((v) => v.id === activeVideoId) ?? videos[0];
  const activeUrl = objectUrls[activeVideo.id]?.video;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Player */}
      <div className="lg:col-span-7 rounded-3xl border border-zinc-800 bg-[#14161D] overflow-hidden">
        <div className="aspect-video w-full bg-black">
          {activeUrl && (
            <video
              key={activeVideo.id}
              src={activeUrl}
              controls
              playsInline
              className="h-full w-full object-contain"
            />
          )}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-t border-zinc-800/80">
          <div className="min-w-0">
            <h3 className="truncate text-base font-semibold text-white">{activeVideo.title}</h3>
            <p className="truncate text-xs text-zinc-400 mt-0.5">
              {activeVideo.artist}
              <span className="mx-1.5" aria-hidden="true">·</span>
              <span className="font-mono-tabular">{fmtTime(activeVideo.durationSec)}</span>
              <span className="mx-1.5" aria-hidden="true">·</span>
              <span className="font-mono-tabular">
                {(activeVideo.sizeBytes / (1024 * 1024)).toFixed(1)} MB
              </span>
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => handleDownload(activeVideo)}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-zinc-950 hover:bg-amber-400 whitespace-nowrap shrink-0"
            >
              <Download className="h-4 w-4" />
              <span>دانلود</span>
            </button>
            <button
              type="button"
              onClick={() => handleShare(activeVideo)}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-medium text-zinc-100 hover:bg-zinc-800 whitespace-nowrap shrink-0"
            >
              <Share2 className="h-4 w-4" />
              <span>اشتراک</span>
            </button>
          </div>
        </div>
      </div>

      {/* Saved List */}
      <div className="lg:col-span-5 rounded-3xl border border-zinc-800 bg-[#14161D] divide-y divide-zinc-800/80 overflow-hidden">
        <div className="px-5 py-4">
          <h2 className="text-sm font-semibold text-white">ویدیوهای ذخیره شده روی دستگاه</h2>
        </div>
        {videos.map((item) => {
          const isSelected = item.id === activeVideo.id;
          const coverSrc = objectUrls[item.id]?.cover;
          return (
            <div
              key={item.id}
              className={`flex items-center gap-3 px-4 py-3 transition-colors ${
                isSelected ? 'bg-amber-500/10' : 'hover:bg-zinc-900/60'
              }`}
            >
              <button
                type="button"
                onClick={() => setActiveVideoId(item.id)}
                className="flex min-w-0 flex-1 items-center gap-3 text-right min-h-[44px]"
              >
                <div className="relative h-12 w-12 shrink-0 overflow-hidden rounded-xl bg-zinc-900 border border-zinc-800 flex items-center justify-center">
                  {coverSrc ? (
                    <img src={coverSrc} alt={item.title} className="h-full w-full object-cover" />
                  ) : (
                    <Play className="h-5 w-5 text-zinc-400" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <p className={`truncate text-sm font-semibold ${isSelected ? 'text-amber-300' : 'text-white'}`}>
                    {item.title}
                  </p>
                  <p className="truncate text-xs text-zinc-400 mt-0.5">
                    {item.artist} ·{' '}
                    <span className="font-mono-tabular">{fmtTime(item.durationSec)}</span>
                  </p>
                </div>
              </button>

              <button
                type="button"
                onClick={() => handleDelete(item.id)}
                aria-label={`حذف ${item.title}`}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-zinc-500 hover:bg-red-500/10 hover:text-red-400"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
};
