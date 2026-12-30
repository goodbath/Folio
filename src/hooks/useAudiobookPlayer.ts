import { useCallback, useEffect, useRef, useState } from 'react';
import type { BookPage, SleepTimerOption, VoiceOption, WordBoundary, WordToken } from '../types/book';
import { findWordIndexAtProgress } from '../lib/textParser';
import { getOfflineClip, saveOfflineClip } from '../lib/offlineAudioStore';
import {
  DEFAULT_BUFFER_AHEAD_COUNT,
  MAX_STREAM_SEGMENTS,
  abortableSleep,
  base64ToUint8Array,
  buildStreamSegments,
  collectUpcomingSentences,
  fetchNeuralClipWithRetry,
} from '../lib/ttsBuffer';
import {
  alignWordBoundaries,
  createSilentMp3Bytes,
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

interface StreamTimelineApiEntry {
  pageNumber: number;
  sentenceIndex: number;
  startWordIndex: number;
  startMs: number;
  endMs: number;
  wordBoundaries: WordBoundary[];
}

interface ActiveStreamState {
  sessionId: string;
  partId: number;
  isHls: boolean;
  bookId: string;
  voiceKey: string;
  startPageNumber: number;
  generation: number;
  totalSegments: number;
  done: boolean;
  timeline: StitchedTimelineEntry[];
  nextSince: number;
  lastReportedPage: number;
  lastReportedSentence: number;
  lastReportedWord: number;
  lastPollAt: number;
  missingPollCount: number;
}

function supportsNativeHls(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const probe = document.createElement('audio');
    return Boolean(
      probe.canPlayType('application/vnd.apple.mpegurl') ||
        probe.canPlayType('application/x-mpegURL')
    );
  } catch {
    return false;
  }
}

