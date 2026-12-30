import type { BookPage, WordBoundary } from '../types/book';

export interface BufferedSentenceTarget {
  pageNumber: number;
  sentenceIndex: number;
  text: string;
}

export interface NeuralTtsResponsePayload {
  audioBase64: string;
  mimeType: string;
  wordBoundaries: WordBoundary[];
}

export const DEFAULT_BUFFER_AHEAD_COUNT = 40;
export const DEFAULT_RETRY_ATTEMPTS = 3;
// Edge TTS MP3 clips bake ~0.8–1.1s of dead trailing silence after the last word.
// Keep a brief natural breath after the final word boundary before advancing.
export const NATURAL_SENTENCE_TAIL_MS = 180;

export function getSentenceTrimEndMs(
  wordBoundaries: WordBoundary[],
  tailMs: number = NATURAL_SENTENCE_TAIL_MS
): number | null {
  if (wordBoundaries.length === 0) return null;
  let maxEndMs = 0;
  for (const b of wordBoundaries) {
    const endMs = b.offsetMs + Math.max(0, b.durationMs);
    if (endMs > maxEndMs) maxEndMs = endMs;
  }
  if (maxEndMs <= 0) return null;
  return maxEndMs + Math.max(0, tailMs);
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function computeRetryDelayMs(attempt: number): number {
  const schedule = [400, 1000, 2200];
  return schedule[Math.min(Math.max(0, attempt), schedule.length - 1)];
}

export function collectUpcomingSentences(
  pages: BookPage[],
  startPageNumber: number,
  startSentenceIndex: number,
  count: number = DEFAULT_BUFFER_AHEAD_COUNT,
  autoAdvancePage: boolean = true
): BufferedSentenceTarget[] {
  if (count <= 0 || pages.length === 0) return [];
  const targets: BufferedSentenceTarget[] = [];

  let p = startPageNumber;
  let s = startSentenceIndex + 1;
  const maxPageNumber = pages.reduce((max, pg) => Math.max(max, pg.pageNumber), 0);

  while (targets.length < count && p <= maxPageNumber) {
    const page = pages.find((pg) => pg.pageNumber === p);
    if (!page) {
      if (!autoAdvancePage) break;
      p += 1;
      s = 0;
      continue;
    }

    if (s < page.sentences.length) {
      const sentence = page.sentences[s];
      if (sentence && sentence.text.trim()) {
        targets.push({ pageNumber: p, sentenceIndex: s, text: sentence.text });
      }
      s += 1;
    } else {
      if (!autoAdvancePage) break;
      p += 1;
      s = 0;
    }
  }

  return targets;
}

export interface StreamSegmentPayload {
  pageNumber: number;
  sentenceIndex: number;
  startWordIndex: number;
  text: string;
}

export const MAX_STREAM_SEGMENTS = 3000;

/**
 * Collects the starting sentence (sliced from startWordIndex if mid-sentence)
 * followed by all remaining readable sentences across subsequent pages/chapters
 * so the server can stream them as one uninterrupted audio/mpeg track.
 */
export function buildStreamSegments(
  pages: BookPage[],
  startPageNumber: number,
  startSentenceIndex: number,
  startWordIndex = 0,
  autoAdvancePage = true,
  maxSegments = MAX_STREAM_SEGMENTS
): StreamSegmentPayload[] {
  if (maxSegments <= 0 || pages.length === 0) return [];
  const startPage = pages.find((pg) => pg.pageNumber === startPageNumber);
  if (!startPage || startPage.sentences.length === 0) return [];

  const clampedIdx = Math.max(0, Math.min(startPage.sentences.length - 1, startSentenceIndex));
  const firstSentence = startPage.sentences[clampedIdx];
  const clampedWordIdx = Math.max(
    0,
    Math.min(Math.max(0, firstSentence.words.length - 1), startWordIndex)
  );
  const startChar = firstSentence.words[clampedWordIdx]?.start ?? 0;
  const firstText = (clampedWordIdx > 0 ? firstSentence.text.slice(startChar) : firstSentence.text)
    .replace(/\s+/g, ' ')
    .trim();

  const segments: StreamSegmentPayload[] = [];
  if (firstText) {
    segments.push({
      pageNumber: startPageNumber,
      sentenceIndex: clampedIdx,
      startWordIndex: clampedWordIdx,
      text: firstText,
    });
  }

  if (segments.length >= maxSegments) return segments;

  const upcoming = collectUpcomingSentences(
    pages,
    startPageNumber,
    clampedIdx,
    maxSegments - segments.length,
    autoAdvancePage
  );
  for (const target of upcoming) {
    const cleanText = target.text.replace(/\s+/g, ' ').trim();
    if (!cleanText) continue;
    segments.push({
      pageNumber: target.pageNumber,
      sentenceIndex: target.sentenceIndex,
      startWordIndex: 0,
      text: cleanText,
    });
  }

  return segments;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function shouldRetryTtsStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export async function fetchNeuralClipWithRetry({
  voiceKey,
  text,
  signal,
  maxAttempts = DEFAULT_RETRY_ATTEMPTS,
  retryDelayFn = computeRetryDelayMs,
  fetchImpl = fetch,
}: {
  voiceKey: string;
  text: string;
  signal?: AbortSignal;
  maxAttempts?: number;
  retryDelayFn?: (attempt: number) => number;
  fetchImpl?: typeof fetch;
}): Promise<NeuralTtsResponsePayload> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new Error(
        "You're offline. Open Pages to download this chapter while connected for offline listening."
      );
    }

    try {
      const response = await fetchImpl('/api/neural-tts', {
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
          // Keep default error message
        }
        const err = new Error(errMsg);
        if (shouldRetryTtsStatus(response.status) && attempt < maxAttempts - 1) {
          lastError = err;
          await abortableSleep(retryDelayFn(attempt), signal);
          continue;
        }
        throw err;
      }

      const payload = (await response.json()) as {
        audioBase64?: string;
        mimeType?: string;
        wordBoundaries?: WordBoundary[];
      };

      if (!payload.audioBase64) {
        const err = new Error('Voice service returned an empty audio clip.');
        if (attempt < maxAttempts - 1) {
          lastError = err;
          await abortableSleep(retryDelayFn(attempt), signal);
          continue;
        }
        throw err;
      }

      return {
        audioBase64: payload.audioBase64,
        mimeType: payload.mimeType || 'audio/mpeg',
        wordBoundaries: payload.wordBoundaries ?? [],
      };
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      const wrapped =
        err instanceof Error ? err : new Error('Could not reach the voice service right now.');
      lastError = wrapped;
      if (attempt < maxAttempts - 1) {
        await abortableSleep(retryDelayFn(attempt), signal);
        continue;
      }
      throw wrapped;
    }
  }

  throw lastError ?? new Error('Unable to generate narration audio right now.');
}
