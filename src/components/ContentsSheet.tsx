import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Download,
  HardDrive,
  Loader2,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { BookPage, VoiceOption } from '../types/book';
import {
  deleteOfflineBook,
  deleteOfflinePage,
  formatBytes,
  getBookOfflineSummary,
  makeOfflineClipKey,
  saveOfflineClip,
  summarizeOfflinePageStatus,
  type BookOfflineSummary,
} from '../lib/offlineAudioStore';
import {
  abortableSleep,
  base64ToUint8Array,
  fetchNeuralClipWithRetry,
} from '../lib/ttsBuffer';

interface ContentsSheetProps {
  isOpen: boolean;
  bookId: string;
  bookTitle: string;
  pages: BookPage[];
  currentPageNumber: number;
  selectedVoice: VoiceOption;
  onSelectPage: (pageNumber: number) => void;
  onOfflineDataChanged: () => void;
  onClose: () => void;
}

function uint8ToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function ContentsSheet({
  isOpen,
  bookId,
  bookTitle,
  pages,
  currentPageNumber,
  selectedVoice,
  onSelectPage,
  onOfflineDataChanged,
  onClose,
}: ContentsSheetProps) {
  const [summary, setSummary] = useState<BookOfflineSummary>({
    totalBytesAllVoices: 0,
    totalClipsAllVoices: 0,
    savedKeysForVoice: new Set(),
    pageBytesForVoice: new Map(),
    pageBytesAllVoices: new Map(),
  });
  const [downloadingPage, setDownloadingPage] = useState<number | null>(null);
  const [downloadingAll, setDownloadingAll] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [offlineError, setOfflineError] = useState<string | null>(null);
  const [confirmClearBook, setConfirmClearBook] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const cancelledRef = useRef(false);

  const refreshSummary = useCallback(async () => {
    const next = await getBookOfflineSummary(bookId, selectedVoice.voiceKey);
    setSummary(next);
  }, [bookId, selectedVoice.voiceKey]);

  useEffect(() => {
    if (!isOpen) return;
    setOfflineError(null);
    setConfirmClearBook(false);
    refreshSummary();
  }, [isOpen, refreshSummary]);

  const stopDownload = useCallback(() => {
    cancelledRef.current = true;
    abortRef.current?.abort();
    abortRef.current = null;
    setDownloadingPage(null);
    setDownloadingAll(false);
    setProgress(null);
  }, []);

  useEffect(() => {
    if (!isOpen) {
      stopDownload();
    }
  }, [isOpen, stopDownload]);

  if (!isOpen) return null;

  const downloadSinglePage = async (
    page: BookPage,
    controller: AbortController,
    existingKeys: Set<string>,
    onStep?: () => void
  ): Promise<number> => {
    let failedCount = 0;

    for (let sIdx = 0; sIdx < page.sentences.length; sIdx++) {
      if (cancelledRef.current) return failedCount;
      const sentence = page.sentences[sIdx];
      const key = makeOfflineClipKey(bookId, page.pageNumber, selectedVoice.voiceKey, sIdx);
      if (existingKeys.has(key)) {
        onStep?.();
        continue;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new Error("You're offline. Connect to Wi-Fi or cellular to finish downloading.");
      }

      try {
        const payload = await fetchNeuralClipWithRetry({
          voiceKey: selectedVoice.voiceKey,
          text: sentence.text,
          signal: controller.signal,
          maxAttempts: 3,
        });

        const bytes = base64ToUint8Array(payload.audioBase64);
        await saveOfflineClip({
          bookId,
          pageNumber: page.pageNumber,
          sentenceIndex: sIdx,
          voiceKey: selectedVoice.voiceKey,
          text: sentence.text,
          audioBytes: uint8ToArrayBuffer(bytes),
          mimeType: payload.mimeType,
          wordBoundaries: payload.wordBoundaries,
        });

        existingKeys.add(key);
        onStep?.();
        // Gentle spacing keeps long chapter downloads flowing steadily
        if (sIdx < page.sentences.length - 1) {
          await abortableSleep(150, controller.signal);
        }
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          throw err;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          throw err;
        }
        // Skip only this clip after retries so the rest of the chapter still buffers cleanly
        failedCount += 1;
        onStep?.();
        await abortableSleep(600, controller.signal);
      }
    }

    return failedCount;
  };

  const handleDownloadPage = async (page: BookPage) => {
    if (page.sentences.length === 0) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setOfflineError("You're offline. Connect to Wi-Fi or cellular to download this chapter.");
      return;
    }

    stopDownload();
    cancelledRef.current = false;
    const controller = new AbortController();
    abortRef.current = controller;

    setOfflineError(null);
    setConfirmClearBook(false);
    setDownloadingPage(page.pageNumber);
    const existingKeys = new Set(summary.savedKeysForVoice);
    let done = 0;
    const total = page.sentences.length;
    setProgress({ done: 0, total });

    try {
      const failedCount = await downloadSinglePage(page, controller, existingKeys, () => {
        done += 1;
        setProgress({ done, total });
      });
      if (failedCount > 0 && !cancelledRef.current) {
        setOfflineError(
          `${failedCount} ${failedCount === 1 ? 'sentence' : 'sentences'} couldn't download yet. Tap Download again to retry only the missing ones.`
        );
      }
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setOfflineError(
          err instanceof Error ? err.message : 'Download interrupted. Tap download to resume.'
        );
      }
    } finally {
      abortRef.current = null;
      setDownloadingPage(null);
      setProgress(null);
      await refreshSummary();
      onOfflineDataChanged();
    }
  };

  const handleDownloadAll = async () => {
    const readablePages = pages.filter((p) => p.sentences.length > 0);
    if (readablePages.length === 0) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setOfflineError("You're offline. Connect to Wi-Fi or cellular to download chapters.");
      return;
    }

    stopDownload();
    cancelledRef.current = false;
    const controller = new AbortController();
    abortRef.current = controller;

    setOfflineError(null);
    setConfirmClearBook(false);
    setDownloadingAll(true);

    const existingKeys = new Set(summary.savedKeysForVoice);
    const total = readablePages.reduce((sum, p) => sum + p.sentences.length, 0);
    let done = 0;
    let totalFailed = 0;
    setProgress({ done: 0, total });

    try {
      for (const page of readablePages) {
        if (cancelledRef.current) break;
        setDownloadingPage(page.pageNumber);
        const failed = await downloadSinglePage(page, controller, existingKeys, () => {
          done += 1;
          setProgress({ done, total });
        });
        totalFailed += failed;
      }
      if (totalFailed > 0 && !cancelledRef.current) {
        setOfflineError(
          `${totalFailed} ${totalFailed === 1 ? 'sentence' : 'sentences'} couldn't download yet. Tap Download all again to fill only the missing ones.`
        );
      }
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setOfflineError(
          err instanceof Error ? err.message : 'Download interrupted. Saved chapters remain available.'
        );
      }
    } finally {
      abortRef.current = null;
      setDownloadingPage(null);
      setDownloadingAll(false);
      setProgress(null);
      await refreshSummary();
      onOfflineDataChanged();
    }
  };

  const handleDeletePage = async (pageNumber: number) => {
    if (downloadingPage === pageNumber) {
      stopDownload();
    }
    setOfflineError(null);
    await deleteOfflinePage(bookId, pageNumber);
    await refreshSummary();
    onOfflineDataChanged();
  };

  const handleClearBookAudio = async () => {
    stopDownload();
    setOfflineError(null);
    setConfirmClearBook(false);
    await deleteOfflineBook(bookId);
    await refreshSummary();
    onOfflineDataChanged();
  };

  const isBusy = downloadingPage !== null || downloadingAll;
  const allComplete =
    pages.some((p) => p.sentences.length > 0) &&
    pages
      .filter((p) => p.sentences.length > 0)
      .every(
        (p) =>
          summarizeOfflinePageStatus(bookId, p, selectedVoice.voiceKey, summary.savedKeysForVoice)
            .complete
      );

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="Book chapters, pages, and offline downloads"
    >
      <div
        className="backdrop-enter absolute inset-0 bg-black/45 backdrop-blur-[2px]"
        onClick={() => {
          stopDownload();
          onClose();
        }}
      />

      <div className="sheet-enter relative z-10 flex max-h-[84dvh] w-full max-w-md flex-col rounded-t-3xl border border-hairline bg-elevated text-ink shadow-2xl sm:rounded-3xl">
        <div
          aria-hidden="true"
          className="mx-auto mt-2.5 h-1.5 w-10 rounded-full bg-hairline sm:hidden"
        />

        <div className="flex items-center justify-between gap-3 border-b border-hairline px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-ink">Chapters &amp; Pages</h2>
            <p className="text-xs text-ink-muted truncate">
              {bookTitle} · Voice: {selectedVoice.name}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              stopDownload();
              onClose();
            }}
            aria-label="Close chapters"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-subtle hover:text-ink transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Offline storage & bulk actions bar */}
        <div className="border-b border-hairline bg-canvas/55 px-4 py-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs text-ink-secondary">
              <HardDrive className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="tabular-nums">
                {summary.totalBytesAllVoices > 0
                  ? `${formatBytes(summary.totalBytesAllVoices)} saved offline`
                  : 'No offline audio saved'}
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              {isBusy ? (
                <button
                  type="button"
                  onClick={stopDownload}
                  className="inline-flex min-h-[32px] items-center gap-1 rounded-full border border-hairline bg-elevated px-3 text-xs font-medium text-ink hover:bg-subtle transition-colors cursor-pointer"
                >
                  <Square className="h-3 w-3 fill-current" />
                  <span>Stop</span>
                </button>
              ) : (
                !allComplete && (
                  <button
                    type="button"
                    onClick={handleDownloadAll}
                    className="inline-flex min-h-[32px] items-center gap-1.5 rounded-full bg-accent px-3 text-xs font-medium text-accent-ink hover:opacity-92 transition-opacity whitespace-nowrap cursor-pointer"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>Download all</span>
                  </button>
                )
              )}

              {summary.totalBytesAllVoices > 0 && !isBusy && !confirmClearBook && (
                <button
                  type="button"
                  onClick={() => setConfirmClearBook(true)}
                  className="inline-flex min-h-[32px] items-center gap-1 rounded-full border border-hairline bg-elevated px-2.5 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink transition-colors whitespace-nowrap cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Clear</span>
                </button>
              )}

              {confirmClearBook && (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={handleClearBookAudio}
                    className="min-h-[32px] rounded-full bg-red-600 px-3 text-xs font-medium text-white cursor-pointer"
                  >
                    Delete all
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearBook(false)}
                    className="min-h-[32px] rounded-full border border-hairline bg-elevated px-2.5 text-xs font-medium text-ink-secondary cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          </div>

          {isBusy && progress && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-ink-muted tabular-nums">
                <span>
                  {downloadingAll
                    ? `Downloading chapter ${downloadingPage}…`
                    : `Saving page ${downloadingPage} offline…`}
                </span>
                <span>
                  {progress.done}/{progress.total}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-200"
                  style={{
                    width: `${Math.max(
                      4,
                      Math.round((progress.done / Math.max(1, progress.total)) * 100)
                    )}%`,
                  }}
                />
              </div>
            </div>
          )}

          {offlineError && (
            <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs leading-snug text-ink">
              {offlineError}
            </p>
          )}
        </div>

        {/* Chapters / Pages List */}
        <div className="folio-scroll overflow-y-auto px-3 py-2 pb-safe">
          {pages.map((page) => {
            const isCurrent = page.pageNumber === currentPageNumber;
            const snippet =
              page.title ||
              page.sentences[0]?.text ||
              'No selectable text on this page';
            const status = summarizeOfflinePageStatus(
              bookId,
              page,
              selectedVoice.voiceKey,
              summary.savedKeysForVoice
            );
            const pageBytesAll = summary.pageBytesAllVoices.get(page.pageNumber) ?? 0;
            const isDownloadingThis = downloadingPage === page.pageNumber;

            return (
              <div
                key={page.pageNumber}
                className={`flex min-h-[58px] items-center gap-2 rounded-xl px-2.5 py-2 transition-colors ${
                  isCurrent ? 'bg-accent-soft' : 'hover:bg-subtle'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    stopDownload();
                    onSelectPage(page.pageNumber);
                    onClose();
                  }}
                  className="flex min-w-0 flex-1 items-start gap-3 text-left cursor-pointer"
                >
                  <span
                    className={`mt-0.5 w-6 shrink-0 font-mono text-xs tabular-nums ${
                      isCurrent ? 'font-semibold text-accent' : 'text-ink-muted'
                    }`}
                  >
                    {page.pageNumber}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-ink line-clamp-1">{snippet}</p>
                    <p className="mt-0.5 flex items-center gap-1.5 text-xs text-ink-muted tabular-nums">
                      <span>
                        {page.sentences.length > 0
                          ? `${page.sentences.length} sentences`
                          : 'Image or blank page'}
                      </span>
                      {status.complete && pageBytesAll > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="inline-flex items-center gap-1 text-accent">
                            <CheckCircle2 className="h-3 w-3" />
                            <span>Saved ({formatBytes(pageBytesAll)})</span>
                          </span>
                        </>
                      )}
                      {!status.complete && status.saved > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            {status.saved}/{status.total} saved
                          </span>
                        </>
                      )}
                      {!status.complete && status.saved === 0 && pageBytesAll > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>Other voice ({formatBytes(pageBytesAll)})</span>
                        </>
                      )}
                    </p>
                  </div>
                </button>

                {/* Per-chapter offline download / delete controls */}
                {page.sentences.length > 0 && (
                  <div className="flex items-center gap-1 shrink-0">
                    {isDownloadingThis ? (
                      <button
                        type="button"
                        onClick={stopDownload}
                        aria-label={`Stop downloading page ${page.pageNumber}`}
                        className="flex h-10 w-10 items-center justify-center rounded-full text-accent hover:bg-elevated transition-colors cursor-pointer"
                      >
                        <Loader2 className="h-4 w-4 animate-spin" />
                      </button>
                    ) : (
                      !status.complete && (
                        <button
                          type="button"
                          onClick={() => handleDownloadPage(page)}
                          disabled={isBusy}
                          aria-label={`Download page ${page.pageNumber} for offline listening`}
                          className="flex h-10 w-10 items-center justify-center rounded-full text-ink-secondary hover:bg-elevated hover:text-accent disabled:opacity-35 transition-colors cursor-pointer"
                        >
                          <Download className="h-4 w-4" />
                        </button>
                      )
                    )}

                    {pageBytesAll > 0 && !isDownloadingThis && (
                      <button
                        type="button"
                        onClick={() => handleDeletePage(page.pageNumber)}
                        aria-label={`Delete offline audio for page ${page.pageNumber}`}
                        className="flex h-10 w-10 items-center justify-center rounded-full text-ink-muted hover:bg-elevated hover:text-red-500 transition-colors cursor-pointer"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
