import { useCallback, useEffect, useRef, useState } from 'react';
import type { BookPage, SleepTimerOption, VoiceOption } from '../types/book';
import { findWordIndexAtChar, findWordIndexAtProgress } from '../lib/textParser';

interface UseAudiobookPlayerArgs {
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
  clearError: () => void;
}

function makeCacheKey(voiceKey: string, text: string): string {
  return `${voiceKey}::${text}`;
}

export function useAudiobookPlayer({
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

  // Latest-value refs so async callbacks never read stale closures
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
  const deviceTimerRef = useRef<number | null>(null);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const audioCacheRef = useRef<Map<string, string>>(new Map());
  const inflightRef = useRef<Map<string, Promise<string>>>(new Map());

  const cancelVisualTimers = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (deviceTimerRef.current !== null) {
      window.clearInterval(deviceTimerRef.current);
      deviceTimerRef.current = null;
    }
  }, []);

  const stopAllAudio = useCallback(() => {
    cancelVisualTimers();
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    if (audioElRef.current) {
      audioElRef.current.onended = null;
      audioElRef.current.onerror = null;
      audioElRef.current.pause();
      audioElRef.current.removeAttribute('src');
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
  }, [cancelVisualTimers]);

  const stopPreview = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.onended = null;
      previewAudioRef.current.onerror = null;
      previewAudioRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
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

  const fetchStudioAudioUrl = useCallback(
    async (voiceKey: string, text: string, signal?: AbortSignal): Promise<string> => {
      const key = makeCacheKey(voiceKey, text);
      const cached = audioCacheRef.current.get(key);
      if (cached) return cached;

      const inflight = inflightRef.current.get(key);
      if (inflight) return inflight;

      const promise = (async () => {
        const response = await fetch('/api/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ voice: voiceKey, text }),
          signal,
        });

        if (!response.ok) {
          let errMsg = 'Could not generate narration audio.';
          try {
            const payload = (await response.json()) as { error?: string };
            if (payload.error) errMsg = payload.error;
          } catch {
            // Keep default message
          }
          throw new Error(errMsg);
        }

        const blob = await response.blob();
        const url = URL.createObjectURL(blob);

        // Keep cache bounded to ~45 clips to stay light on mobile memory
        if (audioCacheRef.current.size >= 45) {
          const oldestKey = audioCacheRef.current.keys().next().value;
          if (oldestKey) {
            const oldUrl = audioCacheRef.current.get(oldestKey);
            if (oldUrl) URL.revokeObjectURL(oldUrl);
            audioCacheRef.current.delete(oldestKey);
          }
        }
        audioCacheRef.current.set(key, url);
        return url;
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

  const prefetchUpcoming = useCallback(
    (pageNumber: number, sentenceIndex: number, voiceOption: VoiceOption) => {
      if (voiceOption.source !== 'studio') return;
      const allPages = pagesRef.current;
      const targets: Array<{ text: string }> = [];

      let p = pageNumber;
      let s = sentenceIndex + 1;

      while (targets.length < 2 && p <= allPages.length) {
        const page = allPages.find((pg) => pg.pageNumber === p);
        if (!page) break;
        if (s < page.sentences.length) {
          targets.push({ text: page.sentences[s].text });
          s += 1;
        } else {
          if (!autoAdvanceRef.current) break;
          p += 1;
          s = 0;
        }
      }

      for (const target of targets) {
        const key = makeCacheKey(voiceOption.voiceKey, target.text);
        if (!audioCacheRef.current.has(key) && !inflightRef.current.has(key)) {
          fetchStudioAudioUrl(voiceOption.voiceKey, target.text).catch(() => {
            // Prefetch errors are retried cleanly when actually playing that sentence
          });
        }
      }
    },
    [fetchStudioAudioUrl]
  );

  const speakSentenceRef = useRef<((pageNumber: number, sentenceIndex: number) => void) | null>(
    null
  );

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
        speakSentenceRef.current?.(pageNumber, nextIndex);
        return;
      }

      // End of current page reached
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

      // Find the next page that has readable text (gracefully skips image-only pages)
      let candidatePage = pageNumber + 1;
      while (candidatePage <= allPages.length) {
        const nextPg = allPages.find((pg) => pg.pageNumber === candidatePage);
        if (nextPg && nextPg.sentences.length > 0) {
          onChangePageRef.current(candidatePage, 'forward');
          onPositionChangeRef.current(candidatePage, 0);
          // Slight natural breath pause between pages
          window.setTimeout(() => {
            if (runIdRef.current === currentRun && isPlayingRef.current) {
              speakSentenceRef.current?.(candidatePage, 0);
            }
          }, 340);
          return;
        }
        candidatePage += 1;
      }

      // Finished entire book
      isPlayingRef.current = false;
      setIsPlaying(false);
      setActiveWordIndex(-1);
    },
    []
  );

  const speakSentence = useCallback(
    async (pageNumber: number, sentenceIndex: number, startWordIndex = 0) => {
      const currentRun = ++runIdRef.current;
      stopAllAudio();
      setAudioError(null);

      const page = pagesRef.current.find((pg) => pg.pageNumber === pageNumber);
      if (!page || page.sentences.length === 0) {
        // Jump forward to next readable page if current is empty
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

      if (currentVoice.source === 'device') {
        setIsLoadingAudio(false);
        if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
          isPlayingRef.current = false;
          setIsPlaying(false);
          setAudioError('Device speech is not supported in this browser.');
          return;
        }

        const utterance = new SpeechSynthesisUtterance(spokenText);
        const systemVoices = window.speechSynthesis.getVoices();
        const match =
          (currentVoice.voiceURI
            ? systemVoices.find((v) => v.voiceURI === currentVoice.voiceURI)
            : undefined) ??
          systemVoices.find((v) => v.name === currentVoice.voiceKey);
        if (match) utterance.voice = match;
        utterance.lang = currentVoice.lang || 'en-US';
        utterance.rate = rateRef.current;
        utterance.pitch = 1.0;

        let receivedBoundary = false;
        const startTime = performance.now();
        // Estimated fallback duration in case iOS voice doesn't dispatch onboundary events
        const estimatedMs = Math.max(
          900,
          (spokenWords.length / (2.55 * rateRef.current)) * 1000
        );

        deviceTimerRef.current = window.setInterval(() => {
          if (runIdRef.current !== currentRun || !isPlayingRef.current || receivedBoundary) {
            return;
          }
          const progress = Math.min(0.98, (performance.now() - startTime) / estimatedMs);
          setActiveWordIndex(clampedWordIdx + findWordIndexAtProgress(spokenWords, progress));
        }, 70);

        utterance.onboundary = (event: SpeechSynthesisEvent) => {
          if (runIdRef.current !== currentRun) return;
          if (event.name === 'word' || typeof event.charIndex === 'number') {
            receivedBoundary = true;
            const relIdx = findWordIndexAtChar(spokenWords, event.charIndex);
            if (relIdx >= 0) setActiveWordIndex(clampedWordIdx + relIdx);
          }
        };

        utterance.onend = () => {
          if (runIdRef.current !== currentRun) return;
          cancelVisualTimers();
          advanceAfterSentence(currentRun, pageNumber, clampedIndex);
        };

        utterance.onerror = (event) => {
          if (runIdRef.current !== currentRun) return;
          cancelVisualTimers();
          if (event.error === 'canceled' || event.error === 'interrupted') return;
          isPlayingRef.current = false;
          setIsPlaying(false);
          setAudioError('Playback was interrupted on this device voice. Tap Play to resume.');
        };

        window.speechSynthesis.speak(utterance);
        return;
      }

      // Natural voice (server-side WAV synthesis with prefetching & smooth word sync)
      const controller = new AbortController();
      abortRef.current = controller;
      const cacheKey = makeCacheKey(currentVoice.voiceKey, spokenText);
      const isCached = audioCacheRef.current.has(cacheKey);
      setIsLoadingAudio(!isCached);

      try {
        const audioUrl = await fetchStudioAudioUrl(
          currentVoice.voiceKey,
          spokenText,
          controller.signal
        );

        if (runIdRef.current !== currentRun || !isPlayingRef.current) {
          return;
        }

        setIsLoadingAudio(false);
        prefetchUpcoming(pageNumber, clampedIndex, currentVoice);

        const audio = getOrCreateAudioElement();
        audio.src = audioUrl;
        audio.playbackRate = rateRef.current;
        audio.preservesPitch = true;

        const tickHighlight = () => {
          if (runIdRef.current !== currentRun || !isPlayingRef.current) return;
          if (audio.duration > 0 && Number.isFinite(audio.duration)) {
            const progress = Math.min(0.999, audio.currentTime / audio.duration);
            setActiveWordIndex(clampedWordIdx + findWordIndexAtProgress(spokenWords, progress));
          }
          rafRef.current = requestAnimationFrame(tickHighlight);
        };

        audio.onended = () => {
          if (runIdRef.current !== currentRun) return;
          cancelVisualTimers();
          advanceAfterSentence(currentRun, pageNumber, clampedIndex);
        };

        audio.onerror = () => {
          if (runIdRef.current !== currentRun) return;
          cancelVisualTimers();
          isPlayingRef.current = false;
          setIsPlaying(false);
          setAudioError('Could not play this audio clip. Retry or switch to a Device voice.');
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
            : 'Unable to play natural narration. Try switching to a Device voice.'
        );
      }
    },
    [
      advanceAfterSentence,
      cancelVisualTimers,
      fetchStudioAudioUrl,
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

      if (voiceToPreview.source === 'device') {
        if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
          setPreviewingVoiceId(null);
          return;
        }
        const utterance = new SpeechSynthesisUtterance(voiceToPreview.previewText);
        const systemVoices = window.speechSynthesis.getVoices();
        const match =
          (voiceToPreview.voiceURI
            ? systemVoices.find((v) => v.voiceURI === voiceToPreview.voiceURI)
            : undefined) ??
          systemVoices.find((v) => v.name === voiceToPreview.voiceKey);
        if (match) utterance.voice = match;
        utterance.rate = rateRef.current;
        utterance.onend = () => setPreviewingVoiceId(null);
        utterance.onerror = () => setPreviewingVoiceId(null);
        window.speechSynthesis.speak(utterance);
        return;
      }

      try {
        const url = await fetchStudioAudioUrl(voiceToPreview.voiceKey, voiceToPreview.previewText);
        const audio = new Audio(url);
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
    [fetchStudioAudioUrl, pause, previewingVoiceId, stopPreview]
  );

  // Sync live playback speed immediately on active natural audio element
  useEffect(() => {
    if (audioElRef.current) {
      audioElRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate]);

  // If the user switches voice mid-playback, restart the active sentence with the new voice seamlessly
  const lastVoiceIdRef = useRef(voice.id);
  useEffect(() => {
    if (lastVoiceIdRef.current !== voice.id) {
      lastVoiceIdRef.current = voice.id;
      if (isPlayingRef.current) {
        speakSentence(pageNumRef.current, sentenceIdxRef.current);
      }
    }
  }, [voice.id, speakSentence]);

  // Sleep timer countdown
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

  // Clean up on unmount
  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      stopAllAudio();
      stopPreview();
      for (const url of audioCacheRef.current.values()) {
        URL.revokeObjectURL(url);
      }
      audioCacheRef.current.clear();
    };
  }, [stopAllAudio, stopPreview]);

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
    clearError: () => setAudioError(null),
  };
}
