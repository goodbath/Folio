import { useCallback, useEffect, useRef, useState } from 'react';
import type { BookPage, SleepTimerOption, VoiceOption, WordBoundary, WordToken } from '../types/book';
import { findWordIndexAtProgress } from '../lib/textParser';
import { getOfflineClip, saveOfflineClip } from '../lib/offlineAudioStore';
import {
  DEFAULT_BUFFER_AHEAD_COUNT,
  abortableSleep,
  base64ToUint8Array,
  collectUpcomingSentences,
  fetchNeuralClipWithRetry,
} from '../lib/ttsBuffer';
import {
  findTimelineEntryAtMs,
  stitchMp3Segments,
  type StitchedInputSegment,
  type StitchedTimelineEntry,
} from '../lib/mp3Stitch';

interface UseAudiobookPlayerArgs {
  bookId: string;
  bookTitle?: string;
  bookAuthor?: string;
  pages: BookPage[];
  currentPageNumber: number; // 1-based
  voice: VoiceOption;
  playbackRate: number;
  autoAdvancePage: boolean;
  onChangePage: (pageNumber: number, direction: 'forward' | 'back') => void;
  onPositionChange: (pageNumber: number, sentenceIndex: number) => void;
}

export interface AudiobookPlayerState {
  isPlaying: boolean;
  isLoadingAudio: boolean;
  activeSentenceIndex: number;
  activeWordIndex: number;
  audioError: string | null;
  previewingVoiceId: string | null;
  sleepTimer: SleepTimerOption;
  sleepRemainingSeconds: number | null;
  togglePlayPause: () => void;
  playFrom: (pageNumber: number, sentenceIndex: number, wordIndex?: number) => void;
  pause: () => void;
  stop: () => void;
  skipSentence: (delta: number) => void;
  setActiveSentenceSilently: (sentenceIndex: number, wordIndex?: number) => void;
  previewVoice: (voiceToPreview: VoiceOption) => void;
  stopPreview: () => void;
  setSleepTimer: (option: SleepTimerOption) => void;
  clearMemoryAudioCache: () => void;
  clearError: () => void;
}

interface CachedAudioClip {
  audioBytes: Uint8Array;
  wordBoundaries: WordBoundary[];
}

interface ActiveTrack {
  url: string;
  voiceKey: string;
  bookId: string;
  startPageNumber: number;
  totalDurationMs: number;
  timeline: StitchedTimelineEntry[];
  lastReportedPage: number;
  lastReportedSentence: number;
  lastReportedWord: number;
}

const MEMORY_CACHE_LIMIT = 150;
const MAX_STITCH_SEGMENTS = 24;
const OFFLINE_STITCH_LOOKAHEAD = 14;

function makeCacheKey(voiceKey: string, text: string): string {
  return `${voiceKey}::${text}`;
}

function bytesToBlobUrl(bytes: Uint8Array, mimeType = 'audio/mpeg'): string {
  const safeBytes = new Uint8Array(bytes.byteLength);
  safeBytes.set(bytes);
  return URL.createObjectURL(new Blob([safeBytes], { type: mimeType }));
}

function uint8ToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function getWordOffsetSlice(
  words: WordToken[],
  fullText: string,
  startWordIndex: number
): { clampedWordIdx: number; spokenText: string; spokenWords: WordToken[] } {
  const clampedWordIdx = Math.max(0, Math.min(Math.max(0, words.length - 1), startWordIndex));
  const startChar = words[clampedWordIdx]?.start ?? 0;
  const spokenText = clampedWordIdx > 0 ? fullText.slice(startChar) : fullText;
  const spokenWords =
    clampedWordIdx > 0
      ? words.slice(clampedWordIdx).map((w) => ({
          ...w,
          start: Math.max(0, w.start - startChar),
          end: Math.max(0, w.end - startChar),
        }))
      : words;
  return { clampedWordIdx, spokenText, spokenWords };
}