const MEMORY_CACHE_LIMIT = 260;
const MAX_STITCH_SEGMENTS = 2000;
const MAX_STITCH_BYTES = 80 * 1024 * 1024;
const OFFLINE_STITCH_LOOKAHEAD = 2000;
const MAX_SILENT_BRIDGE_CYCLES = 15;
const MAX_AUTO_RECONNECT_ATTEMPTS = 4;
const STALL_SPINNER_MS = 1800;
const STALL_RECOVER_MS = 5500;
const TIMELINE_POLL_TIMEOUT_MS = 8000;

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
  const nextPreparedTrackRef = useRef<ActiveTrack | null>(null);
  const silentBridgeUrlRef = useRef<string | null>(null);
  const silentBridgeCountRef = useRef(0);
  const awaitingPosRef = useRef<{ pageNumber: number; sentenceIndex: number } | null>(null);
  const bufferAbortRef = useRef<AbortController | null>(null);
  const bufferRunningRef = useRef(false);
  const bufferAnchorRef = useRef<{
    bookId: string;
    pageNumber: number;
    sentenceIndex: number;
    voiceKey: string;
  } | null>(null);
  const bufferFailedKeysRef = useRef<Set<string>>(new Set());
  const onClipCachedRef = useRef<(() => void) | null>(null);
  const activeStreamRef = useRef<ActiveStreamState | null>(null);
  const streamPollTimerRef = useRef<number | null>(null);
  const streamPollInflightRef = useRef(false);
  const streamPollAbortRef = useRef<AbortController | null>(null);
  const switchingSrcRef = useRef(false);
  const pauseSyncTimerRef = useRef<number | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const watchdogProgressRef = useRef<{
    sourceKey: string;
    lastTime: number;
    lastAdvanceAt: number;
    progressBaseTime: number;
    recovering: boolean;
    pausedSince: number | null;
  }>({
    sourceKey: '',
    lastTime: 0,
    lastAdvanceAt: 0,
    progressBaseTime: 0,
    recovering: false,
    pausedSince: null,
  });
  const startServerStreamRef = useRef<
    | ((
        pageNumber: number,
        sentenceIndex: number,
        startWordIndex: number,
        currentRun: number,
        signal: AbortSignal
      ) => Promise<boolean>)
    | null
  >(null);
  const startTrackAtRef = useRef<
    ((pageNumber: number, sentenceIndex: number, startWordIndex?: number) => Promise<void>) | null
  >(null);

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

  const revokePreparedNextTrack = useCallback(() => {
    if (nextPreparedTrackRef.current) {
      URL.revokeObjectURL(nextPreparedTrackRef.current.url);
      nextPreparedTrackRef.current = null;
    }
  }, []);

  const getSilentBridgeUrl = useCallback((): string => {
    if (!silentBridgeUrlRef.current) {
      silentBridgeUrlRef.current = bytesToBlobUrl(createSilentMp3Bytes(1200), 'audio/mpeg');
    }
    return silentBridgeUrlRef.current;
  }, []);

  const clearPauseSyncTimer = useCallback(() => {
    if (pauseSyncTimerRef.current !== null) {
      window.clearTimeout(pauseSyncTimerRef.current);
      pauseSyncTimerRef.current = null;
    }
  }, []);

  const detachAudioHandlers = useCallback(() => {
    clearPauseSyncTimer();
    if (audioElRef.current) {
      audioElRef.current.onended = null;
      audioElRef.current.onerror = null;
      audioElRef.current.ontimeupdate = null;
      audioElRef.current.onplaying = null;
      audioElRef.current.onwaiting = null;
      audioElRef.current.onstalled = null;
      audioElRef.current.oncanplay = null;
      audioElRef.current.onpause = null;
    }
  }, [clearPauseSyncTimer]);

  const stopStreamPolling = useCallback(() => {
    if (streamPollTimerRef.current !== null) {
      window.clearInterval(streamPollTimerRef.current);
      streamPollTimerRef.current = null;
    }
    if (streamPollAbortRef.current) {
      streamPollAbortRef.current.abort();
      streamPollAbortRef.current = null;
    }
    streamPollInflightRef.current = false;
  }, []);

  const stopActiveServerStream = useCallback(() => {
    stopStreamPolling();
    const existing = activeStreamRef.current;
    activeStreamRef.current = null;
    if (existing) {
      const stopUrl = `/api/tts/stream-session/${existing.sessionId}/stop`;
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        try {
          navigator.sendBeacon(stopUrl);
          return;
        } catch {
          // Fall through to fetch
        }
      }
      void fetch(stopUrl, { method: 'POST', keepalive: true }).catch(() => {
        // Non-fatal cleanup
      });
    }
  }, [stopStreamPolling]);

  const stopAllAudio = useCallback(
    (options?: { preserveTrack?: boolean }) => {
      cancelVisualTimers();
      awaitingPosRef.current = null;
      silentBridgeCountRef.current = 0;
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      if (!options?.preserveTrack) {
        stopActiveServerStream();
      }
      if (audioElRef.current) {
        if (!options?.preserveTrack) {
          detachAudioHandlers();
          audioElRef.current.pause();
          audioElRef.current.removeAttribute('src');
          revokeActiveTrack();
          revokePreparedNextTrack();
        } else {
          audioElRef.current.pause();
        }
      } else if (!options?.preserveTrack) {
        revokeActiveTrack();
        revokePreparedNextTrack();
      }
    },
    [
      cancelVisualTimers,
      detachAudioHandlers,
      revokeActiveTrack,
      revokePreparedNextTrack,
      stopActiveServerStream,
    ]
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
    revokePreparedNextTrack();
    bufferFailedKeysRef.current.clear();
    audioCacheRef.current.clear();
  }, [cancelBufferPump, revokePreparedNextTrack]);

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
          onClipCachedRef.current?.();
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

  // Synchronously stitches contiguous cached sentences starting at (pageNumber, sentenceIndex)
  // into a ready-to-play continuous MP3 track so onended can swap with zero await gaps.
  const buildStitchedTrackSync = useCallback(
    (
      pageNumber: number,
      sentenceIndex: number,
      startWordIndex: number,
      voiceKey: string,
      targetBookId: string
    ): ActiveTrack | null => {
      const page = pagesRef.current.find((pg) => pg.pageNumber === pageNumber);
      if (!page || page.sentences.length === 0) return null;

      const clampedIndex = Math.max(0, Math.min(page.sentences.length - 1, sentenceIndex));
      const firstSentence = page.sentences[clampedIndex];
      const { clampedWordIdx, spokenText, spokenWords } = getWordOffsetSlice(
        firstSentence.words,
        firstSentence.text,
        startWordIndex
      );
      const firstCached = audioCacheRef.current.get(makeCacheKey(voiceKey, spokenText));
      if (!firstCached) return null;

      const segments: StitchedInputSegment[] = [
        {
          pageNumber,
          sentenceIndex: clampedIndex,
          startWordIndex: clampedWordIdx,
          spokenWords,
          wordBoundaries: firstCached.wordBoundaries,
          audioBytes: firstCached.audioBytes,
        },
      ];

      const allowCrossPage = autoAdvanceRef.current && sleepTimerRef.current !== 'page';
      const upcoming = collectUpcomingSentences(
        pagesRef.current,
        pageNumber,
        clampedIndex,
        MAX_STITCH_SEGMENTS - 1,
        allowCrossPage
      );

      let totalBytes = firstCached.audioBytes.byteLength;
      for (const target of upcoming) {
        if (sleepTimerRef.current === 'page' && target.pageNumber !== pageNumber) break;
        const cached = audioCacheRef.current.get(makeCacheKey(voiceKey, target.text));
        if (!cached) break;
        if (totalBytes + cached.audioBytes.byteLength > MAX_STITCH_BYTES) break;
        const targetPage = pagesRef.current.find((pg) => pg.pageNumber === target.pageNumber);
        const targetSentence = targetPage?.sentences[target.sentenceIndex];
        if (!targetSentence) break;
        totalBytes += cached.audioBytes.byteLength;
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
      return {
        url: trackUrl,
        voiceKey,
        bookId: targetBookId,
        startPageNumber: pageNumber,
        totalDurationMs: stitched.totalDurationMs,
        timeline: stitched.timeline,
        lastReportedPage: pageNumber,
        lastReportedSentence: clampedIndex,
        lastReportedWord: clampedWordIdx,
      };
    },
    []
  );

  // Pre-builds the next continuous track ahead of time while the current track plays
  // so chapter-to-chapter handoff happens synchronously inside audio.onended.
  const prepareNextTrackFor = useCallback(
    (afterPage: number, afterSentence: number) => {
      if (!isPlayingRef.current) return;
      const nextPos = findNextPlayablePosition(afterPage, afterSentence);
      if (!nextPos) {
        revokePreparedNextTrack();
        return;
      }

      const voiceKey = voiceRef.current.voiceKey;
      const targetBookId = bookIdRef.current;
      const existing = nextPreparedTrackRef.current;
      const existingMatches =
        existing &&
        existing.bookId === targetBookId &&
        existing.voiceKey === voiceKey &&
        existing.timeline[0]?.pageNumber === nextPos.pageNumber &&
        existing.timeline[0]?.sentenceIndex === nextPos.sentenceIndex;

      // Skip rebuilding if we already have a large prepared track for this exact start position
      if (existingMatches && existing.timeline.length >= Math.min(20, MAX_STITCH_SEGMENTS)) {
        return;
      }

      // Check how many contiguous clips are ready before committing a rebuild
      const firstPage = pagesRef.current.find((pg) => pg.pageNumber === nextPos.pageNumber);
      const firstText = firstPage?.sentences[nextPos.sentenceIndex]?.text;
      if (!firstText || !audioCacheRef.current.has(makeCacheKey(voiceKey, firstText))) {
        return;
      }

      const allowCrossPage = autoAdvanceRef.current && sleepTimerRef.current !== 'page';
      const upcoming = collectUpcomingSentences(
        pagesRef.current,
        nextPos.pageNumber,
        nextPos.sentenceIndex,
        MAX_STITCH_SEGMENTS - 1,
        allowCrossPage
      );
      let readyCount = 1;
      for (const t of upcoming) {
        if (sleepTimerRef.current === 'page' && t.pageNumber !== nextPos.pageNumber) break;
        if (!audioCacheRef.current.has(makeCacheKey(voiceKey, t.text))) break;
        readyCount += 1;
      }

      if (existingMatches && existing.timeline.length >= readyCount) {
        return;
      }

      const built = buildStitchedTrackSync(
        nextPos.pageNumber,
        nextPos.sentenceIndex,
        0,
        voiceKey,
        targetBookId
      );
      if (built) {
        revokePreparedNextTrack();
        nextPreparedTrackRef.current = built;
      }
    },
    [buildStitchedTrackSync, findNextPlayablePosition, revokePreparedNextTrack]
  );

  const attachTrackHandlersRef = useRef<
    ((track: ActiveTrack, currentRun: number, oldUrlToRevoke?: string) => void) | null
  >(null);

  const playSilentKeepAliveBridge = useCallback(
    (nextPos: { pageNumber: number; sentenceIndex: number }, currentRun: number, oldUrlToRevoke?: string) => {
      const audio = getOrCreateAudioElement();
      awaitingPosRef.current = nextPos;
      pageNumRef.current = nextPos.pageNumber;
      sentenceIdxRef.current = nextPos.sentenceIndex;
      silentBridgeCountRef.current += 1;
      setIsLoadingAudio(true);

      if (oldUrlToRevoke) {
        activeTrackRef.current = null;
        window.setTimeout(() => {
          URL.revokeObjectURL(oldUrlToRevoke);
        }, 1200);
      }

      // Immediately start buffering the target sentence and sentences after it
      prefetchUpcoming(nextPos.pageNumber, Math.max(-1, nextPos.sentenceIndex - 1), voiceRef.current);
      const page = pagesRef.current.find((pg) => pg.pageNumber === nextPos.pageNumber);
      const sentence = page?.sentences[nextPos.sentenceIndex];
      if (sentence) {
        void fetchNeuralAudioClip(voiceRef.current.voiceKey, sentence.text, undefined, {
          pageNumber: nextPos.pageNumber,
          sentenceIndex: nextPos.sentenceIndex,
        })
          .then(() => {
            if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
            prepareNextTrackFor(nextPos.pageNumber, nextPos.sentenceIndex - 1);
          })
          .catch(() => {
            // Next bridge cycle will retry cleanly
          });
      }

      audio.ontimeupdate = null;
      audio.onwaiting = null;
      audio.onstalled = null;
      audio.onplaying = null;
      audio.oncanplay = null;
      audio.onpause = null;
      audio.onended = () => {
        if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
        const waiting = awaitingPosRef.current;
        if (!waiting) return;
        const voiceKey = voiceRef.current.voiceKey;
        const readyTrack =
          (nextPreparedTrackRef.current &&
          nextPreparedTrackRef.current.bookId === bookIdRef.current &&
          nextPreparedTrackRef.current.voiceKey === voiceKey &&
          nextPreparedTrackRef.current.timeline[0]?.pageNumber === waiting.pageNumber &&
          nextPreparedTrackRef.current.timeline[0]?.sentenceIndex === waiting.sentenceIndex
            ? nextPreparedTrackRef.current
            : null) ??
          buildStitchedTrackSync(waiting.pageNumber, waiting.sentenceIndex, 0, voiceKey, bookIdRef.current);

        if (readyTrack) {
          if (readyTrack === nextPreparedTrackRef.current) {
            nextPreparedTrackRef.current = null;
          }
          awaitingPosRef.current = null;
          silentBridgeCountRef.current = 0;
          attachTrackHandlersRef.current?.(readyTrack, currentRun);
          return;
        }

        // After 2 brief silent cycles online, retry opening a live continuous server stream
        if (
          silentBridgeCountRef.current % 3 === 2 &&
          (typeof navigator === 'undefined' || navigator.onLine !== false) &&
          startServerStreamRef.current
        ) {
          const controller = new AbortController();
          abortRef.current = controller;
          void startServerStreamRef
            .current(waiting.pageNumber, waiting.sentenceIndex, 0, currentRun, controller.signal)
            .then((started) => {
              if (started) {
                awaitingPosRef.current = null;
                silentBridgeCountRef.current = 0;
              } else if (runIdRef.current === currentRun && isPlayingRef.current) {
                playSilentKeepAliveBridge(waiting, currentRun);
              }
            })
            .catch(() => {
              if (runIdRef.current === currentRun && isPlayingRef.current) {
                playSilentKeepAliveBridge(waiting, currentRun);
              }
            });
          return;
        }

        if (
          silentBridgeCountRef.current >= MAX_SILENT_BRIDGE_CYCLES ||
          (typeof navigator !== 'undefined' && navigator.onLine === false)
        ) {
          awaitingPosRef.current = null;
          silentBridgeCountRef.current = 0;
          isPlayingRef.current = false;
          setIsPlaying(false);
          setIsLoadingAudio(false);
          updateMediaSessionPlaybackState('paused');
          setAudioError(
            typeof navigator !== 'undefined' && navigator.onLine === false
              ? "You're offline. Open Pages to download the next chapter for continuous locked-screen listening."
              : 'Connection interrupted while buffering. Tap Play to continue.'
          );
          return;
        }

        playSilentKeepAliveBridge(waiting, currentRun);
      };
      audio.onerror = () => {
        if (runIdRef.current !== currentRun) return;
        switchingSrcRef.current = false;
        isPlayingRef.current = false;
        setIsPlaying(false);
        setIsLoadingAudio(false);
        updateMediaSessionPlaybackState('paused');
      };

      switchingSrcRef.current = true;
      audio.src = getSilentBridgeUrl();
      audio.playbackRate = 1.0;
      void audio
        .play()
        .then(() => {
          switchingSrcRef.current = false;
        })
        .catch(() => {
          switchingSrcRef.current = false;
          if (runIdRef.current !== currentRun) return;
          isPlayingRef.current = false;
          setIsPlaying(false);
          setIsLoadingAudio(false);
          updateMediaSessionPlaybackState('paused');
        });
    },
    [
      buildStitchedTrackSync,
      fetchNeuralAudioClip,
      getOrCreateAudioElement,
      getSilentBridgeUrl,
      prefetchUpcoming,
      prepareNextTrackFor,
      updateMediaSessionPlaybackState,
    ]
  );

  const attachTrackToAudio = useCallback(
    (track: ActiveTrack, currentRun: number, oldUrlToRevoke?: string) => {
      const prevPageNum = pageNumRef.current;
      activeTrackRef.current = track;
      const firstEntry = track.timeline[0];
      const lastEntry = track.timeline[track.timeline.length - 1];
      const currentVoice = voiceRef.current;

      pageNumRef.current = firstEntry.pageNumber;
      sentenceIdxRef.current = firstEntry.sentenceIndex;
      setActiveSentenceIndex(firstEntry.sentenceIndex);
      setActiveWordIndex(firstEntry.startWordIndex);
      setIsLoadingAudio(false);
      onPositionChangeRef.current(firstEntry.pageNumber, firstEntry.sentenceIndex);
      if (firstEntry.pageNumber !== prevPageNum) {
        onChangePageRef.current(firstEntry.pageNumber, 'forward');
      }
      updateMediaSessionMetadata(firstEntry.pageNumber);

      // Keep rolling buffer moving past the END of this continuous track so the next
      // chapter track is pre-stitched well before this track finishes.
      prefetchUpcoming(lastEntry.pageNumber, lastEntry.sentenceIndex, currentVoice);
      void warmUpcomingOfflineClips(lastEntry.pageNumber, lastEntry.sentenceIndex, currentVoice.voiceKey).then(() => {
        if (runIdRef.current === currentRun && isPlayingRef.current) {
          prepareNextTrackFor(lastEntry.pageNumber, lastEntry.sentenceIndex);
        }
      });

      const audio = getOrCreateAudioElement();
      clearPauseSyncTimer();
      switchingSrcRef.current = true;
      audio.src = track.url;
      audio.playbackRate = rateRef.current;
      audio.preservesPitch = true;
      watchdogProgressRef.current = {
        sourceKey: track.url,
        lastTime: 0,
        lastAdvanceAt: Date.now(),
        progressBaseTime: 0,
        recovering: false,
        pausedSince: null,
      };

      if (oldUrlToRevoke) {
        window.setTimeout(() => {
          URL.revokeObjectURL(oldUrlToRevoke);
        }, 1200);
      }

      const syncFromCurrentTime = (fromRaf: boolean) => {
        if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
        const nowMs = audio.currentTime * 1000;
        const entry = findTimelineEntryAtMs(track.timeline, nowMs);
        if (!entry) return;

        if (sleepTimerRef.current === 'page' && entry.pageNumber !== track.startPageNumber) {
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
          // Continuously keep next track prepared and buffer advancing while locked
          prefetchUpcoming(lastEntry.pageNumber, lastEntry.sentenceIndex, currentVoice);
          prepareNextTrackFor(lastEntry.pageNumber, lastEntry.sentenceIndex);
        }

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

      audio.onplaying = () => {
        if (runIdRef.current !== currentRun || activeTrackRef.current !== track) return;
        switchingSrcRef.current = false;
        clearPauseSyncTimer();
        setIsLoadingAudio(false);
        updateMediaSessionPlaybackState('playing');
      };

      audio.oncanplay = () => {
        if (runIdRef.current !== currentRun || activeTrackRef.current !== track) return;
        setIsLoadingAudio(false);
      };

      audio.onwaiting = () => {
        if (runIdRef.current !== currentRun || activeTrackRef.current !== track) return;
        setIsLoadingAudio(true);
      };

      audio.onstalled = () => {
        if (runIdRef.current !== currentRun || activeTrackRef.current !== track) return;
        setIsLoadingAudio(true);
      };

      audio.onpause = () => {
        if (runIdRef.current !== currentRun || activeTrackRef.current !== track) return;
        if (!isPlayingRef.current || switchingSrcRef.current || audio.ended) return;
        clearPauseSyncTimer();
        pauseSyncTimerRef.current = window.setTimeout(() => {
          if (
            runIdRef.current === currentRun &&
            activeTrackRef.current === track &&
            isPlayingRef.current &&
            !switchingSrcRef.current &&
            audio.paused &&
            !audio.ended
          ) {
            isPlayingRef.current = false;
            setIsPlaying(false);
            setIsLoadingAudio(false);
            updateMediaSessionPlaybackState('paused');
          }
        }, 700);
      };

      // CRITICAL FOR iOS LOCK-SCREEN PLAYBACK:
      // Swap to the next pre-stitched continuous track SYNCHRONOUSLY inside onended
      // with ZERO async/await gaps so Safari never suspends the audio session!
      audio.onended = () => {
        if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
        cancelVisualTimers();

        if (sleepTimerRef.current === 'page' && lastEntry.pageNumber === track.startPageNumber) {
          const pageEndCheck = pagesRef.current.find((pg) => pg.pageNumber === lastEntry.pageNumber);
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

        const voiceKey = voiceRef.current.voiceKey;
        const targetBookId = bookIdRef.current;
        const prepared = nextPreparedTrackRef.current;
        const preparedMatches =
          prepared &&
          prepared.bookId === targetBookId &&
          prepared.voiceKey === voiceKey &&
          prepared.timeline[0]?.pageNumber === nextPos.pageNumber &&
          prepared.timeline[0]?.sentenceIndex === nextPos.sentenceIndex;

        const nextTrack = preparedMatches
          ? prepared
          : buildStitchedTrackSync(nextPos.pageNumber, nextPos.sentenceIndex, 0, voiceKey, targetBookId);

        if (nextTrack) {
          if (preparedMatches) {
            nextPreparedTrackRef.current = null;
          }
          const prevUrl = track.url;
          attachTrackToAudio(nextTrack, currentRun, prevUrl);
          return;
        }

        // Next clip isn't finished downloading yet: play a short silent MP3 bridge
        // synchronously to keep iOS Safari's lock-screen audio session alive while buffering!
        playSilentKeepAliveBridge(nextPos, currentRun, track.url);
      };

      audio.onerror = () => {
        if (runIdRef.current !== currentRun) return;
        switchingSrcRef.current = false;
        clearPauseSyncTimer();
        cancelVisualTimers();
        isPlayingRef.current = false;
        setIsPlaying(false);
        setIsLoadingAudio(false);
        updateMediaSessionPlaybackState('paused');
        setAudioError('Could not play this audio clip. Tap Play to try again.');
      };

      const playPromise = audio.play();
      if (playPromise) {
        playPromise
          .then(() => {
            switchingSrcRef.current = false;
            if (runIdRef.current === currentRun && isPlayingRef.current) {
              setIsLoadingAudio(false);
              updateMediaSessionPlaybackState('playing');
              updateMediaSessionPosition(audio);
              if (typeof document === 'undefined' || document.visibilityState === 'visible') {
                rafRef.current = requestAnimationFrame(tickHighlight);
              }
            }
          })
          .catch((err: unknown) => {
            switchingSrcRef.current = false;
            if (err instanceof DOMException && err.name === 'AbortError') return;
            if (runIdRef.current !== currentRun) return;
            isPlayingRef.current = false;
            setIsPlaying(false);
            setIsLoadingAudio(false);
            updateMediaSessionPlaybackState('paused');
            setAudioError('Tap Play to resume audio playback.');
          });
      }
    },
    [
      buildStitchedTrackSync,
      cancelVisualTimers,
      clearPauseSyncTimer,
      findNextPlayablePosition,
      getOrCreateAudioElement,
      playSilentKeepAliveBridge,
      prefetchUpcoming,
      prepareNextTrackFor,
      updateMediaSessionMetadata,
      updateMediaSessionPlaybackState,
      updateMediaSessionPosition,
      warmUpcomingOfflineClips,
    ]
  );

  attachTrackHandlersRef.current = attachTrackToAudio;

  // Refresh the pre-stitched next track immediately whenever the rolling buffer caches a clip
  // (avoids relying solely on setInterval, which iOS can throttle while locked).
  onClipCachedRef.current = () => {
    if (!isPlayingRef.current) return;
    if (awaitingPosRef.current) {
      prepareNextTrackFor(awaitingPosRef.current.pageNumber, awaitingPosRef.current.sentenceIndex - 1);
      return;
    }
    const track = activeTrackRef.current;
    if (!track || track.timeline.length === 0) return;
    const lastEntry = track.timeline[track.timeline.length - 1];
    prepareNextTrackFor(lastEntry.pageNumber, lastEntry.sentenceIndex);
  };

  // Backup refresh interval for the pre-stitched next track
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (!isPlayingRef.current) return;
      const track = activeTrackRef.current;
      if (!track || track.timeline.length === 0) return;
      const lastEntry = track.timeline[track.timeline.length - 1];
      prepareNextTrackFor(lastEntry.pageNumber, lastEntry.sentenceIndex);
    }, 2000);
    return () => window.clearInterval(interval);
  }, [prepareNextTrackFor]);

  const computeStreamResumePosition = useCallback(
    (
      stream: ActiveStreamState,
      nowMs: number,
      options: { advanceThresholdRatio: number; finishedAll?: boolean }
    ): { pageNumber: number; sentenceIndex: number } | null => {
      const lastEntry = stream.timeline[stream.timeline.length - 1];
      if (options.finishedAll && lastEntry) {
        return findNextPlayablePosition(lastEntry.pageNumber, lastEntry.sentenceIndex);
      }
      const heardEntry = findTimelineEntryAtMs(stream.timeline, nowMs);
      if (heardEntry) {
        const segLen = Math.max(1, heardEntry.endMs - heardEntry.startMs);
        const progress = (nowMs - heardEntry.startMs) / segLen;
        if (progress >= options.advanceThresholdRatio) {
          return (
            findNextPlayablePosition(heardEntry.pageNumber, heardEntry.sentenceIndex) ?? {
              pageNumber: heardEntry.pageNumber,
              sentenceIndex: heardEntry.sentenceIndex,
            }
          );
        }
        return {
          pageNumber: heardEntry.pageNumber,
          sentenceIndex: heardEntry.sentenceIndex,
        };
      }
      return { pageNumber: pageNumRef.current, sentenceIndex: sentenceIdxRef.current };
    },
    [findNextPlayablePosition]
  );

  const pollStreamTimeline = useCallback(
    async (stream: ActiveStreamState) => {
      if (streamPollInflightRef.current || stream.done) return;
      if (activeStreamRef.current !== stream) return;
      streamPollInflightRef.current = true;
      stream.lastPollAt = Date.now();
      const controller = new AbortController();
      streamPollAbortRef.current = controller;
      const timeoutId = window.setTimeout(() => {
        controller.abort();
      }, TIMELINE_POLL_TIMEOUT_MS);
      try {
        const timelineUrl = stream.isHls
          ? `/api/tts/hls/${stream.sessionId}/timeline?since=${stream.nextSince}`
          : `/api/tts/stream/${stream.sessionId}/timeline?part=${stream.partId}&since=${stream.nextSince}`;
        const response = await fetch(timelineUrl, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (activeStreamRef.current !== stream) return;
        if (response.status === 404) {
          stream.missingPollCount += 1;
          if (stream.missingPollCount >= 2) {
            stream.done = true;
            stopStreamPolling();
          }
          return;
        }
        if (!response.ok) return;
        stream.missingPollCount = 0;
        const payload = (await response.json()) as {
          generation?: number;
          done?: boolean;
          totalSegments?: number;
          nextIndex?: number;
          entries?: StreamTimelineApiEntry[];
        };
        if (activeStreamRef.current !== stream) return;
        if (
          typeof payload.generation === 'number' &&
          payload.generation !== stream.generation
        ) {
          stream.generation = payload.generation;
          stream.timeline = [];
          stream.nextSince = 0;
          streamPollInflightRef.current = false;
          void pollStreamTimeline(stream);
          return;
        }
        if (Array.isArray(payload.entries) && payload.entries.length > 0) {
          for (const item of payload.entries) {
            const pg = pagesRef.current.find((p) => p.pageNumber === item.pageNumber);
            const sent = pg?.sentences[item.sentenceIndex];
            const spokenWords = sent
              ? getWordOffsetSlice(sent.words, sent.text, item.startWordIndex).spokenWords
              : [];
            const alignedLocal = alignWordBoundaries(spokenWords, item.wordBoundaries ?? []);
            stream.timeline.push({
              pageNumber: item.pageNumber,
              sentenceIndex: item.sentenceIndex,
              startWordIndex: item.startWordIndex,
              startMs: item.startMs,
              endMs: item.endMs,
              spokenWords,
              alignedBoundaries: alignedLocal.map((w) => ({
                offsetMs: item.startMs + w.offsetMs,
                wordIndex: w.wordIndex,
              })),
            });
          }
          stream.nextSince =
            typeof payload.nextIndex === 'number' ? payload.nextIndex : stream.timeline.length;
        }
        if (payload.done) {
          stream.done = true;
          stopStreamPolling();
        }
      } catch {
        // Non-fatal: audio stream keeps playing uninterrupted in AVPlayer
      } finally {
        window.clearTimeout(timeoutId);
        if (streamPollAbortRef.current === controller) {
          streamPollAbortRef.current = null;
        }
        streamPollInflightRef.current = false;
      }
    },
    [stopStreamPolling]
  );

  const startServerStream = useCallback(
    async (
      pageNumber: number,
      sentenceIndex: number,
      startWordIndex: number,
      currentRun: number,
      signal: AbortSignal
    ): Promise<boolean> => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return false;
      }
      const allowCrossPage = autoAdvanceRef.current && sleepTimerRef.current !== 'page';
      const segments = buildStreamSegments(
        pagesRef.current,
        pageNumber,
        sentenceIndex,
        startWordIndex,
        allowCrossPage,
        MAX_STREAM_SEGMENTS
      );
      if (segments.length === 0) return false;

      const currentVoice = voiceRef.current;
      const useHls = supportsNativeHls();
      let sessionId = '';
      let totalSegments = segments.length;

      try {
        const response = await fetch('/api/tts/stream-session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            voice: currentVoice.voiceKey,
            segments,
            mode: useHls ? 'hls' : 'stream',
          }),
          signal,
        });
        if (!response.ok) return false;
        const payload = (await response.json()) as {
          sessionId?: string;
          totalSegments?: number;
        };
        if (!payload.sessionId) return false;
        sessionId = payload.sessionId;
        totalSegments = payload.totalSegments ?? segments.length;
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') throw err;
        return false;
      }

      if (runIdRef.current !== currentRun || !isPlayingRef.current) {
        void fetch(`/api/tts/stream-session/${sessionId}/stop`, { method: 'POST' }).catch(() => {});
        return true;
      }

      stopActiveServerStream();
      revokeActiveTrack();
      revokePreparedNextTrack();
      cancelBufferPump();

      const stream: ActiveStreamState = {
        sessionId,
        partId: 1,
        isHls: useHls,
        bookId: bookIdRef.current,
        voiceKey: currentVoice.voiceKey,
        startPageNumber: pageNumber,
        generation: 1,
        totalSegments,
        done: false,
        timeline: [],
        nextSince: 0,
        lastReportedPage: pageNumber,
        lastReportedSentence: sentenceIndex,
        lastReportedWord: startWordIndex,
        lastPollAt: 0,
        missingPollCount: 0,
      };
      activeStreamRef.current = stream;

      const audio = getOrCreateAudioElement();
      clearPauseSyncTimer();
      switchingSrcRef.current = true;
      audio.src = useHls
        ? `/api/tts/hls/${sessionId}/index.m3u8`
        : `/api/tts/stream/${sessionId}`;
      audio.playbackRate = rateRef.current;
      audio.preservesPitch = true;
      watchdogProgressRef.current = {
        sourceKey: useHls ? `${sessionId}:hls` : `${sessionId}:p1`,
        lastTime: 0,
        lastAdvanceAt: Date.now(),
        progressBaseTime: 0,
        recovering: false,
        pausedSince: null,
      };

      const syncStreamFromCurrentTime = (fromRaf: boolean) => {
        if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
        if (activeStreamRef.current !== stream) return;
        if (!stream.done && Date.now() - stream.lastPollAt > (fromRaf ? 900 : 1800)) {
          void pollStreamTimeline(stream);
        }
        const nowMs = audio.currentTime * 1000;
        const entry = findTimelineEntryAtMs(stream.timeline, nowMs);
        if (!entry) return;

        if (sleepTimerRef.current === 'page' && entry.pageNumber !== stream.startPageNumber) {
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
          entry.pageNumber !== stream.lastReportedPage ||
          entry.sentenceIndex !== stream.lastReportedSentence
        ) {
          const pageChanged = entry.pageNumber !== stream.lastReportedPage;
          const direction = entry.pageNumber >= stream.lastReportedPage ? 'forward' : 'back';
          stream.lastReportedPage = entry.pageNumber;
          stream.lastReportedSentence = entry.sentenceIndex;
          pageNumRef.current = entry.pageNumber;
          sentenceIdxRef.current = entry.sentenceIndex;
          setActiveSentenceIndex(entry.sentenceIndex);
          onPositionChangeRef.current(entry.pageNumber, entry.sentenceIndex);
          if (pageChanged) {
            onChangePageRef.current(entry.pageNumber, direction);
            updateMediaSessionMetadata(entry.pageNumber);
          }
        }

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
          if (nextWordIdx !== stream.lastReportedWord) {
            stream.lastReportedWord = nextWordIdx;
            setActiveWordIndex(nextWordIdx);
          }
        } else {
          const segDuration = Math.max(1, entry.endMs - entry.startMs);
          const progress = Math.max(0, Math.min(0.999, (nowMs - entry.startMs) / segDuration));
          const nextWordIdx =
            entry.startWordIndex + findWordIndexAtProgress(entry.spokenWords, progress);
          if (nextWordIdx !== stream.lastReportedWord) {
            stream.lastReportedWord = nextWordIdx;
            setActiveWordIndex(nextWordIdx);
          }
        }

        if (!fromRaf) {
          updateMediaSessionPosition(audio);
        }
      };

      const tickStreamHighlight = () => {
        if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
        if (activeStreamRef.current !== stream) return;
        syncStreamFromCurrentTime(true);
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          rafRef.current = requestAnimationFrame(tickStreamHighlight);
        } else {
          rafRef.current = null;
        }
      };

      audio.ontimeupdate = () => {
        syncStreamFromCurrentTime(false);
      };

      audio.onplaying = () => {
        if (runIdRef.current !== currentRun || activeStreamRef.current !== stream) return;
        switchingSrcRef.current = false;
        clearPauseSyncTimer();
        setIsLoadingAudio(false);
        updateMediaSessionPlaybackState('playing');
        void pollStreamTimeline(stream);
      };

      audio.oncanplay = () => {
        if (runIdRef.current !== currentRun || activeStreamRef.current !== stream) return;
        setIsLoadingAudio(false);
      };

      audio.onwaiting = () => {
        if (runIdRef.current !== currentRun || activeStreamRef.current !== stream) return;
        setIsLoadingAudio(true);
      };

      audio.onstalled = () => {
        if (runIdRef.current !== currentRun || activeStreamRef.current !== stream) return;
        setIsLoadingAudio(true);
        if (!stream.done) {
          void pollStreamTimeline(stream);
        }
      };

      audio.onpause = () => {
        if (runIdRef.current !== currentRun || activeStreamRef.current !== stream) return;
        if (!isPlayingRef.current || switchingSrcRef.current || audio.ended) return;
        clearPauseSyncTimer();
        pauseSyncTimerRef.current = window.setTimeout(() => {
          if (
            runIdRef.current === currentRun &&
            activeStreamRef.current === stream &&
            isPlayingRef.current &&
            !switchingSrcRef.current &&
            audio.paused &&
            !audio.ended
          ) {
            isPlayingRef.current = false;
            setIsPlaying(false);
            setIsLoadingAudio(false);
            updateMediaSessionPlaybackState('paused');
          }
        }, 700);
      };

      const reconnectStreamAt = (
        target: { pageNumber: number; sentenceIndex: number },
        allowSilentBridge: boolean
      ) => {
        if (reconnectAttemptsRef.current >= MAX_AUTO_RECONNECT_ATTEMPTS) {
          stopActiveServerStream();
          reconnectAttemptsRef.current = 0;
          isPlayingRef.current = false;
          setIsPlaying(false);
          setIsLoadingAudio(false);
          updateMediaSessionPlaybackState('paused');
          setAudioError('Playback paused after losing the stream. Tap Play to continue.');
          return;
        }
        reconnectAttemptsRef.current += 1;
        setIsLoadingAudio(true);
        pageNumRef.current = target.pageNumber;
        sentenceIdxRef.current = target.sentenceIndex;
        setActiveSentenceIndex(target.sentenceIndex);
        onPositionChangeRef.current(target.pageNumber, target.sentenceIndex);
        stopActiveServerStream();
        const controller = new AbortController();
        abortRef.current = controller;
        void startServerStream(
          target.pageNumber,
          target.sentenceIndex,
          0,
          currentRun,
          controller.signal
        ).then((started) => {
          if (!started && runIdRef.current === currentRun && isPlayingRef.current) {
            if (allowSilentBridge) {
              playSilentKeepAliveBridge(target, currentRun);
            } else {
              isPlayingRef.current = false;
              setIsPlaying(false);
              setIsLoadingAudio(false);
              updateMediaSessionPlaybackState('paused');
              setAudioError('Could not reconnect to the voice stream. Tap Play to try again.');
            }
          }
        });
      };

      const ensureStreamPolling = () => {
        if (streamPollTimerRef.current === null) {
          streamPollTimerRef.current = window.setInterval(() => {
            if (activeStreamRef.current === stream && !stream.done) {
              void pollStreamTimeline(stream);
            }
          }, 950);
        }
      };

      // CRITICAL FOR iOS LOCK-SCREEN PLAYBACK:
      // Swap audio.src to /resume?atMs=...&r=... and call audio.play() SYNCHRONOUSLY inside
      // onended/onerror with ZERO await/fetch() gap so iOS never suspends the audio session,
      // and let the server resolve atMs against its own complete timeline!
      const continueStreamSynchronously = (nowMs: number): boolean => {
        if (stream.isHls) return false;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
        if (stream.missingPollCount >= 2) return false;

        if (nowMs >= 1500) {
          reconnectAttemptsRef.current = 0;
        }
        if (reconnectAttemptsRef.current >= MAX_AUTO_RECONNECT_ATTEMPTS) {
          return false;
        }
        reconnectAttemptsRef.current += 1;

        const atMs = Math.max(0, Math.floor(nowMs));
        const nextPartId = stream.partId + 1;
        stream.partId = nextPartId;
        stream.timeline = [];
        stream.nextSince = 0;
        stream.done = false;
        stream.missingPollCount = 0;
        stream.lastPollAt = 0;

        setIsLoadingAudio(true);
        watchdogProgressRef.current = {
          sourceKey: `${stream.sessionId}:p${nextPartId}`,
          lastTime: 0,
          lastAdvanceAt: Date.now(),
          progressBaseTime: 0,
          recovering: false,
          pausedSince: null,
        };

        switchingSrcRef.current = true;
        audio.src = `/api/tts/stream/${stream.sessionId}/resume?atMs=${atMs}&r=${nextPartId}`;
        audio.playbackRate = rateRef.current;
        audio.preservesPitch = true;
        ensureStreamPolling();

        const playPromise = audio.play();
        if (playPromise) {
          playPromise
            .then(() => {
              switchingSrcRef.current = false;
              if (
                runIdRef.current === currentRun &&
                isPlayingRef.current &&
                activeStreamRef.current === stream
              ) {
                setIsLoadingAudio(false);
                updateMediaSessionPlaybackState('playing');
                updateMediaSessionPosition(audio);
                void pollStreamTimeline(stream);
                if (typeof document === 'undefined' || document.visibilityState === 'visible') {
                  rafRef.current = requestAnimationFrame(tickStreamHighlight);
                }
              }
            })
            .catch((err: unknown) => {
              switchingSrcRef.current = false;
              if (err instanceof DOMException && err.name === 'AbortError') return;
              if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
              const fallbackPos = {
                pageNumber: pageNumRef.current,
                sentenceIndex: sentenceIdxRef.current,
              };
              playSilentKeepAliveBridge(fallbackPos, currentRun);
            });
        }
        return true;
      };

      audio.onended = () => {
        if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
        if (activeStreamRef.current !== stream) return;
        clearPauseSyncTimer();
        cancelVisualTimers();

        const nowMs = audio.currentTime * 1000;
        const lastEntry = stream.timeline[stream.timeline.length - 1];
        const finishedAllBuffered =
          stream.done && (!lastEntry || nowMs >= Math.max(0, lastEntry.endMs - 2500));

        if (finishedAllBuffered) {
          reconnectAttemptsRef.current = 0;
          const nextAfterBatch = lastEntry
            ? findNextPlayablePosition(lastEntry.pageNumber, lastEntry.sentenceIndex)
            : null;
          if (nextAfterBatch && sleepTimerRef.current !== 'page') {
            reconnectStreamAt(nextAfterBatch, true);
            return;
          }
          if (lastEntry) {
            stopActiveServerStream();
            isPlayingRef.current = false;
            setIsPlaying(false);
            setIsLoadingAudio(false);
            setActiveWordIndex(-1);
            updateMediaSessionPlaybackState('none');
            return;
          }
        }

        // Mid-book buffer end (e.g., Render/proxy dropped the chunked HTTP response while locked):
        // continue immediately & synchronously with ZERO async fetch() gap!
        if (sleepTimerRef.current !== 'page' && continueStreamSynchronously(nowMs)) {
          return;
        }

        const resumeFrom = computeStreamResumePosition(stream, nowMs, {
          advanceThresholdRatio: 0.6,
          finishedAll: finishedAllBuffered,
        });

        if (resumeFrom && sleepTimerRef.current !== 'page') {
          reconnectStreamAt(resumeFrom, true);
          return;
        }

        stopActiveServerStream();
        isPlayingRef.current = false;
        setIsPlaying(false);
        setIsLoadingAudio(false);
        setActiveWordIndex(-1);
        updateMediaSessionPlaybackState('none');
      };

      audio.onerror = () => {
        if (runIdRef.current !== currentRun || activeStreamRef.current !== stream) return;
        switchingSrcRef.current = false;
        clearPauseSyncTimer();
        cancelVisualTimers();
        const nowMs = audio.currentTime * 1000;
        if (
          typeof navigator !== 'undefined' &&
          navigator.onLine !== false &&
          sleepTimerRef.current !== 'page' &&
          reconnectAttemptsRef.current < 2 &&
          continueStreamSynchronously(nowMs)
        ) {
          return;
        }
        const retryPos = computeStreamResumePosition(stream, nowMs, {
          advanceThresholdRatio: 0.85,
        }) ?? { pageNumber: pageNumRef.current, sentenceIndex: sentenceIdxRef.current };
        if (typeof navigator !== 'undefined' && navigator.onLine !== false) {
          reconnectStreamAt(retryPos, true);
          return;
        }
        stopActiveServerStream();
        isPlayingRef.current = false;
        setIsPlaying(false);
        setIsLoadingAudio(false);
        updateMediaSessionPlaybackState('paused');
        setAudioError('Could not play this audio stream. Tap Play to try again.');
      };

      stopStreamPolling();
      streamPollTimerRef.current = window.setInterval(() => {
        if (activeStreamRef.current === stream && !stream.done) {
          void pollStreamTimeline(stream);
        }
      }, 950);

      void pollStreamTimeline(stream);

      try {
        await audio.play();
        switchingSrcRef.current = false;
        if (runIdRef.current === currentRun && isPlayingRef.current && activeStreamRef.current === stream) {
          setIsLoadingAudio(false);
          updateMediaSessionPlaybackState('playing');
          updateMediaSessionPosition(audio);
          if (typeof document === 'undefined' || document.visibilityState === 'visible') {
            rafRef.current = requestAnimationFrame(tickStreamHighlight);
          }
        }
        return true;
      } catch (err: unknown) {
        switchingSrcRef.current = false;
        if (err instanceof DOMException && err.name === 'AbortError') return true;
        stopActiveServerStream();
        return false;
      }
    },
    [
      cancelBufferPump,
      cancelVisualTimers,
      clearPauseSyncTimer,
      computeStreamResumePosition,
      findNextPlayablePosition,
      getOrCreateAudioElement,
      playSilentKeepAliveBridge,
      pollStreamTimeline,
      revokeActiveTrack,
      revokePreparedNextTrack,
      stopActiveServerStream,
      stopStreamPolling,
      updateMediaSessionMetadata,
      updateMediaSessionPlaybackState,
      updateMediaSessionPosition,
    ]
  );

  startServerStreamRef.current = startServerStream;

  const startTrackAt = useCallback(
    async (pageNumber: number, sentenceIndex: number, startWordIndex = 0) => {
      const currentRun = ++runIdRef.current;
      cancelVisualTimers();
      awaitingPosRef.current = null;
      silentBridgeCountRef.current = 0;
      stopActiveServerStream();
      revokePreparedNextTrack();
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
      const { clampedWordIdx, spokenText } = getWordOffsetSlice(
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

      const controller = new AbortController();
      abortRef.current = controller;
      setIsLoadingAudio(true);

      // Prefer a single continuous whole-book HTTP audio/mpeg stream when online
      // so iOS/Android locked-screen playback runs uninterrupted chapter after chapter.
      if (typeof navigator === 'undefined' || navigator.onLine !== false) {
        try {
          const streamStarted = await startServerStream(
            pageNumber,
            clampedIndex,
            clampedWordIdx,
            currentRun,
            controller.signal
          );
          if (streamStarted || runIdRef.current !== currentRun || !isPlayingRef.current) {
            return;
          }
        } catch (err: unknown) {
          if (err instanceof DOMException && err.name === 'AbortError') return;
          // Fall through cleanly to offline/stitched playback
        }
      }

      const currentVoice = voiceRef.current;
      const firstKey = makeCacheKey(currentVoice.voiceKey, spokenText);
      setIsLoadingAudio(!audioCacheRef.current.has(firstKey));

      try {
        await fetchNeuralAudioClip(
          currentVoice.voiceKey,
          spokenText,
          controller.signal,
          clampedWordIdx === 0 ? { pageNumber, sentenceIndex: clampedIndex } : undefined
        );
        if (runIdRef.current !== currentRun || !isPlayingRef.current) return;

        // Pull already-saved offline clips into memory so we stitch a huge continuous track immediately
        await warmUpcomingOfflineClips(pageNumber, clampedIndex, currentVoice.voiceKey);
        if (runIdRef.current !== currentRun || !isPlayingRef.current) return;

        const track = buildStitchedTrackSync(
          pageNumber,
          clampedIndex,
          clampedWordIdx,
          currentVoice.voiceKey,
          bookIdRef.current
        );
        if (!track) {
          throw new Error('Could not prepare audio for this page.');
        }

        const prevUrl = activeTrackRef.current?.url;
        activeTrackRef.current = null;
        attachTrackToAudio(track, currentRun, prevUrl);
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
      attachTrackToAudio,
      buildStitchedTrackSync,
      cancelVisualTimers,
      detachAudioHandlers,
      fetchNeuralAudioClip,
      revokePreparedNextTrack,
      startServerStream,
      stopActiveServerStream,
      updateMediaSessionMetadata,
      updateMediaSessionPlaybackState,
      warmUpcomingOfflineClips,
    ]
  );

  startTrackAtRef.current = startTrackAt;

  // Watchdog: detects silent buffer stalls / frozen decoders where AVPlayer stops
  // advancing currentTime without emitting waiting/error/ended (never leaves a fake || button).
  useEffect(() => {
    const interval = window.setInterval(() => {
      if (!isPlayingRef.current) return;
      const audio = audioElRef.current;
      if (!audio) return;
      // Silent keep-alive bridge manages its own cycle timer
      if (awaitingPosRef.current) return;

      const stream = activeStreamRef.current;
      const track = activeTrackRef.current;
      if (!stream && !track) return;

      const sourceKey = stream
        ? stream.isHls
          ? `${stream.sessionId}:hls`
          : `${stream.sessionId}:p${stream.partId}`
        : track!.url;
      const now = Date.now();
      const wd = watchdogProgressRef.current;

      if (wd.sourceKey !== sourceKey) {
        wd.sourceKey = sourceKey;
        wd.lastTime = audio.currentTime;
        wd.lastAdvanceAt = now;
        wd.progressBaseTime = audio.currentTime;
        wd.recovering = false;
        wd.pausedSince = null;
        return;
      }

      if (audio.currentTime > wd.lastTime + 0.05) {
        wd.lastTime = audio.currentTime;
        wd.lastAdvanceAt = now;
        wd.pausedSince = null;
        if (wd.recovering || audio.currentTime - wd.progressBaseTime >= 0.5) {
          wd.recovering = false;
          setIsLoadingAudio(false);
          if (audio.currentTime - wd.progressBaseTime >= 0.5) {
            reconnectAttemptsRef.current = 0;
            wd.progressBaseTime = audio.currentTime;
          }
        }
        return;
      }

      // If audio is paused silently while UI thinks we're playing
      if (audio.paused && !switchingSrcRef.current) {
        if (audio.ended) {
          if (stream && sleepTimerRef.current !== 'page') {
            const nextPos = computeStreamResumePosition(stream, audio.currentTime * 1000, {
              advanceThresholdRatio: 0.6,
              finishedAll: stream.done,
            });
            if (nextPos && startTrackAtRef.current) {
              wd.recovering = true;
              wd.lastAdvanceAt = now;
              void startTrackAtRef.current(nextPos.pageNumber, nextPos.sentenceIndex, 0);
            }
          }
          return;
        }
        if (wd.pausedSince === null) {
          wd.pausedSince = now;
          return;
        }
        if (now - wd.pausedSince >= 2200) {
          wd.pausedSince = null;
          void audio.play().catch(() => {
            if (!isPlayingRef.current) return;
            isPlayingRef.current = false;
            setIsPlaying(false);
            setIsLoadingAudio(false);
            updateMediaSessionPlaybackState('paused');
          });
        }
        return;
      }

      const stalledForMs = now - wd.lastAdvanceAt;
      const recoverThresholdMs = audio.currentTime <= 0.01 ? 11000 : STALL_RECOVER_MS;
      if (stalledForMs >= STALL_SPINNER_MS && !wd.recovering) {
        setIsLoadingAudio(true);
        if (stream && !stream.done) {
          void pollStreamTimeline(stream);
        }
      }

      if (stalledForMs >= recoverThresholdMs && !wd.recovering) {
        switchingSrcRef.current = false;
        if (reconnectAttemptsRef.current >= MAX_AUTO_RECONNECT_ATTEMPTS) {
          stopActiveServerStream();
          reconnectAttemptsRef.current = 0;
          isPlayingRef.current = false;
          setIsPlaying(false);
          setIsLoadingAudio(false);
          updateMediaSessionPlaybackState('paused');
          setAudioError('Playback stalled while loading the next part. Tap Play to continue.');
          return;
        }

        wd.recovering = true;
        wd.lastAdvanceAt = now;
        reconnectAttemptsRef.current += 1;
        setIsLoadingAudio(true);

        const nowMs = audio.currentTime * 1000;
        const resumePos = stream
          ? computeStreamResumePosition(stream, nowMs, { advanceThresholdRatio: 0.6 })
          : track
            ? (() => {
                const entry = findTimelineEntryAtMs(track.timeline, nowMs);
                if (!entry) {
                  return { pageNumber: pageNumRef.current, sentenceIndex: sentenceIdxRef.current };
                }
                const segLen = Math.max(1, entry.endMs - entry.startMs);
                if ((nowMs - entry.startMs) / segLen >= 0.6) {
                  return (
                    findNextPlayablePosition(entry.pageNumber, entry.sentenceIndex) ?? {
                      pageNumber: entry.pageNumber,
                      sentenceIndex: entry.sentenceIndex,
                    }
                  );
                }
                return { pageNumber: entry.pageNumber, sentenceIndex: entry.sentenceIndex };
              })()
            : { pageNumber: pageNumRef.current, sentenceIndex: sentenceIdxRef.current };

        if (resumePos && startTrackAtRef.current) {
          pageNumRef.current = resumePos.pageNumber;
          sentenceIdxRef.current = resumePos.sentenceIndex;
          void startTrackAtRef.current(resumePos.pageNumber, resumePos.sentenceIndex, 0);
        }
      }
    }, 1500);
    return () => window.clearInterval(interval);
  }, [
    computeStreamResumePosition,
    findNextPlayablePosition,
    pollStreamTimeline,
    stopActiveServerStream,
    updateMediaSessionPlaybackState,
  ]);

  // Restart visual word highlighting smoothly when unlocking the phone
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && isPlayingRef.current && audioElRef.current) {
        const audio = audioElRef.current;
        const stream = activeStreamRef.current;
        const track = activeTrackRef.current;
        if (stream) {
          void pollStreamTimeline(stream);
        }
        const timelineSource = stream ? stream.timeline : track?.timeline;
        if (!timelineSource) return;
        const currentRun = runIdRef.current;
        cancelVisualTimers();
        const resumeRaf = () => {
          if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
          if (document.visibilityState !== 'visible') {
            rafRef.current = null;
            return;
          }
          const activeTimeline = activeStreamRef.current
            ? activeStreamRef.current.timeline
            : activeTrackRef.current?.timeline;
          if (!activeTimeline) return;
          const nowMs = audio.currentTime * 1000;
          const entry = findTimelineEntryAtMs(activeTimeline, nowMs);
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
            const targetState = activeStreamRef.current ?? activeTrackRef.current;
            if (targetState && nextWordIdx !== targetState.lastReportedWord) {
              targetState.lastReportedWord = nextWordIdx;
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
  }, [cancelVisualTimers, pollStreamTimeline]);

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
      reconnectAttemptsRef.current = 0;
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
    reconnectAttemptsRef.current = 0;
    setAudioError(null);

    // Resume the exact paused stream or stitched track instantly (crucial for Lock Screen Play)
    const audio = audioElRef.current;
    const stream = activeStreamRef.current;
    const track = activeTrackRef.current;
    const resumable =
      stream && stream.bookId === bookIdRef.current && stream.voiceKey === voiceRef.current.voiceKey
        ? stream
        : track && track.bookId === bookIdRef.current && track.voiceKey === voiceRef.current.voiceKey
          ? track
          : null;
    const lastEntry = resumable?.timeline[resumable.timeline.length - 1];
    const notPastStreamEnd =
      !stream ||
      !stream.done ||
      !lastEntry ||
      (audio ? audio.currentTime * 1000 < Math.max(0, lastEntry.endMs - 800) : false);
    if (
      audio &&
      resumable &&
      audio.src &&
      audio.currentTime > 0 &&
      !audio.ended &&
      audio.readyState >= 2 &&
      notPastStreamEnd
    ) {
      isPlayingRef.current = true;
      setIsPlaying(true);
      audio.playbackRate = rateRef.current;
      watchdogProgressRef.current.lastAdvanceAt = Date.now();
      watchdogProgressRef.current.pausedSince = null;
      watchdogProgressRef.current.recovering = false;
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
            const activeTimeline = activeStreamRef.current
              ? activeStreamRef.current.timeline
              : activeTrackRef.current?.timeline;
            if (!activeTimeline) return;
            const nowMs = audio.currentTime * 1000;
            const entry = findTimelineEntryAtMs(activeTimeline, nowMs);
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
              const targetState = activeStreamRef.current ?? activeTrackRef.current;
              if (targetState && nextWordIdx !== targetState.lastReportedWord) {
                targetState.lastReportedWord = nextWordIdx;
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

      // Instant 0ms seek if target sentence is already loaded inside the active stream or stitched track
      const stream = activeStreamRef.current;
      const track = activeTrackRef.current;
      const activeTimelineSource = stream ?? track;
      const audio = audioElRef.current;
      if (isPlayingRef.current && activeTimelineSource && audio && audio.src) {
        const match = activeTimelineSource.timeline.find(
          (entry) => entry.pageNumber === p && entry.sentenceIndex === s
        );
        if (match) {
          const targetSec = Math.max(0, match.startMs / 1000);
          let canSeek = !stream;
          if (stream && audio.seekable) {
            for (let i = 0; i < audio.seekable.length; i++) {
              if (targetSec >= audio.seekable.start(i) && targetSec <= audio.seekable.end(i)) {
                canSeek = true;
                break;
              }
            }
          }
          if (canSeek) {
            activeTimelineSource.lastReportedPage = p;
            activeTimelineSource.lastReportedSentence = s;
            activeTimelineSource.lastReportedWord = match.startWordIndex;
            setActiveWordIndex(match.startWordIndex);
            audio.currentTime = targetSec;
            updateMediaSessionPosition(audio);
            return;
          }
        }
      }

      if (isPlayingRef.current) {
        void startTrackAt(p, s, 0);
      } else {
        setActiveWordIndex(-1);
        stopActiveServerStream();
        revokeActiveTrack();
        revokePreparedNextTrack();
      }
    },
    [
      revokeActiveTrack,
      revokePreparedNextTrack,
      startTrackAt,
      stopActiveServerStream,
      updateMediaSessionMetadata,
      updateMediaSessionPosition,
    ]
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
      stopActiveServerStream();
      bufferFailedKeysRef.current.clear();
      revokeActiveTrack();
      revokePreparedNextTrack();
      if (isPlayingRef.current) {
        void startTrackAt(pageNumRef.current, sentenceIdxRef.current, 0);
      }
    }
  }, [
    voice.id,
    startTrackAt,
    cancelBufferPump,
    revokeActiveTrack,
    revokePreparedNextTrack,
    stopActiveServerStream,
  ]);

  const lastBookIdRef = useRef(bookId);
  useEffect(() => {
    if (lastBookIdRef.current !== bookId) {
      lastBookIdRef.current = bookId;
      cancelBufferPump();
      stopActiveServerStream();
      bufferFailedKeysRef.current.clear();
      revokeActiveTrack();
      revokePreparedNextTrack();
    }
  }, [bookId, cancelBufferPump, revokeActiveTrack, revokePreparedNextTrack, stopActiveServerStream]);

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
      if (silentBridgeUrlRef.current) {
        URL.revokeObjectURL(silentBridgeUrlRef.current);
        silentBridgeUrlRef.current = null;
      }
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
