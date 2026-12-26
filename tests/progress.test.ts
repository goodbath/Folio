import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { BookPage, BookRecord } from '../src/types/book.ts';
import {
  LEGACY_STARTER_PROGRESS_KEY,
  PROGRESS_STORAGE_KEY,
  applySavedProgressToBooks,
  buildPdfFingerprint,
  clampResumePosition,
  findProgressByFingerprint,
  getActiveBookId,
  readProgressSnapshot,
  removeBookProgressEntry,
  saveBookProgressEntry,
  setActiveBookId,
  type StorageLike,
} from '../src/lib/progressStore.ts';
import {
  buildBookPage,
  findPositionForSelection,
  findWordIndexAtChar,
  findWordIndexAtProgress,
} from '../src/lib/textParser.ts';
import { DEFAULT_VOICE_ID, NEURAL_VOICES, resolveVoice } from '../src/data/voices.ts';
import {
  formatBytes,
  makeOfflineClipKey,
  summarizeOfflinePageStatus,
} from '../src/lib/offlineAudioStore.ts';
import {
  collectUpcomingSentences,
  computeRetryDelayMs,
  fetchNeuralClipWithRetry,
  getSentenceTrimEndMs,
  shouldRetryTtsStatus,
} from '../src/lib/ttsBuffer.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

interface RawFixture {
  id: string;
  title: string;
  author: string;
  source: 'starter' | 'pdf';
  pageCount: number;
  pages: Array<{
    pageNumber: number;
    title: string;
    paragraphs: Array<{ text: string; isHeading?: boolean }>;
  }>;
}

function loadFixtureBook(): { book: BookRecord; pages: BookPage[] } {
  const fixturePath = path.join(__dirname, 'fixtures', 'sample-book.json');
  const raw = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as RawFixture;
  const pages = raw.pages.map((p) => buildBookPage(p.pageNumber, p.paragraphs, p.title));
  const book: BookRecord = {
    id: raw.id,
    title: raw.title,
    author: raw.author,
    source: raw.source,
    pageCount: raw.pageCount,
    currentPage: 1,
    currentSentenceIndex: 0,
    lastReadAt: 1000,
    addedAt: 1000,
    pages,
  };
  return { book, pages };
}