export function useAudiobookPlayer({
  bookId,
  bookTitle = 'Spoken Folio',
  bookAuthor = 'Audiobook',
  pages,
  currentPageNumber,
  voice,
  playbackRate,
  autoAdvancePage,
  onChangePage,
  onPositionChange,
}: UseAudiobookPlayerArgs): AudiobookPlayerState {
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [activeSentenceIndex, setActiveSentenceIndex] = useState(0);
  const [activeWordIndex, setActiveWordIndex] = useState(-1);
  const [audioError, setAudioError] = useState<string | null>(null);
  const [previewingVoiceId, setPreviewingVoiceId] = useState<string | null>(null);
  const [sleepTimer, setSleepTimerState] = useState<SleepTimerOption>('off');
  const [sleepRemainingSeconds, setSleepRemainingSeconds] = useState<number | null>(null);

  const bookIdRef = useRef(bookId);
  bookIdRef.current = bookId;
  const bookTitleRef = useRef(bookTitle);
  bookTitleRef.current = bookTitle;
  const bookAuthorRef = useRef(bookAuthor);
  bookAuthorRef.current = bookAuthor;
  const pagesRef = useRef(pages);
  pagesRef.current = pages;
  const pageNumRef = useRef(currentPageNumber);
  pageNumRef.current = currentPageNumber;
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const rateRef = useRef(playbackRate);
  rateRef.current = playbackRate;
  const autoAdvanceRef = useRef(autoAdvancePage);
  autoAdvanceRef.current = autoAdvancePage;
  const sleepTimerRef = useRef(sleepTimer);
  sleepTimerRef.current = sleepTimer;
  const onChangePageRef = useRef(onChangePage);
  onChangePageRef.current = onChangePage;
  const onPositionChangeRef = useRef(onPositionChange);
  onPositionChangeRef.current = onPositionChange;

  const isPlayingRef = useRef(false);
  const runIdRef = useRef(0);
  const sentenceIdxRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const audioCacheRef = useRef<Map<string, CachedAudioClip>>(new Map());
  const inflightRef = useRef<Map<string, Promise<CachedAudioClip>>>(new Map());
  const activeTrackRef = useRef<ActiveTrack | null>(null);
  const bufferAbortRef = useRef<AbortController | null>(null);
  const bufferRunningRef = useRef(false);
  const bufferAnchorRef = useRef<{
    bookId: string;
    pageNumber: number;
    sentenceIndex: number;
    voiceKey: string;
  } | null>(null);
  const bufferFailedKeysRef = useRef<Set<string>>(new Set());

  const updateMediaSessionMetadata = useCallback((pageNumber: number) => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      navigator.mediaSession.metadata = new MediaMetadata({
        title: bookTitleRef.current || 'Spoken Folio',
        artist: `${bookAuthorRef.current || 'Spoken Folio'} · Page ${pageNumber}`,
        album: 'Spoken Folio',
        artwork: [
          { src: `${origin}/spoken-folio-icon.jpg`, sizes: '1024x1024', type: 'image/jpeg' },
        ],
      });
    } catch {
      // Ignore on browsers without full MediaMetadata support
    }
  }, []);

  const updateMediaSessionPlaybackState = useCallback((state: 'playing' | 'paused' | 'none') => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = state;
    } catch {
      // Ignore
    }
  }, []);

  const updateMediaSessionPosition = useCallback((audio: HTMLAudioElement) => {
    if (
      typeof navigator === 'undefined' ||
      !('mediaSession' in navigator) ||
      typeof navigator.mediaSession.setPositionState !== 'function'
    ) {
      return;
    }
    try {
      const duration = audio.duration;
      if (!duration || !Number.isFinite(duration) || duration <= 0) return;
      const position = Math.min(duration, Math.max(0, audio.currentTime));
      navigator.mediaSession.setPositionState({
        duration,
        position,
        playbackRate: Math.max(0.5, Math.min(4, audio.playbackRate || 1)),
      });
    } catch {
      // Ignore transient invalid duration values on Safari
    }
  }, []);

  const cancelVisualTimers = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const revokeActiveTrack = useCallback(() => {
    if (activeTrackRef.current) {
      URL.revokeObjectURL(activeTrackRef.current.url);
      activeTrackRef.current = null;
    }
  }, []);

  const detachAudioHandlers = useCallback(() => {
    if (audioElRef.current) {
      audioElRef.current.onended = null;
      audioElRef.current.onerror = null;
      audioElRef.current.ontimeupdate = null;
    }
  }, []);

  const stopAllAudio = useCallback(
    (options?: { preserveTrack?: boolean }) => {
      cancelVisualTimers();
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      if (audioElRef.current) {
        if (!options?.preserveTrack) {
          detachAudioHandlers();
          audioElRef.current.pause();
          audioElRef.current.removeAttribute('src');
          revokeActiveTrack();
        } else {
          audioElRef.current.pause();
        }
      } else if (!options?.preserveTrack) {
        revokeActiveTrack();
      }
    },
    [cancelVisualTimers, detachAudioHandlers, revokeActiveTrack]
  );

  const stopPreview = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.onended = null;
      previewAudioRef.current.onerror = null;
      previewAudioRef.current = null;
    }
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewingVoiceId(null);
  }, []);

  const getOrCreateAudioElement = useCallback((): HTMLAudioElement => {
    if (!audioElRef.current) {
      const el = new Audio();
      el.preload = 'auto';
      el.preservesPitch = true;
      el.setAttribute('playsinline', 'true');
      audioElRef.current = el;
    }
    return audioElRef.current;
  }, []);

  const storeMemoryClip = useCallback((key: string, clip: CachedAudioClip) => {
    if (audioCacheRef.current.has(key)) {
      audioCacheRef.current.delete(key);
    } else if (audioCacheRef.current.size >= MEMORY_CACHE_LIMIT) {
      const oldestKey = audioCacheRef.current.keys().next().value;
      if (oldestKey) audioCacheRef.current.delete(oldestKey);
    }
    audioCacheRef.current.set(key, clip);
  }, []);

  const cancelBufferPump = useCallback(() => {
    bufferAnchorRef.current = null;
    if (bufferAbortRef.current) {
      bufferAbortRef.current.abort();
      bufferAbortRef.current = null;
    }
    bufferRunningRef.current = false;
  }, []);

  const clearMemoryAudioCache = useCallback(() => {
    cancelBufferPump();
    bufferFailedKeysRef.current.clear();
    audioCacheRef.current.clear();
  }, [cancelBufferPump]);

  const fetchNeuralAudioClip = useCallback(
    async (
      voiceKey: string,
      text: string,
      signal?: AbortSignal,
      offlineLookup?: { pageNumber: number; sentenceIndex: number }
    ): Promise<CachedAudioClip> => {
      const key = makeCacheKey(voiceKey, text);
      const cached = audioCacheRef.current.get(key);
      if (cached) return cached;

      const inflight = inflightRef.current.get(key);
      if (inflight) return inflight;

      const promise = (async (): Promise<CachedAudioClip> => {
        if (offlineLookup) {
          const saved = await getOfflineClip(
            bookIdRef.current,
            offlineLookup.pageNumber,
            voiceKey,
            offlineLookup.sentenceIndex,
            text
          );
          if (saved) {
            const clip: CachedAudioClip = {
              audioBytes: new Uint8Array(saved.audioBytes),
              wordBoundaries: saved.wordBoundaries ?? [],
            };
            storeMemoryClip(key, clip);
            return clip;
          }
        }

        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          throw new Error(
            "You're offline. Open Pages to download this chapter while connected for offline listening."
          );
        }

        const payload = await fetchNeuralClipWithRetry({
          voiceKey,
          text,
          signal,
        });
        const audioBytes = base64ToUint8Array(payload.audioBase64);
        const clip: CachedAudioClip = {
          audioBytes,
          wordBoundaries: payload.wordBoundaries,
        };
        storeMemoryClip(key, clip);

        // Persist full-sentence clips so buffered audio is immediately ready offline too
        if (offlineLookup) {
          saveOfflineClip({
            bookId: bookIdRef.current,
            pageNumber: offlineLookup.pageNumber,
            sentenceIndex: offlineLookup.sentenceIndex,
            voiceKey,
            text,
            audioBytes: uint8ToArrayBuffer(audioBytes),
            mimeType: payload.mimeType,
            wordBoundaries: payload.wordBoundaries,
          }).catch(() => {
            // Non-fatal: playback still continues from memory cache
          });
        }

        return clip;
      })();

      inflightRef.current.set(key, promise);
      try {
        return await promise;
      } finally {
        inflightRef.current.delete(key);
      }
    },
    [storeMemoryClip]
  );

  const runBufferPump = useCallback(async () => {
    if (bufferRunningRef.current) return;
    bufferRunningRef.current = true;

    const controller = new AbortController();
    bufferAbortRef.current = controller;

    try {
      while (bufferAnchorRef.current && !controller.signal.aborted) {
        const anchor = bufferAnchorRef.current;
        if (
          anchor.bookId !== bookIdRef.current ||
          anchor.voiceKey !== voiceRef.current.voiceKey
        ) {
          break;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          break;
        }

        const targets = collectUpcomingSentences(
          pagesRef.current,
          anchor.pageNumber,
          anchor.sentenceIndex,
          DEFAULT_BUFFER_AHEAD_COUNT,
          autoAdvanceRef.current
        );

        const nextTarget = targets.find((target) => {
          const key = makeCacheKey(anchor.voiceKey, target.text);
          return (
            !audioCacheRef.current.has(key) &&
            !inflightRef.current.has(key) &&
            !bufferFailedKeysRef.current.has(key)
          );
        });

        if (!nextTarget) break;

        const key = makeCacheKey(anchor.voiceKey, nextTarget.text);
        try {
          await fetchNeuralAudioClip(anchor.voiceKey, nextTarget.text, controller.signal, {
            pageNumber: nextTarget.pageNumber,
            sentenceIndex: nextTarget.sentenceIndex,
          });
          bufferFailedKeysRef.current.delete(key);
          await abortableSleep(120, controller.signal);
        } catch (err: unknown) {
          if (err instanceof DOMException && err.name === 'AbortError') break;
          bufferFailedKeysRef.current.add(key);
          await abortableSleep(350, controller.signal);
        }
      }
    } finally {
      if (bufferAbortRef.current === controller) {
        bufferAbortRef.current = null;
      }
      bufferRunningRef.current = false;
    }
  }, [fetchNeuralAudioClip]);

  const prefetchUpcoming = useCallback(
    (pageNumber: number, sentenceIndex: number, voiceOption: VoiceOption) => {
      bufferAnchorRef.current = {
        bookId: bookIdRef.current,
        pageNumber,
        sentenceIndex,
        voiceKey: voiceOption.voiceKey,
      };
      void runBufferPump();
    },
    [runBufferPump]
  );

  // Quickly pull any already-saved offline clips into memory so stitched tracks span
  // long uninterrupted runs right from the first tap (critical for locked-screen playback).
  const warmUpcomingOfflineClips = useCallback(
    async (pageNumber: number, sentenceIndex: number, voiceKey: string) => {
      const targets = collectUpcomingSentences(
        pagesRef.current,
        pageNumber,
        sentenceIndex,
        OFFLINE_STITCH_LOOKAHEAD,
        autoAdvanceRef.current && sleepTimerRef.current !== 'page'
      );
      const missing = targets.filter((t) => !audioCacheRef.current.has(makeCacheKey(voiceKey, t.text)));
      if (missing.length === 0) return;

      await Promise.all(
        missing.map(async (target) => {
          try {
            const saved = await getOfflineClip(
              bookIdRef.current,
              target.pageNumber,
              voiceKey,
              target.sentenceIndex,
              target.text
            );
            if (saved) {
              storeMemoryClip(makeCacheKey(voiceKey, target.text), {
                audioBytes: new Uint8Array(saved.audioBytes),
                wordBoundaries: saved.wordBoundaries ?? [],
              });
            }
          } catch {
            // Non-fatal
          }
        })
      );
    },
    [storeMemoryClip]
  );

  const findNextPlayablePosition = useCallback(
    (afterPage: number, afterSentence: number): { pageNumber: number; sentenceIndex: number } | null => {
      const allPages = pagesRef.current;
      const page = allPages.find((pg) => pg.pageNumber === afterPage);
      if (page && afterSentence + 1 < page.sentences.length) {
        return { pageNumber: afterPage, sentenceIndex: afterSentence + 1 };
      }
      if (sleepTimerRef.current === 'page' || !autoAdvanceRef.current) {
        return null;
      }
      let candidatePage = afterPage + 1;
      const maxPage = allPages.reduce((m, pg) => Math.max(m, pg.pageNumber), 0);
      while (candidatePage <= maxPage) {
        const nextPg = allPages.find((pg) => pg.pageNumber === candidatePage);
        if (nextPg && nextPg.sentences.length > 0) {
          return { pageNumber: candidatePage, sentenceIndex: 0 };
        }
        candidatePage += 1;
      }
      return null;
    },
    []
  );

  const startTrackAt = useCallback(
    async (pageNumber: number, sentenceIndex: number, startWordIndex = 0) => {
      const currentRun = ++runIdRef.current;
      cancelVisualTimers();
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      detachAudioHandlers();
      setAudioError(null);

      const page = pagesRef.current.find((pg) => pg.pageNumber === pageNumber);
      if (!page || page.sentences.length === 0) {
        const nextWithText = pagesRef.current.find(
          (pg) => pg.pageNumber > pageNumber && pg.sentences.length > 0
        );
        if (nextWithText && autoAdvanceRef.current) {
          onChangePageRef.current(nextWithText.pageNumber, 'forward');
          await startTrackAt(nextWithText.pageNumber, 0, 0);
          return;
        }
        isPlayingRef.current = false;
        setIsPlaying(false);
        setIsLoadingAudio(false);
        updateMediaSessionPlaybackState('none');
        setAudioError('No readable text found on this page.');
        return;
      }

      const clampedIndex = Math.max(0, Math.min(page.sentences.length - 1, sentenceIndex));
      const sentence = page.sentences[clampedIndex];
      const { clampedWordIdx, spokenText, spokenWords } = getWordOffsetSlice(
        sentence.words,
        sentence.text,
        startWordIndex
      );

      sentenceIdxRef.current = clampedIndex;
      pageNumRef.current = pageNumber;
      setActiveSentenceIndex(clampedIndex);
      setActiveWordIndex(clampedWordIdx);
      onPositionChangeRef.current(pageNumber, clampedIndex);
      updateMediaSessionMetadata(pageNumber);

      const currentVoice = voiceRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      const firstKey = makeCacheKey(currentVoice.voiceKey, spokenText);
      setIsLoadingAudio(!audioCacheRef.current.has(firstKey));

      try {
        const firstClip = await fetchNeuralAudioClip(
          currentVoice.voiceKey,
          spokenText,
          controller.signal,
          clampedWordIdx === 0 ? { pageNumber, sentenceIndex: clampedIndex } : undefined
        );

        if (runIdRef.current !== currentRun || !isPlayingRef.current) return;

        // Pull already-saved offline clips into memory so we stitch a long continuous track
        await warmUpcomingOfflineClips(pageNumber, clampedIndex, currentVoice.voiceKey);
        if (runIdRef.current !== currentRun || !isPlayingRef.current) return;

        setIsLoadingAudio(false);

        const segments: StitchedInputSegment[] = [
          {
            pageNumber,
            sentenceIndex: clampedIndex,
            startWordIndex: clampedWordIdx,
            spokenWords,
            wordBoundaries: firstClip.wordBoundaries,
            audioBytes: firstClip.audioBytes,
          },
        ];

        // Gather all contiguous cached upcoming sentences into ONE continuous MP3 track
        const allowCrossPage = autoAdvanceRef.current && sleepTimerRef.current !== 'page';
        const upcoming = collectUpcomingSentences(
          pagesRef.current,
          pageNumber,
          clampedIndex,
          MAX_STITCH_SEGMENTS - 1,
          allowCrossPage
        );
        for (const target of upcoming) {
          if (sleepTimerRef.current === 'page' && target.pageNumber !== pageNumber) break;
          const cached = audioCacheRef.current.get(makeCacheKey(currentVoice.voiceKey, target.text));
          if (!cached) break;
          const targetPage = pagesRef.current.find((pg) => pg.pageNumber === target.pageNumber);
          const targetSentence = targetPage?.sentences[target.sentenceIndex];
          if (!targetSentence) break;
          segments.push({
            pageNumber: target.pageNumber,
            sentenceIndex: target.sentenceIndex,
            startWordIndex: 0,
            spokenWords: targetSentence.words,
            wordBoundaries: cached.wordBoundaries,
            audioBytes: cached.audioBytes,
          });
        }

        const stitched = stitchMp3Segments(segments);
        const trackUrl = bytesToBlobUrl(stitched.bytes, 'audio/mpeg');
        revokeActiveTrack();

        const track: ActiveTrack = {
          url: trackUrl,
          voiceKey: currentVoice.voiceKey,
          bookId: bookIdRef.current,
          startPageNumber: pageNumber,
          totalDurationMs: stitched.totalDurationMs,
          timeline: stitched.timeline,
          lastReportedPage: pageNumber,
          lastReportedSentence: clampedIndex,
          lastReportedWord: clampedWordIdx,
        };
        activeTrackRef.current = track;

        // Kick off rolling buffer ahead of the END of the stitched track
        const lastEntry = stitched.timeline[stitched.timeline.length - 1];
        prefetchUpcoming(lastEntry.pageNumber, lastEntry.sentenceIndex, currentVoice);

        const audio = getOrCreateAudioElement();
        audio.src = trackUrl;
        audio.playbackRate = rateRef.current;
        audio.preservesPitch = true;

        const syncFromCurrentTime = (fromRaf: boolean) => {
          if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
          const nowMs = audio.currentTime * 1000;
          const entry = findTimelineEntryAtMs(track.timeline, nowMs);
          if (!entry) return;

          if (
            sleepTimerRef.current === 'page' &&
            entry.pageNumber !== track.startPageNumber
          ) {
            isPlayingRef.current = false;
            setIsPlaying(false);
            setActiveWordIndex(-1);
            setSleepTimerState('off');
            setSleepRemainingSeconds(null);
            audio.pause();
            updateMediaSessionPlaybackState('paused');
            return;
          }

          if (
            entry.pageNumber !== track.lastReportedPage ||
            entry.sentenceIndex !== track.lastReportedSentence
          ) {
            const pageChanged = entry.pageNumber !== track.lastReportedPage;
            const direction = entry.pageNumber >= track.lastReportedPage ? 'forward' : 'back';
            track.lastReportedPage = entry.pageNumber;
            track.lastReportedSentence = entry.sentenceIndex;
            sentenceIdxRef.current = entry.sentenceIndex;
            pageNumRef.current = entry.pageNumber;
            setActiveSentenceIndex(entry.sentenceIndex);
            onPositionChangeRef.current(entry.pageNumber, entry.sentenceIndex);
            if (pageChanged) {
              onChangePageRef.current(entry.pageNumber, direction);
              updateMediaSessionMetadata(entry.pageNumber);
            }
            // Keep rolling buffer ahead of the current listening position
            prefetchUpcoming(lastEntry.pageNumber, lastEntry.sentenceIndex, currentVoice);
          }

          // Update highlighted word (high-frequency in foreground; harmless on timeupdate)
          if (entry.alignedBoundaries.length > 0) {
            const syncMs = nowMs + 35;
            let matchedWord = entry.alignedBoundaries[0].wordIndex;
            for (let i = 0; i < entry.alignedBoundaries.length; i++) {
              if (entry.alignedBoundaries[i].offsetMs <= syncMs) {
                matchedWord = entry.alignedBoundaries[i].wordIndex;
              } else {
                break;
              }
            }
            const nextWordIdx = entry.startWordIndex + matchedWord;
            if (nextWordIdx !== track.lastReportedWord) {
              track.lastReportedWord = nextWordIdx;
              setActiveWordIndex(nextWordIdx);
            }
          } else {
            const segDuration = Math.max(1, entry.endMs - entry.startMs);
            const progress = Math.max(0, Math.min(0.999, (nowMs - entry.startMs) / segDuration));
            const nextWordIdx =
              entry.startWordIndex + findWordIndexAtProgress(entry.spokenWords, progress);
            if (nextWordIdx !== track.lastReportedWord) {
              track.lastReportedWord = nextWordIdx;
              setActiveWordIndex(nextWordIdx);
            }
          }

          if (!fromRaf) {
            updateMediaSessionPosition(audio);
          }
        };

        const tickHighlight = () => {
          if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
          syncFromCurrentTime(true);
          if (typeof document === 'undefined' || document.visibilityState === 'visible') {
            rafRef.current = requestAnimationFrame(tickHighlight);
          } else {
            rafRef.current = null;
          }
        };

        // Native timeupdate keeps firing on locked iOS/Android screens even when rAF is paused
        audio.ontimeupdate = () => {
          syncFromCurrentTime(false);
        };

        audio.onended = () => {
          if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
          cancelVisualTimers();
          if (
            sleepTimerRef.current === 'page' &&
            lastEntry.pageNumber === track.startPageNumber
          ) {
            const pageEndCheck = pagesRef.current.find(
              (pg) => pg.pageNumber === lastEntry.pageNumber
            );
            if (!pageEndCheck || lastEntry.sentenceIndex >= pageEndCheck.sentences.length - 1) {
              isPlayingRef.current = false;
              setIsPlaying(false);
              setActiveWordIndex(-1);
              setSleepTimerState('off');
              setSleepRemainingSeconds(null);
              updateMediaSessionPlaybackState('none');
              return;
            }
          }

          const nextPos = findNextPlayablePosition(lastEntry.pageNumber, lastEntry.sentenceIndex);
          if (!nextPos) {
            isPlayingRef.current = false;
            setIsPlaying(false);
            setActiveWordIndex(-1);
            updateMediaSessionPlaybackState('none');
            return;
          }

          if (nextPos.pageNumber !== pageNumRef.current) {
            onChangePageRef.current(nextPos.pageNumber, 'forward');
          }
          // Immediate handoff (no setTimeout) keeps iOS Safari background audio alive
          void startTrackAt(nextPos.pageNumber, nextPos.sentenceIndex, 0);
        };

        audio.onerror = () => {
          if (runIdRef.current !== currentRun) return;
          cancelVisualTimers();
          isPlayingRef.current = false;
          setIsPlaying(false);
          updateMediaSessionPlaybackState('paused');
          setAudioError('Could not play this audio clip. Tap Play to try again.');
        };

        await audio.play();
        if (runIdRef.current === currentRun && isPlayingRef.current) {
          updateMediaSessionPlaybackState('playing');
          updateMediaSessionPosition(audio);
          if (typeof document === 'undefined' || document.visibilityState === 'visible') {
            rafRef.current = requestAnimationFrame(tickHighlight);
          }
        }
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (runIdRef.current !== currentRun) return;
        setIsLoadingAudio(false);
        isPlayingRef.current = false;
        setIsPlaying(false);
        updateMediaSessionPlaybackState('paused');
        setAudioError(
          err instanceof Error
            ? err.message
            : 'Unable to play narration right now. Tap Play to try again.'
        );
      }
    },
    [
      cancelVisualTimers,
      detachAudioHandlers,
      fetchNeuralAudioClip,
      findNextPlayablePosition,
      getOrCreateAudioElement,
      prefetchUpcoming,
      revokeActiveTrack,
      updateMediaSessionMetadata,
      updateMediaSessionPlaybackState,
      updateMediaSessionPosition,
      warmUpcomingOfflineClips,
    ]
  );

  // Restart visual word highlighting smoothly when unlocking the phone
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && isPlayingRef.current && audioElRef.current) {
        const audio = audioElRef.current;
        const track = activeTrackRef.current;
        if (!track) return;
        const currentRun = runIdRef.current;
        cancelVisualTimers();
        const resumeRaf = () => {
          if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
          if (document.visibilityState !== 'visible') {
            rafRef.current = null;
            return;
          }
          const nowMs = audio.currentTime * 1000;
          const entry = findTimelineEntryAtMs(track.timeline, nowMs);
          if (entry && entry.alignedBoundaries.length > 0) {
            const syncMs = nowMs + 35;
            let matchedWord = entry.alignedBoundaries[0].wordIndex;
            for (let i = 0; i < entry.alignedBoundaries.length; i++) {
              if (entry.alignedBoundaries[i].offsetMs <= syncMs) {
                matchedWord = entry.alignedBoundaries[i].wordIndex;
              } else {
                break;
              }
            }
            const nextWordIdx = entry.startWordIndex + matchedWord;
            if (nextWordIdx !== track.lastReportedWord) {
              track.lastReportedWord = nextWordIdx;
              setActiveWordIndex(nextWordIdx);
            }
          }
          rafRef.current = requestAnimationFrame(resumeRaf);
        };
        rafRef.current = requestAnimationFrame(resumeRaf);
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, [cancelVisualTimers]);

  const pause = useCallback(() => {
    cancelVisualTimers();
    isPlayingRef.current = false;
    setIsPlaying(false);
    setIsLoadingAudio(false);
    if (audioElRef.current) {
      audioElRef.current.pause();
    }
    updateMediaSessionPlaybackState('paused');
  }, [cancelVisualTimers, updateMediaSessionPlaybackState]);

  const stop = useCallback(() => {
    runIdRef.current += 1;
    isPlayingRef.current = false;
    setIsPlaying(false);
    setIsLoadingAudio(false);
    stopAllAudio({ preserveTrack: false });
    setActiveWordIndex(-1);
    updateMediaSessionPlaybackState('none');
  }, [stopAllAudio, updateMediaSessionPlaybackState]);

  const playFrom = useCallback(
    (pageNumber: number, sentenceIndex: number, wordIndex = 0) => {
      stopPreview();
      isPlayingRef.current = true;
      setIsPlaying(true);
      setAudioError(null);
      void startTrackAt(pageNumber, sentenceIndex, wordIndex);
    },
    [startTrackAt, stopPreview]
  );

  const togglePlayPause = useCallback(() => {
    if (isPlayingRef.current) {
      pause();
      return;
    }
    stopPreview();
    setAudioError(null);

    // Resume the exact paused stitched track instantly (crucial for Lock Screen Play)
    const audio = audioElRef.current;
    const track = activeTrackRef.current;
    if (
      audio &&
      track &&
      track.bookId === bookIdRef.current &&
      track.voiceKey === voiceRef.current.voiceKey &&
      audio.src &&
      audio.currentTime > 0 &&
      !audio.ended
    ) {
      isPlayingRef.current = true;
      setIsPlaying(true);
      audio.playbackRate = rateRef.current;
      audio
        .play()
        .then(() => {
          updateMediaSessionPlaybackState('playing');
          updateMediaSessionPosition(audio);
          const currentRun = runIdRef.current;
          const resumeRaf = () => {
            if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
            if (document.visibilityState !== 'visible') {
              rafRef.current = null;
              return;
            }
            const nowMs = audio.currentTime * 1000;
            const entry = findTimelineEntryAtMs(track.timeline, nowMs);
            if (entry && entry.alignedBoundaries.length > 0) {
              const syncMs = nowMs + 35;
              let matchedWord = entry.alignedBoundaries[0].wordIndex;
              for (let i = 0; i < entry.alignedBoundaries.length; i++) {
                if (entry.alignedBoundaries[i].offsetMs <= syncMs) {
                  matchedWord = entry.alignedBoundaries[i].wordIndex;
                } else {
                  break;
                }
              }
              const nextWordIdx = entry.startWordIndex + matchedWord;
              if (nextWordIdx !== track.lastReportedWord) {
                track.lastReportedWord = nextWordIdx;
                setActiveWordIndex(nextWordIdx);
              }
            }
            rafRef.current = requestAnimationFrame(resumeRaf);
          };
          rafRef.current = requestAnimationFrame(resumeRaf);
        })
        .catch(() => {
          void startTrackAt(pageNumRef.current, sentenceIdxRef.current, 0);
        });
      return;
    }

    isPlayingRef.current = true;
    setIsPlaying(true);
    void startTrackAt(pageNumRef.current, sentenceIdxRef.current, 0);
  }, [pause, startTrackAt, stopPreview, updateMediaSessionPlaybackState, updateMediaSessionPosition]);

  const skipSentence = useCallback(
    (delta: number) => {
      const allPages = pagesRef.current;
      let p = pageNumRef.current;
      let s = sentenceIdxRef.current + delta;

      const currentPg = allPages.find((pg) => pg.pageNumber === p);
      if (!currentPg) return;

      if (s < 0) {
        if (p > 1) {
          p -= 1;
          const prevPg = allPages.find((pg) => pg.pageNumber === p);
          s = prevPg && prevPg.sentences.length > 0 ? prevPg.sentences.length - 1 : 0;
          onChangePageRef.current(p, 'back');
        } else {
          s = 0;
        }
      } else if (s >= currentPg.sentences.length) {
        if (p < allPages.length) {
          p += 1;
          s = 0;
          onChangePageRef.current(p, 'forward');
        } else {
          s = Math.max(0, currentPg.sentences.length - 1);
        }
      }

      sentenceIdxRef.current = s;
      pageNumRef.current = p;
      setActiveSentenceIndex(s);
      onPositionChangeRef.current(p, s);
      updateMediaSessionMetadata(p);

      // Instant 0ms seek if target sentence lives inside the currently loaded stitched track
      const track = activeTrackRef.current;
      const audio = audioElRef.current;
      if (isPlayingRef.current && track && audio && audio.src) {
        const match = track.timeline.find(
          (entry) => entry.pageNumber === p && entry.sentenceIndex === s
        );
        if (match) {
          track.lastReportedPage = p;
          track.lastReportedSentence = s;
          track.lastReportedWord = match.startWordIndex;
          setActiveWordIndex(match.startWordIndex);
          audio.currentTime = Math.max(0, match.startMs / 1000);
          updateMediaSessionPosition(audio);
          return;
        }
      }

      if (isPlayingRef.current) {
        void startTrackAt(p, s, 0);
      } else {
        setActiveWordIndex(-1);
        revokeActiveTrack();
      }
    },
    [revokeActiveTrack, startTrackAt, updateMediaSessionMetadata, updateMediaSessionPosition]
  );

  // Register iOS Lock Screen & Android Control Center controls (Media Session API)
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const safeSet = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Unsupported action on this browser
      }
    };

    safeSet('play', () => {
      if (!isPlayingRef.current) togglePlayPause();
    });
    safeSet('pause', () => {
      if (isPlayingRef.current) pause();
    });
    safeSet('stop', () => stop());
    safeSet('previoustrack', () => skipSentence(-1));
    safeSet('nexttrack', () => skipSentence(1));
    safeSet('seekbackward', () => skipSentence(-1));
    safeSet('seekforward', () => skipSentence(1));

    return () => {
      safeSet('play', null);
      safeSet('pause', null);
      safeSet('stop', null);
      safeSet('previoustrack', null);
      safeSet('nexttrack', null);
      safeSet('seekbackward', null);
      safeSet('seekforward', null);
    };
  }, [pause, skipSentence, stop, togglePlayPause]);

  // Keep Lock Screen title/author fresh whenever book metadata changes
  useEffect(() => {
    if (isPlayingRef.current) {
      updateMediaSessionMetadata(pageNumRef.current);
    }
  }, [bookTitle, bookAuthor, updateMediaSessionMetadata]);

  const setActiveSentenceSilently = useCallback((sentenceIndex: number, wordIndex = -1) => {
    sentenceIdxRef.current = sentenceIndex;
    setActiveSentenceIndex(sentenceIndex);
    setActiveWordIndex(wordIndex);
  }, []);

  const previewVoice = useCallback(
    async (voiceToPreview: VoiceOption) => {
      if (previewingVoiceId === voiceToPreview.id) {
        stopPreview();
        return;
      }
      if (isPlayingRef.current) pause();
      stopPreview();
      setPreviewingVoiceId(voiceToPreview.id);
      setAudioError(null);

      try {
        const clip = await fetchNeuralAudioClip(
          voiceToPreview.voiceKey,
          voiceToPreview.previewText
        );
        const url = bytesToBlobUrl(clip.audioBytes, 'audio/mpeg');
        previewUrlRef.current = url;
        const audio = new Audio(url);
        audio.playbackRate = rateRef.current;
        audio.preservesPitch = true;
        previewAudioRef.current = audio;
        audio.onended = () => stopPreview();
        audio.onerror = () => stopPreview();
        await audio.play();
      } catch (err: unknown) {
        stopPreview();
        setAudioError(err instanceof Error ? err.message : 'Unable to preview voice.');
      }
    },
    [fetchNeuralAudioClip, pause, previewingVoiceId, stopPreview]
  );

  useEffect(() => {
    if (audioElRef.current) {
      audioElRef.current.playbackRate = playbackRate;
      updateMediaSessionPosition(audioElRef.current);
    }
  }, [playbackRate, updateMediaSessionPosition]);

  const lastVoiceIdRef = useRef(voice.id);
  useEffect(() => {
    if (lastVoiceIdRef.current !== voice.id) {
      lastVoiceIdRef.current = voice.id;
      cancelBufferPump();
      bufferFailedKeysRef.current.clear();
      revokeActiveTrack();
      if (isPlayingRef.current) {
        void startTrackAt(pageNumRef.current, sentenceIdxRef.current, 0);
      }
    }
  }, [voice.id, startTrackAt, cancelBufferPump, revokeActiveTrack]);

  const lastBookIdRef = useRef(bookId);
  useEffect(() => {
    if (lastBookIdRef.current !== bookId) {
      lastBookIdRef.current = bookId;
      cancelBufferPump();
      bufferFailedKeysRef.current.clear();
      revokeActiveTrack();
    }
  }, [bookId, cancelBufferPump, revokeActiveTrack]);

  const setSleepTimer = useCallback((option: SleepTimerOption) => {
    setSleepTimerState(option);
    if (option === '15' || option === '30' || option === '45') {
      setSleepRemainingSeconds(Number(option) * 60);
    } else {
      setSleepRemainingSeconds(null);
    }
  }, []);

  useEffect(() => {
    if (!isPlaying || sleepRemainingSeconds === null) return;
    const id = window.setInterval(() => {
      setSleepRemainingSeconds((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          pause();
          setSleepTimerState('off');
          return null;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [isPlaying, sleepRemainingSeconds, pause]);

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      cancelBufferPump();
      stopAllAudio({ preserveTrack: false });
      stopPreview();
      audioCacheRef.current.clear();
      updateMediaSessionPlaybackState('none');
    };
  }, [cancelBufferPump, stopAllAudio, stopPreview, updateMediaSessionPlaybackState]);

  return {
    isPlaying,
    isLoadingAudio,
    activeSentenceIndex,
    activeWordIndex,
    audioError,
    previewingVoiceId,
    sleepTimer,
    sleepRemainingSeconds,
    togglePlayPause,
    playFrom,
    pause,
    stop,
    skipSentence,
    setActiveSentenceSilently,
    previewVoice,
    stopPreview,
    setSleepTimer,
    clearMemoryAudioCache,
    clearError: () => setAudioError(null),
  };
}
