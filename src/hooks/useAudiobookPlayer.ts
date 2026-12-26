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
  getSentenceTrimEndMs,
} from '../lib/ttsBuffer';

interface UseAudiobookPlayerArgs {
  bookId: string;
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
  url: string;
  wordBoundaries: WordBoundary[];
}

function makeCacheKey(voiceKey: string, text: string): string {
  return `${voiceKey}::${text}`;
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function alignWordBoundaries(
  spokenWords: WordToken[],
  boundaries: WordBoundary[]
): Array<{ offsetMs: number; wordIndex: number }> {
  if (boundaries.length === 0 || spokenWords.length === 0) return [];
  const aligned: Array<{ offsetMs: number; wordIndex: number }> = [];
  let cursor = 0;

  for (const b of boundaries) {
    const target = normalizeToken(b.text);
    if (!target) continue;
    const limit = Math.min(spokenWords.length, cursor + 4);
    for (let i = cursor; i < limit; i++) {
      const candidate = normalizeToken(spokenWords[i].text);
      if (
        candidate &&
        (candidate === target ||
          (target.length >= 2 && candidate.startsWith(target)) ||
          (candidate.length >= 2 && target.startsWith(candidate)))
      ) {
        aligned.push({ offsetMs: b.offsetMs, wordIndex: i });
        cursor = i;
        break;
      }
    }
  }
  return aligned;
}

const MEMORY_CACHE_LIMIT = 150;

function bytesToBlobUrl(bytes: Uint8Array, mimeType: string): string {
  const safeBytes = new Uint8Array(bytes.byteLength);
  safeBytes.set(bytes);
  return URL.createObjectURL(new Blob([safeBytes], { type: mimeType }));
}

function uint8ToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export function useAudiobookPlayer({
  bookId,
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
  const abortRef = useRef<AbortController | null>(null);
  const audioCacheRef = useRef<Map<string, CachedAudioClip>>(new Map());
  const inflightRef = useRef<Map<string, Promise<CachedAudioClip>>>(new Map());
  const bufferAbortRef = useRef<AbortController | null>(null);
  const bufferRunningRef = useRef(false);
  const bufferAnchorRef = useRef<{
    bookId: string;
    pageNumber: number;
    sentenceIndex: number;
    voiceKey: string;
  } | null>(null);
  const bufferFailedKeysRef = useRef<Set<string>>(new Set());

  const cancelVisualTimers = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const stopAllAudio = useCallback(
    (options?: { preserveElement?: boolean }) => {
      cancelVisualTimers();
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      if (audioElRef.current) {
        audioElRef.current.onended = null;
        audioElRef.current.onerror = null;
        if (!options?.preserveElement) {
          audioElRef.current.pause();
          audioElRef.current.removeAttribute('src');
        }
      }
    },
    [cancelVisualTimers]
  );

  const stopPreview = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.onended = null;
      previewAudioRef.current.onerror = null;
      previewAudioRef.current = null;
    }
    setPreviewingVoiceId(null);
  }, []);

  const getOrCreateAudioElement = useCallback((): HTMLAudioElement => {
    if (!audioElRef.current) {
      const el = new Audio();
      el.preload = 'auto';
      el.preservesPitch = true;
      audioElRef.current = el;
    }
    return audioElRef.current;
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
    for (const clip of audioCacheRef.current.values()) {
      URL.revokeObjectURL(clip.url);
    }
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
            const blobUrl = URL.createObjectURL(
              new Blob([saved.audioBytes], { type: saved.mimeType || 'audio/mpeg' })
            );
            const clip: CachedAudioClip = {
              url: blobUrl,
              wordBoundaries: saved.wordBoundaries ?? [],
            };
            audioCacheRef.current.set(key, clip);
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
          url: bytesToBlobUrl(audioBytes, payload.mimeType),
          wordBoundaries: payload.wordBoundaries,
        };

        // Keep memory cache bounded so long books stay light on mobile RAM
        if (audioCacheRef.current.size >= MEMORY_CACHE_LIMIT) {
          const oldestKey = audioCacheRef.current.keys().next().value;
          if (oldestKey) {
            const oldClip = audioCacheRef.current.get(oldestKey);
            if (oldClip) URL.revokeObjectURL(oldClip.url);
            audioCacheRef.current.delete(oldestKey);
          }
        }
        audioCacheRef.current.set(key, clip);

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
    []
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

        if (!nextTarget) {
          // Buffer window is completely filled ahead of the listener
          break;
        }

        const key = makeCacheKey(anchor.voiceKey, nextTarget.text);
        try {
          await fetchNeuralAudioClip(anchor.voiceKey, nextTarget.text, controller.signal, {
            pageNumber: nextTarget.pageNumber,
            sentenceIndex: nextTarget.sentenceIndex,
          });
          bufferFailedKeysRef.current.delete(key);
          // Gentle pacing between background requests to stay smooth on mobile & upstream
          await abortableSleep(120, controller.signal);
        } catch (err: unknown) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            break;
          }
          // Skip temporarily so the pump keeps buffering the following sentences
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

  const speakSentenceRef = useRef<
    ((pageNumber: number, sentenceIndex: number, startWordIndex?: number, seamless?: boolean) => void) | null
  >(null);

  const advanceAfterSentence = useCallback(
    (currentRun: number, pageNumber: number, sentenceIndex: number) => {
      if (runIdRef.current !== currentRun || !isPlayingRef.current) return;

      const allPages = pagesRef.current;
      const page = allPages.find((pg) => pg.pageNumber === pageNumber);
      if (!page) {
        isPlayingRef.current = false;
        setIsPlaying(false);
        return;
      }

      const nextIndex = sentenceIndex + 1;
      if (nextIndex < page.sentences.length) {
        speakSentenceRef.current?.(pageNumber, nextIndex, 0, true);
        return;
      }

      if (sleepTimerRef.current === 'page') {
        isPlayingRef.current = false;
        setIsPlaying(false);
        setActiveWordIndex(-1);
        setSleepTimerState('off');
        setSleepRemainingSeconds(null);
        return;
      }

      if (!autoAdvanceRef.current) {
        isPlayingRef.current = false;
        setIsPlaying(false);
        setActiveWordIndex(-1);
        return;
      }

      let candidatePage = pageNumber + 1;
      while (candidatePage <= allPages.length) {
        const nextPg = allPages.find((pg) => pg.pageNumber === candidatePage);
        if (nextPg && nextPg.sentences.length > 0) {
          onChangePageRef.current(candidatePage, 'forward');
          onPositionChangeRef.current(candidatePage, 0);
          window.setTimeout(() => {
            if (runIdRef.current === currentRun && isPlayingRef.current) {
              speakSentenceRef.current?.(candidatePage, 0, 0, true);
            }
          }, 80);
          return;
        }
        candidatePage += 1;
      }

      isPlayingRef.current = false;
      setIsPlaying(false);
      setActiveWordIndex(-1);
    },
    []
  );

  const speakSentence = useCallback(
    async (pageNumber: number, sentenceIndex: number, startWordIndex = 0, seamless = false) => {
      const currentRun = ++runIdRef.current;
      stopAllAudio({ preserveElement: seamless });
      setAudioError(null);

      const page = pagesRef.current.find((pg) => pg.pageNumber === pageNumber);
      if (!page || page.sentences.length === 0) {
        const nextWithText = pagesRef.current.find(
          (pg) => pg.pageNumber > pageNumber && pg.sentences.length > 0
        );
        if (nextWithText && autoAdvanceRef.current) {
          onChangePageRef.current(nextWithText.pageNumber, 'forward');
          speakSentence(nextWithText.pageNumber, 0);
          return;
        }
        isPlayingRef.current = false;
        setIsPlaying(false);
        setIsLoadingAudio(false);
        setAudioError('No readable text found on this page.');
        return;
      }

      const clampedIndex = Math.max(0, Math.min(page.sentences.length - 1, sentenceIndex));
      const sentence = page.sentences[clampedIndex];
      const clampedWordIdx = Math.max(
        0,
        Math.min(Math.max(0, sentence.words.length - 1), startWordIndex)
      );
      const startChar = sentence.words[clampedWordIdx]?.start ?? 0;
      const spokenText = clampedWordIdx > 0 ? sentence.text.slice(startChar) : sentence.text;
      const spokenWords =
        clampedWordIdx > 0
          ? sentence.words.slice(clampedWordIdx).map((w) => ({
              ...w,
              start: Math.max(0, w.start - startChar),
              end: Math.max(0, w.end - startChar),
            }))
          : sentence.words;

      sentenceIdxRef.current = clampedIndex;
      setActiveSentenceIndex(clampedIndex);
      setActiveWordIndex(clampedWordIdx);
      onPositionChangeRef.current(pageNumber, clampedIndex);

      const currentVoice = voiceRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      const cacheKey = makeCacheKey(currentVoice.voiceKey, spokenText);
      setIsLoadingAudio(!audioCacheRef.current.has(cacheKey));

      try {
        const clip = await fetchNeuralAudioClip(
          currentVoice.voiceKey,
          spokenText,
          controller.signal,
          clampedWordIdx === 0 ? { pageNumber, sentenceIndex: clampedIndex } : undefined
        );

        if (runIdRef.current !== currentRun || !isPlayingRef.current) {
          return;
        }

        setIsLoadingAudio(false);
        prefetchUpcoming(pageNumber, clampedIndex, currentVoice);

        const audio = getOrCreateAudioElement();
        audio.src = clip.url;
        audio.playbackRate = rateRef.current;
        audio.preservesPitch = true;

        const alignedBoundaries =
          clip.wordBoundaries.length > 0
            ? alignWordBoundaries(spokenWords, clip.wordBoundaries)
            : [];
        const trimEndMs = getSentenceTrimEndMs(clip.wordBoundaries);
        let didAdvance = false;

        const finishSentence = () => {
          if (didAdvance || runIdRef.current !== currentRun) return;
          didAdvance = true;
          cancelVisualTimers();
          advanceAfterSentence(currentRun, pageNumber, clampedIndex);
        };

        const tickHighlight = () => {
          if (didAdvance || runIdRef.current !== currentRun || !isPlayingRef.current) return;
          const nowMs = audio.currentTime * 1000;
          if (alignedBoundaries.length > 0) {
            const syncMs = nowMs + 35;
            let matchedWord = alignedBoundaries[0].wordIndex;
            for (let i = 0; i < alignedBoundaries.length; i++) {
              if (alignedBoundaries[i].offsetMs <= syncMs) {
                matchedWord = alignedBoundaries[i].wordIndex;
              } else {
                break;
              }
            }
            setActiveWordIndex(clampedWordIdx + matchedWord);
          } else if (audio.duration > 0 && Number.isFinite(audio.duration)) {
            const progress = Math.min(0.999, audio.currentTime / audio.duration);
            setActiveWordIndex(clampedWordIdx + findWordIndexAtProgress(spokenWords, progress));
          }

          // Skip baked-in trailing silence once the final spoken word finishes
          if (
            trimEndMs !== null &&
            nowMs > 120 &&
            nowMs >= trimEndMs &&
            !(audio.duration > 0 && Number.isFinite(audio.duration) && trimEndMs >= audio.duration * 1000 - 40)
          ) {
            finishSentence();
            return;
          }

          rafRef.current = requestAnimationFrame(tickHighlight);
        };

        audio.onended = finishSentence;

        audio.onerror = () => {
          if (didAdvance || runIdRef.current !== currentRun) return;
          cancelVisualTimers();
          isPlayingRef.current = false;
          setIsPlaying(false);
          setAudioError('Could not play this audio clip. Tap Play to try again.');
        };

        await audio.play();
        if (runIdRef.current === currentRun && isPlayingRef.current) {
          rafRef.current = requestAnimationFrame(tickHighlight);
        }
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        if (runIdRef.current !== currentRun) return;
        setIsLoadingAudio(false);
        isPlayingRef.current = false;
        setIsPlaying(false);
        setAudioError(
          err instanceof Error
            ? err.message
            : 'Unable to play narration right now. Tap Play to try again.'
        );
      }
    },
    [
      advanceAfterSentence,
      cancelVisualTimers,
      fetchNeuralAudioClip,
      getOrCreateAudioElement,
      prefetchUpcoming,
      stopAllAudio,
    ]
  );

  speakSentenceRef.current = speakSentence;

  const pause = useCallback(() => {
    runIdRef.current += 1;
    isPlayingRef.current = false;
    setIsPlaying(false);
    setIsLoadingAudio(false);
    stopAllAudio();
  }, [stopAllAudio]);

  const stop = useCallback(() => {
    pause();
    setActiveWordIndex(-1);
  }, [pause]);

  const playFrom = useCallback(
    (pageNumber: number, sentenceIndex: number, wordIndex = 0) => {
      stopPreview();
      isPlayingRef.current = true;
      setIsPlaying(true);
      setAudioError(null);
      speakSentence(pageNumber, sentenceIndex, wordIndex);
    },
    [speakSentence, stopPreview]
  );

  const togglePlayPause = useCallback(() => {
    if (isPlayingRef.current) {
      pause();
      return;
    }
    stopPreview();
    isPlayingRef.current = true;
    setIsPlaying(true);
    setAudioError(null);
    speakSentence(pageNumRef.current, sentenceIdxRef.current);
  }, [pause, speakSentence, stopPreview]);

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
      setActiveSentenceIndex(s);
      onPositionChangeRef.current(p, s);

      if (isPlayingRef.current) {
        speakSentence(p, s);
      } else {
        setActiveWordIndex(-1);
      }
    },
    [speakSentence]
  );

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
      if (isPlayingRef.current) {
        pause();
      }
      stopPreview();
      setPreviewingVoiceId(voiceToPreview.id);
      setAudioError(null);

      try {
        const clip = await fetchNeuralAudioClip(
          voiceToPreview.voiceKey,
          voiceToPreview.previewText
        );
        const audio = new Audio(clip.url);
        audio.playbackRate = rateRef.current;
        audio.preservesPitch = true;
        previewAudioRef.current = audio;
        audio.onended = () => {
          previewAudioRef.current = null;
          setPreviewingVoiceId(null);
        };
        audio.onerror = () => {
          previewAudioRef.current = null;
          setPreviewingVoiceId(null);
        };
        await audio.play();
      } catch (err: unknown) {
        setPreviewingVoiceId(null);
        setAudioError(err instanceof Error ? err.message : 'Unable to preview voice.');
      }
    },
    [fetchNeuralAudioClip, pause, previewingVoiceId, stopPreview]
  );

  useEffect(() => {
    if (audioElRef.current) {
      audioElRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  const lastVoiceIdRef = useRef(voice.id);
  useEffect(() => {
    if (lastVoiceIdRef.current !== voice.id) {
      lastVoiceIdRef.current = voice.id;
      cancelBufferPump();
      bufferFailedKeysRef.current.clear();
      if (isPlayingRef.current) {
        speakSentence(pageNumRef.current, sentenceIdxRef.current);
      }
    }
  }, [voice.id, speakSentence, cancelBufferPump]);

  const lastBookIdRef = useRef(bookId);
  useEffect(() => {
    if (lastBookIdRef.current !== bookId) {
      lastBookIdRef.current = bookId;
      cancelBufferPump();
      bufferFailedKeysRef.current.clear();
    }
  }, [bookId, cancelBufferPump]);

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
      stopAllAudio();
      stopPreview();
      for (const clip of audioCacheRef.current.values()) {
        URL.revokeObjectURL(clip.url);
      }
      audioCacheRef.current.clear();
    };
  }, [cancelBufferPump, stopAllAudio, stopPreview]);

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
