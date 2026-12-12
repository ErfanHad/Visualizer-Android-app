import React, { useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import {
  ANDROID_KOTLIN_STARTER,
  MOBILE_PYTHON_SCRIPT,
  PYTHON_MOBILE_AUDIT,
} from '../engine/mobileCodeArtifacts';

export const MobileCodeView: React.FC = () => {
  const [codeTab, setCodeTab] = useState<'python' | 'kotlin'>('python');
  const [copied, setCopied] = useState(false);

  const activeCode = codeTab === 'python' ? MOBILE_PYTHON_SCRIPT : ANDROID_KOTLIN_STARTER;
  const activeFileName = codeTab === 'python' ? 'visualizer_mobile.py' : 'OnDeviceVisualizerEngine.kt';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(activeCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDownload = () => {
    const blob = new Blob([activeCode], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = activeFileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      {/* Python Code Audit Summary */}
      <section className="rounded-3xl border border-zinc-800 bg-[#14161D] p-5 sm:p-6">
        <h2 className="text-base sm:text-lg font-bold text-white">
          اصلاحات انجام‌شده روی کد پایتون برای اجرا در موبایل
        </h2>
        <p className="mt-1.5 text-sm text-zinc-400">
          موتور همین اپلیکیشن دقیقاً از منطق فایل پایتون شما پورت شده تا بدون نیاز به نصب هیچ ابزار اضافه‌ای روی گوشی اجرا شود. در ادامه اصلاحات کد پایتون برای اجرا در Termux / Pydroid و سورس اندروید نیز در دسترس است.
        </p>

        <div className="mt-5 grid grid-cols-1 md:grid-cols-2 gap-4">
          {PYTHON_MOBILE_AUDIT.map((item, idx) => (
            <div
              key={item.title}
              className="rounded-2xl border border-zinc-800/90 bg-[#0B0C10] p-4"
            >
              <h3 className="text-sm font-semibold text-amber-400">
                {idx + 1}. {item.title}
              </h3>
              <p className="mt-1.5 text-xs leading-6 text-zinc-300">{item.detail}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Code Export Switcher */}
      <section className="rounded-3xl border border-zinc-800 bg-[#14161D] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800 px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-1 rounded-xl bg-[#0B0C10] p-1 border border-zinc-800">
            <button
              type="button"
              onClick={() => setCodeTab('python')}
              className={`min-h-[40px] rounded-lg px-3.5 text-xs font-medium transition-colors whitespace-nowrap ${
                codeTab === 'python'
                  ? 'bg-amber-500 text-zinc-950 font-semibold'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              پایتون موبایل (Termux)
            </button>
            <button
              type="button"
              onClick={() => setCodeTab('kotlin')}
              className={`min-h-[40px] rounded-lg px-3.5 text-xs font-medium transition-colors whitespace-nowrap ${
                codeTab === 'kotlin'
                  ? 'bg-amber-500 text-zinc-950 font-semibold'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              کاتلین اندروید (MediaCodec)
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap"
            >
              {copied ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
              <span>{copied ? 'کپی شد' : 'کپی کد'}</span>
            </button>
            <button
              type="button"
              onClick={handleDownload}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-zinc-100 px-3.5 text-xs font-semibold text-zinc-950 hover:bg-white whitespace-nowrap"
            >
              <Download className="h-4 w-4" />
              <span>دانلود {activeFileName}</span>
            </button>
          </div>
        </div>

        <pre
          dir="ltr"
          className="max-h-[420px] overflow-auto bg-[#0B0C10] p-4 sm:p-5 text-xs leading-6 text-zinc-300 font-mono-tabular"
        >
          <code>{activeCode}</code>
        </pre>
      </section>
    </div>
  );
};