describe('Reading progress persistence', () => {
  it('restores exact page, sentence, word, and scroll offset after reload', () => {
    const storage = new MemoryStorage();
    const { book, pages } = loadFixtureBook();

    saveBookProgressEntry(
      {
        bookId: book.id,
        currentPage: 2,
        currentSentenceIndex: 2,
        currentWordIndex: 5,
        scrollY: 420,
        lastReadAt: 5000,
      },
      storage
    );
    setActiveBookId(book.id, storage);

    // Simulate a fresh reload reading solely from storage
    const restoredBooks = applySavedProgressToBooks([book], storage);
    const resumed = restoredBooks[0];
    const clamped = clampResumePosition(resumed, pages);

    assert.equal(getActiveBookId(storage), book.id);
    assert.equal(clamped.pageNumber, 2);
    assert.equal(clamped.sentenceIndex, 2);
    assert.equal(clamped.wordIndex, 5);
    assert.equal(resumed.lastScrollY, 420);
    assert.equal(resumed.lastReadAt, 5000);
  });

  it('clears active book when returning to library while keeping book progress', () => {
    const storage = new MemoryStorage();
    const { book } = loadFixtureBook();

    saveBookProgressEntry(
      {
        bookId: book.id,
        currentPage: 3,
        currentSentenceIndex: 1,
        currentWordIndex: 2,
        scrollY: 180,
      },
      storage
    );
    setActiveBookId(book.id, storage);
    assert.equal(getActiveBookId(storage), book.id);

    setActiveBookId(null, storage);
    assert.equal(getActiveBookId(storage), null);

    const [restored] = applySavedProgressToBooks([book], storage);
    assert.equal(restored.currentPage, 3);
    assert.equal(restored.currentSentenceIndex, 1);
  });

  it('migrates legacy starter progress safely into the versioned store', () => {
    const storage = new MemoryStorage();
    const { book } = loadFixtureBook();

    storage.setItem(
      LEGACY_STARTER_PROGRESS_KEY,
      JSON.stringify({
        [book.id]: {
          currentPage: 2,
          currentSentenceIndex: 1,
          lastReadAt: 2222,
        },
      })
    );

    const snapshot = readProgressSnapshot(storage);
    assert.equal(snapshot.version, 1);
    assert.equal(snapshot.books[book.id]?.currentPage, 2);
    assert.equal(snapshot.books[book.id]?.currentSentenceIndex, 1);

    // Ensure migrated data is persisted under the current versioned key
    assert.ok(storage.getItem(PROGRESS_STORAGE_KEY));
  });

  it('restores progress when the same PDF is re-imported using fingerprint matching', () => {
    const storage = new MemoryStorage();
    const fp = buildPdfFingerprint('My Research Paper', 12, 245760);

    saveBookProgressEntry(
      {
        bookId: 'pdf-old-id',
        currentPage: 7,
        currentSentenceIndex: 4,
        currentWordIndex: 3,
        scrollY: 640,
        lastReadAt: 9000,
        fingerprint: fp,
      },
      storage
    );

    const match = findProgressByFingerprint(fp, storage);
    assert.ok(match);
    assert.equal(match.currentPage, 7);
    assert.equal(match.currentSentenceIndex, 4);

    const reimported: BookRecord = {
      id: 'pdf-new-id',
      title: 'My Research Paper',
      author: 'Imported PDF',
      source: 'pdf',
      pageCount: 12,
      currentPage: 1,
      currentSentenceIndex: 0,
      lastReadAt: 10000,
      addedAt: 10000,
      fileSizeBytes: 245760,
    };

    const [hydrated] = applySavedProgressToBooks([reimported], storage);
    assert.equal(hydrated.currentPage, 7);
    assert.equal(hydrated.currentSentenceIndex, 4);
    assert.equal(hydrated.currentWordIndex, 3);
  });

  it('clamps out-of-range saved positions cleanly if page count shrinks', () => {
    const { pages } = loadFixtureBook();
    const clamped = clampResumePosition(
      {
        currentPage: 99,
        currentSentenceIndex: 99,
        currentWordIndex: 99,
      },
      pages
    );

    assert.equal(clamped.pageNumber, pages.length);
    const lastPage = pages[pages.length - 1];
    assert.equal(clamped.sentenceIndex, lastPage.sentences.length - 1);
    const lastSentence = lastPage.sentences[clamped.sentenceIndex];
    assert.equal(clamped.wordIndex, lastSentence.words.length - 1);
  });

  it('recovers cleanly from corrupted storage JSON and supports deletion', () => {
    const storage = new MemoryStorage();
    storage.setItem(PROGRESS_STORAGE_KEY, '{broken json');
    const snapshot = readProgressSnapshot(storage);
    assert.equal(snapshot.version, 1);
    assert.deepEqual(snapshot.books, {});

    saveBookProgressEntry(
      {
        bookId: 'temp-pdf',
        currentPage: 2,
        currentSentenceIndex: 0,
        currentWordIndex: -1,
        scrollY: 0,
      },
      storage
    );
    setActiveBookId('temp-pdf', storage);
    removeBookProgressEntry('temp-pdf', storage);

    assert.equal(getActiveBookId(storage), null);
    assert.equal(readProgressSnapshot(storage).books['temp-pdf'], undefined);
  });
});

describe('Sentence & word highlight synchronization', () => {
  it('tokenizes sentences and maps character offsets and audio progress accurately', () => {
    const { pages } = loadFixtureBook();
    const sentence = pages[1].sentences[1];
    assert.ok(sentence.words.length > 8);

    const firstWordIdx = findWordIndexAtChar(sentence.words, 0);
    assert.equal(firstWordIdx, 0);

    const midWord = sentence.words[Math.floor(sentence.words.length / 2)];
    const matchedIdx = findWordIndexAtChar(sentence.words, midWord.start);
    assert.equal(matchedIdx, Math.floor(sentence.words.length / 2));

    assert.equal(findWordIndexAtProgress(sentence.words, 0), 0);
    assert.equal(findWordIndexAtProgress(sentence.words, 0.99), sentence.words.length - 1);
  });

  it('finds exact sentence and word index from any selected text snippet', () => {
    const { pages } = loadFixtureBook();
    const page2 = pages[1];
    const match = findPositionForSelection(page2, 'saves page two and updates');
    assert.ok(match);
    assert.equal(match.sentenceIndex, 1);
    assert.equal(page2.sentences[match.sentenceIndex].words[match.wordIndex].text.toLowerCase(), 'saves');

    const crossSentence = findPositionForSelection(
      page2,
      'its fingerprint restores the last saved checkpoint'
    );
    assert.ok(crossSentence);
    assert.equal(crossSentence.sentenceIndex, 3);
  });
});

