import { useState } from 'react';
import { Check, Copy, Download, PlusSquare, Share, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

export function PWAInstallButton() {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);
  const [copied, setCopied] = useState(false);

  if (isInstalled) {
    return null;
  }

  const isInIframe =
    typeof window !== 'undefined' && window.self !== window.top;

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure in restricted previews
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => {
          if (isInstallable) {
            install();
          } else {
            setShowGuide(true);
          }
        }}
        className="inline-flex h-10 items-center gap-1.5 rounded-full border border-hairline bg-elevated px-3.5 text-xs font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        aria-label="Install Spoken Folio app"
      >
        <Download className="h-3.5 w-3.5" strokeWidth={2} />
        <span>{isIOS ? 'Get App' : 'Install'}</span>
      </button>

      {showGuide && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center sm:items-center"
          role="dialog"
          aria-modal="true"
          aria-label="Install Spoken Folio on your device"
        >
          <div
            className="backdrop-enter absolute inset-0 bg-black/45 backdrop-blur-[2px]"
            onClick={() => setShowGuide(false)}
          />

          <div className="sheet-enter relative z-10 w-full max-w-sm rounded-t-3xl border border-hairline bg-elevated p-6 text-ink shadow-2xl sm:rounded-3xl pb-safe">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold text-ink">
                {isIOS ? 'Add Spoken Folio to your iPhone' : 'Install Spoken Folio'}
              </h2>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                aria-label="Close install instructions"
                className="flex h-9 w-9 items-center justify-center rounded-full text-ink-secondary hover:bg-subtle cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {isInIframe && (
              <p className="mt-3 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-ink">
                You are viewing Spoken Folio inside the preview frame. Publish or open Spoken Folio’s standalone link in <strong className="font-medium">Safari</strong> first—Safari cannot install an app directly from inside a preview frame.
              </p>
            )}

            {isIOS ? (
              <div className="mt-4 space-y-3 text-sm text-ink-secondary">
                <p className="flex items-start gap-2.5">
                  <Share className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                  <span>
                    1. In <strong className="font-medium text-ink">Safari</strong>, tap Safari’s own <strong className="font-medium text-ink">Share</strong> button at the bottom of your screen (this popup cannot open it automatically).
                  </span>
                </p>
                <p className="flex items-start gap-2.5">
                  <PlusSquare className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                  <span>
                    2. Scroll down and tap <strong className="font-medium text-ink">Add to Home Screen</strong>, then tap <strong className="font-medium text-ink">Add</strong>.
                  </span>
                </p>
              </div>
            ) : (
              <p className="mt-3 text-sm leading-relaxed text-ink-secondary">
                Open your browser menu and choose <strong className="font-medium text-ink">Install app</strong> or <strong className="font-medium text-ink">Add to Home screen</strong> to launch Spoken Folio full-screen like a standalone app.
              </p>
            )}

            <div className="mt-5 flex flex-col gap-2">
              {!isInIframe && (
                <button
                  type="button"
                  onClick={handleCopyUrl}
                  className="flex min-h-[42px] w-full items-center justify-center gap-1.5 rounded-full border border-hairline bg-canvas text-xs font-medium text-ink hover:bg-subtle transition-colors cursor-pointer"
                >
                  {copied ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-accent" />
                      <span>Link copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>Copy app link</span>
                    </>
                  )}
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="flex min-h-[44px] w-full items-center justify-center rounded-full bg-accent text-sm font-medium text-accent-ink hover:opacity-92 transition-opacity cursor-pointer"
              >
                Got it
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
