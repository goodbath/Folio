import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  List,
  Loader2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Volume2,
  X,
} from 'lucide-react';
import type {
  BookPage,
  BookRecord,
  ReaderPreferences,
  VoiceOption,
} from '../types/book';
import { useAudiobookPlayer } from '../hooks/useAudiobookPlayer';
import { resolveVoice } from '../data/voices';
import { PdfPageCanvas } from './PdfPageCanvas';
import { VoiceSheet } from './VoiceSheet';
import { AppearanceSheet } from './AppearanceSheet';
import { ContentsSheet } from './ContentsSheet';
import { clampResumePosition } from '../lib/progressStore';
import { findPositionForSelection } from '../lib/textParser';

interface ReaderViewProps {
  book: BookRecord;
  pages: BookPage[];
  pdfBuffer: ArrayBuffer | null;
  preferences: ReaderPreferences;
  deviceVoices: VoiceOption[];
  autoPlayOnOpen: boolean;
  onBack: () => void;
  onUpdatePreferences: (patch: Partial<ReaderPreferences>) => void;
  onRefreshDeviceVoices: () => void;
  onSaveProgress: (
    pageNumber: number,
    sentenceIndex: number,
    wordIndex?: number,
    scrollY?: number
  ) => void;
}

export function ReaderView({
  book,
  pages,
  pdfBuffer,
  preferences,
  deviceVoices,
  autoPlayOnOpen,
  onBack,
  onUpdatePreferences,
  onRefreshDeviceVoices,
  onSaveProgress,
}: ReaderViewProps) {
  const [currentPageNum, setCurrentPageNum] = useState(() =>
    Math.max(1, Math.min(pages.length || 1, book.currentPage))
  );
  const [turnDirection, setTurnDirection] = useState<'forward' | 'back' | null>(null);
  const [isVoiceOpen, setIsVoiceOpen] = useState(false);
  const [isAppearanceOpen, setIsAppearanceOpen] = useState(false);
  const [isContentsOpen, setIsContentsOpen] = useState(false);
  const [userScrolledAway, setUserScrolledAway] = useState(false);
  const [selectionTarget, setSelectionTarget] = useState<{
    sentenceIndex: number;
    wordIndex: number;
    snippet: string;
  } | null>(null);

  const activeSentenceElRef = useRef<HTMLSpanElement | null>(null);
  const articleRef = useRef<HTMLElement | null>(null);
  const programmaticScrollRef = useRef(false);
  const touchStartXRef = useRef<number | null>(null);
  const touchStartYRef = useRef<number | null>(null);
  const didAutoPlayRef = useRef(false);

  const selectedVoice = useMemo(
    () => resolveVoice(preferences.voiceId, deviceVoices),
    [preferences.voiceId, deviceVoices]
  );

  const currentPage = useMemo(
    () => pages.find((p) => p.pageNumber === currentPageNum) ?? pages[0],
    [pages, currentPageNum]
  );

  const handleChangePage = useCallback(
    (nextPage: number, direction: 'forward' | 'back') => {
      const clamped = Math.max(1, Math.min(pages.length, nextPage));
      setTurnDirection(direction);
      setCurrentPageNum(clamped);
      setUserScrolledAway(false);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    },
    [pages.length]
  );

  const handlePositionChange = useCallback(
    (pageNumber: number, sentenceIndex: number) => {
      onSaveProgress(pageNumber, sentenceIndex, -1, Math.max(0, Math.round(window.scrollY)));
    },
    [onSaveProgress]
  );

  const player = useAudiobookPlayer({
    pages,
    currentPageNumber: currentPageNum,
    voice: selectedVoice,
    playbackRate: preferences.playbackRate,
    autoAdvancePage: preferences.autoAdvancePage,
    onChangePage: handleChangePage,
    onPositionChange: handlePositionChange,
  });

  // Restore saved page, sentence, word highlight, and scroll position on initial open
  useEffect(() => {
    const resumed = clampResumePosition(book, pages);
    setCurrentPageNum(resumed.pageNumber);
    player.setActiveSentenceSilently(resumed.sentenceIndex, resumed.wordIndex);

    const savedScroll = book.lastScrollY ?? 0;
    if (!autoPlayOnOpen && savedScroll > 0) {
      window.setTimeout(() => {
        window.scrollTo({ top: savedScroll, behavior: 'auto' });
      }, 40);
    } else if (!autoPlayOnOpen && resumed.sentenceIndex > 0) {
      window.setTimeout(() => {
        activeSentenceElRef.current?.scrollIntoView({ behavior: 'auto', block: 'center' });
      }, 60);
    }

    if (autoPlayOnOpen && !didAutoPlayRef.current) {
      didAutoPlayRef.current = true;
      player.playFrom(resumed.pageNumber, resumed.sentenceIndex);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book.id]);

  // Flush exact reading progress immediately when backgrounding, reloading, or leaving the page
  useEffect(() => {
    const flushProgress = () => {
      onSaveProgress(
        currentPageNum,
        player.activeSentenceIndex,
        player.activeWordIndex,
        Math.max(0, Math.round(window.scrollY))
      );
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') flushProgress();
    };
    window.addEventListener('pagehide', flushProgress);
    window.addEventListener('beforeunload', flushProgress);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('pagehide', flushProgress);
      window.removeEventListener('beforeunload', flushProgress);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [currentPageNum, player.activeSentenceIndex, player.activeWordIndex, onSaveProgress]);

  // Auto-scroll highlighted sentence comfortably into the middle third of the screen
  useEffect(() => {
    if (!preferences.autoScroll || !player.isPlaying || userScrolledAway) return;
    if (preferences.viewMode !== 'reading') return;
    const el = activeSentenceElRef.current;
    if (!el) return;

    const rect = el.getBoundingClientRect();
    const topBound = 88;
    const bottomBound = window.innerHeight - 135;
    if (rect.top < topBound || rect.bottom > bottomBound) {
      programmaticScrollRef.current = true;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      window.setTimeout(() => {
        programmaticScrollRef.current = false;
      }, 450);
    }
  }, [
    player.activeSentenceIndex,
    player.isPlaying,
    currentPageNum,
    preferences.autoScroll,
    preferences.viewMode,
    userScrolledAway,
  ]);

  // Detect text selection anywhere on the page so users can jump straight to that spot
  useEffect(() => {
    const handleSelectionChange = () => {
      const sel = window.getSelection();
      const article = articleRef.current;
      if (!sel || !article || sel.isCollapsed || !currentPage) {
        setSelectionTarget(null);
        return;
      }

      const rawText = sel.toString().trim();
      if (!rawText) {
        setSelectionTarget(null);
        return;
      }

      const anchorEl =
        sel.anchorNode instanceof Element
          ? sel.anchorNode
          : sel.anchorNode?.parentElement ?? null;
      if (!anchorEl || !article.contains(anchorEl)) {
        setSelectionTarget(null);
        return;
      }

      // First try exact DOM data attributes on the selected word span
      const wordEl = anchorEl.closest('[data-sentence-index][data-word-index]');
      if (wordEl) {
        const sIdx = Number(wordEl.getAttribute('data-sentence-index'));
        const wIdx = Number(wordEl.getAttribute('data-word-index'));
        if (Number.isInteger(sIdx) && sIdx >= 0 && Number.isInteger(wIdx) && wIdx >= 0) {
          setSelectionTarget({
            sentenceIndex: sIdx,
            wordIndex: wIdx,
            snippet: rawText.slice(0, 46),
          });
          return;
        }
      }

      // Fallback: match selected snippet against current page sentences
      const matched = findPositionForSelection(currentPage, rawText);
      if (matched) {
        setSelectionTarget({
          sentenceIndex: matched.sentenceIndex,
          wordIndex: matched.wordIndex,
          snippet: rawText.slice(0, 46),
        });
      } else {
        setSelectionTarget(null);
      }
    };

    document.addEventListener('selectionchange', handleSelectionChange);
    return () => document.removeEventListener('selectionchange', handleSelectionChange);
  }, [currentPage]);

  // Detect manual scrolling while playing so the reader never fights the user's thumb
  useEffect(() => {
    if (!player.isPlaying) {
      setUserScrolledAway(false);
      return;
    }
    const onScroll = () => {
      if (programmaticScrollRef.current) return;
      const el = activeSentenceElRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.bottom < 64 || rect.top > window.innerHeight - 96) {
        setUserScrolledAway(true);
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [player.isPlaying]);

  const jumpToPage = useCallback(
    (pageNumber: number) => {
      const clamped = Math.max(1, Math.min(pages.length, pageNumber));
      if (clamped === currentPageNum) return;
      const dir = clamped > currentPageNum ? 'forward' : 'back';
      handleChangePage(clamped, dir);
      player.setActiveSentenceSilently(0);
      onSaveProgress(clamped, 0);
      if (player.isPlaying) {
        player.playFrom(clamped, 0);
      }
    },
    [currentPageNum, handleChangePage, onSaveProgress, pages.length, player]
  );

  // Keyboard shortcuts on desktop (Space = play/pause, Left/Right = turn page, Esc = close sheets)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (isVoiceOpen || isAppearanceOpen || isContentsOpen) {
        if (event.key === 'Escape') {
          setIsVoiceOpen(false);
          setIsAppearanceOpen(false);
          setIsContentsOpen(false);
        }
        return;
      }
      if (event.code === 'Space') {
        event.preventDefault();
        player.togglePlayPause();
      } else if (event.key === 'ArrowRight') {
        if (currentPageNum < pages.length) jumpToPage(currentPageNum + 1);
      } else if (event.key === 'ArrowLeft') {
        if (currentPageNum > 1) jumpToPage(currentPageNum - 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    currentPageNum,
    isAppearanceOpen,
    isContentsOpen,
    isVoiceOpen,
    jumpToPage,
    pages.length,
    player,
  ]);

  // Mobile horizontal swipe gestures to turn pages cleanly
  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartXRef.current = e.touches[0].clientX;
    touchStartYRef.current = e.touches[0].clientY;
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchStartXRef.current === null || touchStartYRef.current === null) return;
    const dx = e.changedTouches[0].clientX - touchStartXRef.current;
    const dy = e.changedTouches[0].clientY - touchStartYRef.current;
    touchStartXRef.current = null;
    touchStartYRef.current = null;

    if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.8) {
      if (dx < 0 && currentPageNum < pages.length) {
        jumpToPage(currentPageNum + 1);
      } else if (dx > 0 && currentPageNum > 1) {
        jumpToPage(currentPageNum - 1);
      }
    }
  };

  const activeSentence =
    currentPage?.sentences[player.activeSentenceIndex] ?? null;

  const bookProgressPercent =
    pages.length > 0 ? Math.min(100, Math.round((currentPageNum / pages.length) * 100)) : 0;

  const sentenceProgressPercent =
    currentPage && currentPage.sentences.length > 0
      ? ((player.activeSentenceIndex + 1) / currentPage.sentences.length) * 100
      : 0;

  const overallPercent =
    pages.length > 0
      ? Math.min(
          100,
          ((currentPageNum - 1) / pages.length) * 100 +
            sentenceProgressPercent / Math.max(1, pages.length)
        )
      : 0;

  const handleUseDeviceVoiceFallback = () => {
    if (deviceVoices.length > 0) {
      const nextVoice = deviceVoices[0];
      onUpdatePreferences({ voiceId: nextVoice.id });
      player.clearError();
      window.setTimeout(() => {
        player.playFrom(currentPageNum, player.activeSentenceIndex);
      }, 60);
    }
  };

  return (
    <div className="min-h-[100dvh] bg-canvas text-ink transition-colors duration-200">
      {/* Compact Sticky Top Bar (48px — respects 15% mobile sticky cap with docked mini-player) */}
      <header className="sticky top-0 z-30 border-b border-hairline bg-chrome backdrop-blur-xl pt-safe">
        <div className="mx-auto flex h-12 max-w-5xl items-center justify-between gap-2 px-2 sm:px-6">
          <button
            type="button"
            onClick={() => {
              onSaveProgress(
                currentPageNum,
                player.activeSentenceIndex,
                player.activeWordIndex,
                Math.max(0, Math.round(window.scrollY))
              );
              player.stop();
              onBack();
            }}
            className="flex min-h-[44px] items-center gap-0.5 rounded-full px-2 text-sm font-medium text-ink-secondary hover:text-ink transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            aria-label="Back to Library"
          >
            <ChevronLeft className="h-5 w-5" strokeWidth={2} />
            <span className="hidden sm:inline">Library</span>
          </button>

          <button
            type="button"
            onClick={() => setIsContentsOpen(true)}
            className="flex min-w-0 flex-1 flex-col items-center justify-center px-2 text-center cursor-pointer"
            aria-label="Open page contents"
          >
            <span className="max-w-[200px] sm:max-w-sm truncate text-sm font-semibold text-ink leading-tight">
              {book.title}
            </span>
            <span className="text-[11px] text-ink-muted tabular-nums leading-tight">
              Page {currentPageNum} of {pages.length}
            </span>
          </button>

          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={() => setIsContentsOpen(true)}
              aria-label="Pages list"
              className="flex h-11 w-10 items-center justify-center rounded-full text-ink-secondary hover:bg-subtle hover:text-ink transition-colors cursor-pointer"
            >
              <List className="h-[19px] w-[19px]" strokeWidth={1.8} />
            </button>
            <button
              type="button"
              onClick={() => setIsAppearanceOpen(true)}
              aria-label="Appearance and layout"
              className="flex h-11 w-10 items-center justify-center rounded-full font-serif text-[15px] font-semibold text-ink-secondary hover:bg-subtle hover:text-ink transition-colors cursor-pointer"
            >
              aA
            </button>
          </div>
        </div>
      </header>

      {/* Main Reading Area */}
      <main
        className="relative mx-auto max-w-5xl px-5 pb-36 pt-7 sm:px-14 sm:pt-12"
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
      >
        {/* Subtle Desktop Margin Page Turn Chevrons */}
        {currentPageNum > 1 && (
          <button
            type="button"
            onClick={() => jumpToPage(currentPageNum - 1)}
            aria-label="Previous page"
            className="hidden lg:flex fixed left-6 top-1/2 -translate-y-1/2 h-12 w-12 items-center justify-center rounded-full border border-hairline bg-elevated/80 text-ink-secondary backdrop-blur-sm transition-all hover:bg-elevated hover:text-ink cursor-pointer"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
        )}
        {currentPageNum < pages.length && (
          <button
            type="button"
            onClick={() => jumpToPage(currentPageNum + 1)}
            aria-label="Next page"
            className="hidden lg:flex fixed right-6 top-1/2 -translate-y-1/2 h-12 w-12 items-center justify-center rounded-full border border-hairline bg-elevated/80 text-ink-secondary backdrop-blur-sm transition-all hover:bg-elevated hover:text-ink cursor-pointer"
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        )}

        {/* Audio error banner (honest fallback, never silently faked) */}
        {player.audioError && (
          <div className="mx-auto mb-6 flex max-w-[66ch] flex-col gap-3 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-ink sm:flex-row sm:items-center sm:justify-between">
            <p className="leading-snug">{player.audioError}</p>
            <div className="flex items-center gap-2 shrink-0">
              {selectedVoice.source === 'studio' && deviceVoices.length > 0 && (
                <button
                  type="button"
                  onClick={handleUseDeviceVoiceFallback}
                  className="rounded-full bg-ink px-3.5 py-1.5 text-xs font-medium text-canvas whitespace-nowrap cursor-pointer"
                >
                  Use Device Voice
                </button>
              )}
              <button
                type="button"
                onClick={player.clearError}
                aria-label="Dismiss error"
                className="flex h-8 w-8 items-center justify-center rounded-full text-ink-secondary hover:bg-subtle cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        )}

        {/* Animated Page Container */}
        <article
          ref={articleRef}
          key={currentPageNum}
          className={
            turnDirection === 'forward'
              ? 'page-turn-forward'
              : turnDirection === 'back'
              ? 'page-turn-back'
              : ''
          }
        >
          {preferences.viewMode === 'original' && pdfBuffer ? (
            <div className="flex flex-col items-center gap-6">
              <PdfPageCanvas
                pdfBuffer={pdfBuffer}
                pageNumber={currentPageNum}
                sentences={currentPage?.sentences ?? []}
                activeSentenceIndex={player.activeSentenceIndex}
                activeWordIndex={player.activeWordIndex}
                isPlaying={player.isPlaying}
                onSelectPosition={(sIdx, wIdx) => {
                  player.playFrom(currentPageNum, sIdx, wIdx);
                }}
              />
              {activeSentence && (
                <div className="w-full max-w-[66ch] rounded-2xl border border-hairline bg-elevated p-4 sm:p-5 select-text">
                  <p className="mb-1.5 text-[11px] font-medium text-ink-muted">
                    {player.isPlaying ? 'Reading aloud' : 'Paused here — tap any word to continue'}
                  </p>
                  <p className="font-serif text-base leading-relaxed text-ink">
                    {activeSentence.words.map((word, wIdx) => {
                      const isActiveWord = wIdx === player.activeWordIndex;
                      return (
                        <span key={wIdx}>
                          <span
                            data-sentence-index={activeSentence.index}
                            data-word-index={wIdx}
                            onClick={() => {
                              if (window.getSelection()?.toString().trim()) return;
                              player.playFrom(currentPageNum, activeSentence.index, wIdx);
                            }}
                            className={`cursor-pointer rounded ${
                              isActiveWord ? 'book-highlight-word' : 'hover:bg-subtle'
                            }`}
                          >
                            {word.text}
                          </span>
                          {wIdx < activeSentence.words.length - 1 ? ' ' : ''}
                        </span>
                      );
                    })}
                  </p>
                </div>
              )}
            </div>
          ) : (
            <div
              className={`mx-auto max-w-[66ch] select-text ${
                preferences.fontFamily === 'serif' ? 'font-serif' : 'font-sans'
              }`}
              style={{
                fontSize: `${preferences.fontSize}px`,
                lineHeight: preferences.lineHeight,
              }}
            >
              {currentPage && currentPage.paragraphs.length > 0 ? (
                <div className="space-y-6">
                  {currentPage.paragraphs.map((paragraph) => {
                    if (paragraph.isHeading) {
                      const headingSentence = paragraph.sentences[0];
                      const isActiveHeading =
                        headingSentence &&
                        headingSentence.index === player.activeSentenceIndex;

                      return (
                        <h2
                          key={paragraph.index}
                          className="pt-2 font-serif text-[1.4em] font-semibold leading-snug tracking-tight text-ink text-balance"
                        >
                          {headingSentence && (
                            <span
                              ref={isActiveHeading ? activeSentenceElRef : null}
                              className={`transition-colors ${
                                isActiveHeading
                                  ? 'book-highlight-sentence'
                                  : 'hover:bg-subtle/70 rounded'
                              }`}
                            >
                              {headingSentence.words.map((word, wIdx) => {
                                const isActiveWord =
                                  isActiveHeading && wIdx === player.activeWordIndex;
                                return (
                                  <span key={wIdx}>
                                    <span
                                      data-sentence-index={headingSentence.index}
                                      data-word-index={wIdx}
                                      onClick={() => {
                                        if (window.getSelection()?.toString().trim()) return;
                                        player.playFrom(
                                          currentPageNum,
                                          headingSentence.index,
                                          wIdx
                                        );
                                      }}
                                      className={`cursor-pointer rounded-[3px] ${
                                        isActiveWord
                                          ? 'book-highlight-word'
                                          : 'hover:bg-amber-300/30'
                                      }`}
                                    >
                                      {word.text}
                                    </span>
                                    {wIdx < headingSentence.words.length - 1 ? ' ' : ''}
                                  </span>
                                );
                              })}
                            </span>
                          )}
                        </h2>
                      );
                    }

                    return (
                      <p key={paragraph.index} className="text-ink/95">
                        {paragraph.sentences.map((sentence, sLocalIdx) => {
                          const isActiveSentence =
                            sentence.index === player.activeSentenceIndex;

                          return (
                            <span key={sentence.index}>
                              <span
                                ref={isActiveSentence ? activeSentenceElRef : null}
                                className={`rounded-[4px] transition-colors ${
                                  isActiveSentence
                                    ? 'book-highlight-sentence'
                                    : 'hover:bg-subtle/60'
                                }`}
                              >
                                {sentence.words.map((word, wIdx) => {
                                  const isActiveWord =
                                    isActiveSentence && wIdx === player.activeWordIndex;
                                  return (
                                    <span key={wIdx}>
                                      <span
                                        data-sentence-index={sentence.index}
                                        data-word-index={wIdx}
                                        onClick={() => {
                                          if (window.getSelection()?.toString().trim()) return;
                                          player.playFrom(
                                            currentPageNum,
                                            sentence.index,
                                            wIdx
                                          );
                                        }}
                                        className={`cursor-pointer rounded-[3px] ${
                                          isActiveWord
                                            ? 'book-highlight-word'
                                            : 'hover:bg-amber-300/30'
                                        }`}
                                      >
                                        {word.text}
                                      </span>
                                      {wIdx < sentence.words.length - 1 ? ' ' : ''}
                                    </span>
                                  );
                                })}
                              </span>
                              {sLocalIdx < paragraph.sentences.length - 1 ? ' ' : ''}
                            </span>
                          );
                        })}
                      </p>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-2xl border border-hairline bg-elevated p-8 text-center font-sans">
                  <p className="text-base font-medium text-ink">
                    No selectable text on this page
                  </p>
                  <p className="mt-1.5 text-sm text-ink-secondary">
                    This page appears to be an image or blank sheet.
                  </p>
                  {pdfBuffer && (
                    <button
                      type="button"
                      onClick={() => onUpdatePreferences({ viewMode: 'original' })}
                      className="mt-5 inline-flex min-h-[42px] items-center rounded-full bg-accent px-5 text-sm font-medium text-accent-ink cursor-pointer"
                    >
                      View Original Page
                    </button>
                  )}
                </div>
              )}

              {/* Subtle Bottom Page Navigation */}
              <div className="mt-12 flex items-center justify-between border-t border-hairline pt-6 font-sans text-xs text-ink-muted">
                <button
                  type="button"
                  disabled={currentPageNum <= 1}
                  onClick={() => jumpToPage(currentPageNum - 1)}
                  className="inline-flex min-h-[40px] items-center gap-1 rounded-full px-3 text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent transition-colors cursor-pointer"
                >
                  <ChevronLeft className="h-4 w-4" />
                  <span>Previous</span>
                </button>
                <span className="tabular-nums">
                  {currentPageNum} of {pages.length} · {bookProgressPercent}%
                </span>
                <button
                  type="button"
                  disabled={currentPageNum >= pages.length}
                  onClick={() => jumpToPage(currentPageNum + 1)}
                  className="inline-flex min-h-[40px] items-center gap-1 rounded-full px-3 text-ink-secondary hover:bg-subtle hover:text-ink disabled:opacity-35 disabled:hover:bg-transparent transition-colors cursor-pointer"
                >
                  <span>Next Page</span>
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}
        </article>
      </main>

      {/* Floating "Read from here" button when text is selected on the page */}
      {selectionTarget && (
        <div className="fixed bottom-[86px] left-1/2 z-40 -translate-x-1/2 pb-safe">
          <button
            type="button"
            onClick={() => {
              const target = selectionTarget;
              window.getSelection()?.removeAllRanges();
              setSelectionTarget(null);
              player.playFrom(currentPageNum, target.sentenceIndex, target.wordIndex);
            }}
            className="inline-flex min-h-[42px] items-center gap-2 rounded-full bg-accent px-5 text-sm font-medium text-accent-ink shadow-xl active:scale-[0.97] transition-transform whitespace-nowrap cursor-pointer"
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            <span>Read from here</span>
          </button>
        </div>
      )}

      {/* Resume Auto-Scroll Floating Button */}
      {!selectionTarget &&
        userScrolledAway &&
        player.isPlaying &&
        preferences.viewMode === 'reading' && (
          <div className="fixed bottom-[86px] left-1/2 z-30 -translate-x-1/2 pb-safe">
            <button
              type="button"
              onClick={() => {
                setUserScrolledAway(false);
                activeSentenceElRef.current?.scrollIntoView({
                  behavior: 'smooth',
                  block: 'center',
                });
              }}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full border border-hairline bg-elevated px-4 text-xs font-medium text-ink shadow-lg cursor-pointer"
            >
              <Volume2 className="h-3.5 w-3.5 text-accent" />
              <span>Follow along</span>
            </button>
          </div>
        )}

      {/* Docked Frosted Audiobook Player (68px — total sticky chrome 116px <= 14% on iPhone) */}
      <footer className="fixed inset-x-0 bottom-0 z-30 border-t border-hairline bg-chrome backdrop-blur-xl pb-safe">
        {/* Progress Hairline */}
        <div className="h-[2.5px] w-full bg-subtle">
          <div
            className="h-full bg-accent transition-all duration-300"
            style={{ width: `${Math.max(1.5, overallPercent)}%` }}
          />
        </div>

        <div className="mx-auto flex h-[66px] max-w-5xl items-center justify-between gap-2 px-3 sm:px-6">
          {/* Voice Picker Trigger */}
          <button
            type="button"
            onClick={() => setIsVoiceOpen(true)}
            className="flex min-h-[44px] min-w-0 max-w-[140px] sm:max-w-[220px] items-center gap-2 rounded-full px-2.5 text-left hover:bg-subtle transition-colors cursor-pointer"
            aria-label="Choose narration voice"
          >
            <Volume2 className="h-4 w-4 shrink-0 text-accent" strokeWidth={2} />
            <div className="min-w-0">
              <p className="truncate text-xs font-semibold text-ink leading-tight">
                {selectedVoice.name}
              </p>
              <p className="truncate text-[11px] text-ink-muted leading-tight tabular-nums">
                {preferences.playbackRate === 1
                  ? '1× speed'
                  : `${preferences.playbackRate}× speed`}
              </p>
            </div>
          </button>

          {/* Center Transport Controls */}
          <div className="flex items-center gap-1 sm:gap-2">
            <button
              type="button"
              onClick={() => player.skipSentence(-1)}
              aria-label="Previous sentence"
              className="flex h-11 w-11 items-center justify-center rounded-full text-ink-secondary hover:bg-subtle hover:text-ink active:scale-95 transition-all cursor-pointer"
            >
              <SkipBack className="h-[19px] w-[19px]" strokeWidth={1.9} />
            </button>

            <button
              type="button"
              onClick={player.togglePlayPause}
              aria-label={player.isPlaying ? 'Pause narration' : 'Play aloud'}
              className="flex h-12 w-12 items-center justify-center rounded-full bg-accent text-accent-ink shadow-md active:scale-95 transition-all cursor-pointer"
            >
              {player.isLoadingAudio ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : player.isPlaying ? (
                <Pause className="h-5 w-5 fill-current" />
              ) : (
                <Play className="h-5 w-5 fill-current translate-x-[1px]" />
              )}
            </button>

            <button
              type="button"
              onClick={() => player.skipSentence(1)}
              aria-label="Next sentence"
              className="flex h-11 w-11 items-center justify-center rounded-full text-ink-secondary hover:bg-subtle hover:text-ink active:scale-95 transition-all cursor-pointer"
            >
              <SkipForward className="h-[19px] w-[19px]" strokeWidth={1.9} />
            </button>
          </div>

          {/* Voice / Speed / Sleep Settings Trigger */}
          <button
            type="button"
            onClick={() => setIsVoiceOpen(true)}
            aria-label="Open voice and playback settings"
            className="flex min-h-[44px] items-center justify-end gap-1.5 rounded-full px-2.5 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <SlidersHorizontal className="h-4 w-4" strokeWidth={1.9} />
            <span className="hidden sm:inline">Voices</span>
          </button>
        </div>
      </footer>

      {/* Sheets */}
      <VoiceSheet
        isOpen={isVoiceOpen}
        selectedVoiceId={selectedVoice.id}
        deviceVoices={deviceVoices}
        previewingVoiceId={player.previewingVoiceId}
        playbackRate={preferences.playbackRate}
        autoAdvancePage={preferences.autoAdvancePage}
        sleepTimer={player.sleepTimer}
        sleepRemainingSeconds={player.sleepRemainingSeconds}
        onClose={() => {
          player.stopPreview();
          setIsVoiceOpen(false);
        }}
        onSelectVoice={(voice) => {
          player.stopPreview();
          onUpdatePreferences({ voiceId: voice.id });
        }}
        onPreviewVoice={player.previewVoice}
        onRefreshDeviceVoices={onRefreshDeviceVoices}
        onChangeRate={(rate) => onUpdatePreferences({ playbackRate: rate })}
        onToggleAutoAdvance={() =>
          onUpdatePreferences({ autoAdvancePage: !preferences.autoAdvancePage })
        }
        onChangeSleepTimer={player.setSleepTimer}
      />

      <AppearanceSheet
        isOpen={isAppearanceOpen}
        preferences={preferences}
        canShowOriginalPage={Boolean(pdfBuffer)}
        onClose={() => setIsAppearanceOpen(false)}
        onUpdate={onUpdatePreferences}
      />

      <ContentsSheet
        isOpen={isContentsOpen}
        bookTitle={book.title}
        pages={pages}
        currentPageNumber={currentPageNum}
        onSelectPage={jumpToPage}
        onClose={() => setIsContentsOpen(false)}
      />
    </div>
  );
}