describe('Neural voice catalog', () => {
  it('defaults to Natasha (Australian) and maps legacy voice IDs to fast narrators', () => {
    assert.equal(NEURAL_VOICES.length, 8);
    assert.equal(DEFAULT_VOICE_ID, 'neural:en-AU-NatashaNeural');
    assert.equal(resolveVoice(DEFAULT_VOICE_ID).name, 'Natasha');
    assert.equal(resolveVoice('neural:en-AU-WilliamMultilingualNeural').name, 'Oliver');
    assert.equal(resolveVoice('neural:en-US-AndrewMultilingualNeural').name, 'Brian');
    assert.equal(resolveVoice('studio:Kore').name, 'Natasha');
    assert.equal(resolveVoice('device:com.apple.voice.compact.en-AU.Lee').name, 'Natasha');
    assert.equal(resolveVoice('neural:en-GB-OliverNeural').name, 'Oliver');
  });
});

describe('Offline chapter audio helpers', () => {
  it('tracks per-chapter saved counts and formats storage sizes accurately', () => {
    const { book, pages } = loadFixtureBook();
    const page2 = pages[1];
    const voiceKey = 'en-AU-NatashaNeural';
    const partialKeys = new Set([
      makeOfflineClipKey(book.id, page2.pageNumber, voiceKey, 0),
      makeOfflineClipKey(book.id, page2.pageNumber, voiceKey, 1),
    ]);

    const partial = summarizeOfflinePageStatus(book.id, page2, voiceKey, partialKeys);
    assert.equal(partial.saved, 2);
    assert.equal(partial.total, page2.sentences.length);
    assert.equal(partial.complete, false);

    const allKeys = new Set(
      page2.sentences.map((_, idx) =>
        makeOfflineClipKey(book.id, page2.pageNumber, voiceKey, idx)
      )
    );
    const full = summarizeOfflinePageStatus(book.id, page2, voiceKey, allKeys);
    assert.equal(full.complete, true);

    assert.equal(formatBytes(0), '0 KB');
    assert.equal(formatBytes(51200), '50 KB');
    assert.equal(formatBytes(2.4 * 1024 * 1024), '2.4 MB');
    assert.equal(formatBytes(14.8 * 1024 * 1024), '15 MB');
  });
});

describe('Rolling TTS buffer & retry helpers', () => {
  it('collects upcoming sentences seamlessly across page boundaries', () => {
    const { pages } = loadFixtureBook();
    const page1 = pages[0];
    const targets = collectUpcomingSentences(
      pages,
      page1.pageNumber,
      Math.max(0, page1.sentences.length - 2),
      5,
      true
    );

    assert.ok(targets.length >= 2);
    assert.equal(targets[0].pageNumber, 1);
    assert.equal(targets[0].sentenceIndex, page1.sentences.length - 1);
    assert.equal(targets[1].pageNumber, 2);
    assert.equal(targets[1].sentenceIndex, 0);

    const samePageOnly = collectUpcomingSentences(
      pages,
      page1.pageNumber,
      Math.max(0, page1.sentences.length - 2),
      5,
      false
    );
    assert.equal(samePageOnly.length, 1);
  });

  it('retries transient upstream errors and backs off cleanly', async () => {
    assert.equal(shouldRetryTtsStatus(502), true);
    assert.equal(shouldRetryTtsStatus(429), true);
    assert.equal(shouldRetryTtsStatus(400), false);
    assert.ok(computeRetryDelayMs(0) < computeRetryDelayMs(1));
    assert.ok(computeRetryDelayMs(1) < computeRetryDelayMs(2));

    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      if (calls < 3) {
        return new Response(JSON.stringify({ error: 'Temporary drop' }), { status: 502 });
      }
      return new Response(
        JSON.stringify({
          audioBase64: 'AAA=',
          mimeType: 'audio/mpeg',
          wordBoundaries: [{ offsetMs: 0, durationMs: 120, text: 'Hello' }],
        }),
        { status: 200 }
      );
    };

    const result = await fetchNeuralClipWithRetry({
      voiceKey: 'en-AU-NatashaNeural',
      text: 'Hello',
      maxAttempts: 3,
      retryDelayFn: () => 0,
      fetchImpl: mockFetch,
    });

    assert.equal(calls, 3);
    assert.equal(result.audioBase64, 'AAA=');
    assert.equal(result.wordBoundaries.length, 1);
  });

  it('computes natural end trim point from word boundaries to skip trailing silence', () => {
    assert.equal(getSentenceTrimEndMs([]), null);
    assert.equal(
      getSentenceTrimEndMs(
        [
          { offsetMs: 100, durationMs: 250, text: 'Hello' },
          { offsetMs: 400, durationMs: 320, text: 'world' },
        ],
        180
      ),
      900
    );
  });
});
