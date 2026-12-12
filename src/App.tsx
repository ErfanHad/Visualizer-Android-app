/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { Code2, Film, Sparkles, WifiOff } from 'lucide-react';
import { CreateStudioView } from './components/CreateStudioView';
import { MobileCodeView } from './components/MobileCodeView';
import { PWAInstallButton } from './components/PWAInstallButton';
import { VideoLibraryView } from './components/VideoLibraryView';
import { useOnlineStatus } from './hooks/usePWAInstall';

type AppTab = 'create' | 'library' | 'code';

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('create');
  const [libraryRefresh, setLibraryRefresh] = useState(0);
  const isOnline = useOnlineStatus();

  const handleVideoSaved = () => {
    setLibraryRefresh((c) => c + 1);
  };

  return (
    <div className="min-h-screen bg-[#0B0C10] text-zinc-100 flex flex-col">
      {/* Top Bar: Compact 56px on mobile, 3-zone contract on desktop */}
      <header className="sticky top-0 z-30 border-b border-zinc-800/80 bg-[#0B0C10]/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 md:h-16 max-w-6xl items-center justify-between gap-8 px-4 sm:px-6">
          {/* Zone 1: Single text element wordmark */}
          <button
            type="button"
            onClick={() => setActiveTab('create')}
            className="text-base sm:text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 rounded-lg"
          >
            آوا‌ویژن
          </button>

          {/* Zone 2: Desktop clean single-line text nav links */}
          <nav className="hidden md:flex items-center gap-8 text-sm font-medium">
            <button
              type="button"
              onClick={() => setActiveTab('create')}
              className={`min-h-[40px] border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'create'
                  ? 'border-amber-500 text-white'
                  : 'border-transparent text-zinc-400 hover:text-zinc-100'
              }`}
            >
              ساخت ویدیو
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('library')}
              className={`min-h-[40px] border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'library'
                  ? 'border-amber-500 text-white'
                  : 'border-transparent text-zinc-400 hover:text-zinc-100'
              }`}
            >
              گالری ویدیوها
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('code')}
              className={`min-h-[40px] border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                activeTab === 'code'
                  ? 'border-amber-500 text-white'
                  : 'border-transparent text-zinc-400 hover:text-zinc-100'
              }`}
            >
              کد موبایل و اندروید
            </button>
          </nav>

          {/* Zone 3: Single primary action (PWA Install when available) */}
          <div className="flex items-center shrink-0">
            <PWAInstallButton />
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 sm:px-6 py-5 sm:py-8 pb-24 md:pb-10">
        {!isOnline && (
          <div className="mb-5 flex items-center gap-2.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
            <WifiOff className="h-4 w-4 shrink-0 text-amber-400" />
            <span>حالت آفلاین فعال است — پردازش صوت و ساخت ویدیو بدون نیاز به اینترنت روی گوشی انجام می‌شود.</span>
          </div>
        )}

        <div className={activeTab === 'create' ? 'block' : 'hidden'}>
          <CreateStudioView onVideoSaved={handleVideoSaved} />
        </div>

        {activeTab === 'library' && (
          <VideoLibraryView
            refreshTrigger={libraryRefresh}
            onGoToCreate={() => setActiveTab('create')}
          />
        )}

        {activeTab === 'code' && <MobileCodeView />}
      </main>

      {/* Mobile Bottom Tab Bar (Thumb Zone) */}
      <nav
        aria-label="منوی اصلی موبایل"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 border-t border-zinc-800/90 bg-[#0B0C10]/95 backdrop-blur-md pb-safe"
      >
        <div className="grid grid-cols-3 h-16 items-center">
          <button
            type="button"
            onClick={() => setActiveTab('create')}
            className={`flex flex-col items-center justify-center min-h-[48px] transition-colors ${
              activeTab === 'create' ? 'text-amber-400' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Sparkles className="h-5 w-5" />
            <span className="mt-1 text-[11px] font-medium whitespace-nowrap">ساخت ویدیو</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('library')}
            className={`flex flex-col items-center justify-center min-h-[48px] transition-colors ${
              activeTab === 'library' ? 'text-amber-400' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Film className="h-5 w-5" />
            <span className="mt-1 text-[11px] font-medium whitespace-nowrap">گالری ویدیوها</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('code')}
            className={`flex flex-col items-center justify-center min-h-[48px] transition-colors ${
              activeTab === 'code' ? 'text-amber-400' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Code2 className="h-5 w-5" />
            <span className="mt-1 text-[11px] font-medium whitespace-nowrap">کد موبایل</span>
          </button>
        </div>
      </nav>
    </div>
  );
}
