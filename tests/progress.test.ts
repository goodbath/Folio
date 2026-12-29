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
  buildStreamSegments,
  collectUpcomingSentences,
  computeRetryDelayMs,
  fetchNeuralClipWithRetry,
  getSentenceTrimEndMs,
  shouldRetryTtsStatus,
} from '../src/lib/ttsBuffer.ts';
import {
  createSilentMp3Bytes,
  findTimelineEntryAtMs,
  parseMp3Frames,
  stitchMp3Segments,
  trimMp3TrailingSilence,
} from '../src/lib/mp3Stitch.ts';
import {
  detectDocumentFormat,
  extractParagraphsFromHtml,
  paginateParagraphs,
  parseEpubBuffer,
  parseMarkdownParagraphs,
  parseRtfParagraphs,
} from '../src/lib/documentEngine.ts';
import {
  repairBookPages,
  repairPdfLigatures,
  stripRunningHeadersAndFooters,
} from '../src/lib/textRepair.ts';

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

  it('builds a full-book stream playlist starting mid-sentence across pages', () => {
    const { pages } = loadFixtureBook();
    const totalSentences = pages.reduce((sum, pg) => sum + pg.sentences.length, 0);
    const full = buildStreamSegments(pages, 1, 0, 2, true, 1500);
    assert.equal(full.length, totalSentences);
    assert.equal(full[0].pageNumber, 1);
    assert.equal(full[0].sentenceIndex, 0);
    assert.equal(full[0].startWordIndex, 2);
    assert.equal(full[full.length - 1].pageNumber, pages[pages.length - 1].pageNumber);

    const capped = buildStreamSegments(pages, 1, 0, 0, true, 3);
    assert.equal(capped.length, 3);

    const singlePage = buildStreamSegments(pages, 1, 0, 0, false, 1500);
    assert.equal(singlePage.length, pages[0].sentences.length);
  });
});

function makeSyntheticEdgeMp3(frameCount: number): Uint8Array {
  // MPEG-2 Layer III, 24 kHz, 48 kbps, mono -> 144 bytes / 24 ms per frame (header: FF F3 64 C4)
  const frameSize = 144;
  const bytes = new Uint8Array(frameCount * frameSize);
  for (let i = 0; i < frameCount; i++) {
    const off = i * frameSize;
    bytes[off] = 0xff;
    bytes[off + 1] = 0xf3;
    bytes[off + 2] = 0x64;
    bytes[off + 3] = 0xc4;
  }
  return bytes;
}

describe('Continuous MP3 stitching for background playback', () => {
  it('parses MPEG-2 Layer III frames and trims dead trailing silence cleanly', () => {
    // 100 frames = 2400 ms; word ends at 1200 ms -> keep ~1380 ms (58 frames = 1392 ms)
    const raw = makeSyntheticEdgeMp3(100);
    const frames = parseMp3Frames(raw);
    assert.equal(frames.length, 100);
    assert.equal(frames[0].length, 144);
    assert.equal(frames[0].durationMs, 24);

    const trimmed = trimMp3TrailingSilence(
      raw,
      [{ offsetMs: 100, durationMs: 1100, text: 'Hello' }],
      180
    );
    assert.equal(trimmed.durationMs, 58 * 24);
    assert.equal(trimmed.bytes.byteLength, 58 * 144);
  });

  it('stitches multiple sentences into one continuous MP3 timeline with shifted word offsets', () => {
    const segA = makeSyntheticEdgeMp3(60); // 1440 ms raw
    const segB = makeSyntheticEdgeMp3(50); // 1200 ms raw

    const result = stitchMp3Segments(
      [
        {
          pageNumber: 1,
          sentenceIndex: 0,
          startWordIndex: 0,
          spokenWords: [{ text: 'First', start: 0, end: 5, weight: 1 }],
          wordBoundaries: [{ offsetMs: 100, durationMs: 400, text: 'First' }],
          audioBytes: segA,
        },
        {
          pageNumber: 1,
          sentenceIndex: 1,
          startWordIndex: 0,
          spokenWords: [{ text: 'Second', start: 0, end: 6, weight: 1 }],
          wordBoundaries: [{ offsetMs: 100, durationMs: 400, text: 'Second' }],
          audioBytes: segB,
        },
      ],
      180
    );

    assert.equal(result.timeline.length, 2);
    assert.equal(result.timeline[0].startMs, 0);
    assert.equal(result.timeline[0].endMs, result.timeline[1].startMs);
    assert.equal(result.totalDurationMs, result.timeline[1].endMs);
    assert.equal(
      result.timeline[1].alignedBoundaries[0].offsetMs,
      result.timeline[1].startMs + 100
    );
    assert.equal(
      findTimelineEntryAtMs(result.timeline, result.timeline[1].startMs + 50)?.sentenceIndex,
      1
    );
  });

  it('generates valid silent MPEG-2 Layer III keep-alive bridge frames', () => {
    const bytes = createSilentMp3Bytes(1200);
    const frames = parseMp3Frames(bytes);
    assert.ok(frames.length >= 50);
    assert.equal(frames.length * 144, bytes.byteLength);
    const durationMs = frames.reduce((sum, frame) => sum + frame.durationMs, 0);
    assert.ok(durationMs >= 1200);
    assert.equal(bytes[0], 0xff);
    assert.equal(bytes[1], 0xf3);
    assert.equal(bytes[2], 0x64);
    assert.equal(bytes[3], 0xc4);
  });
});

describe('Multi-format document import', () => {
  it('detects PDF, EPUB, Word (.docx), TXT, Markdown, HTML, and RTF files accurately', () => {
    assert.equal(detectDocumentFormat('Novel.pdf'), 'pdf');
    assert.equal(detectDocumentFormat('Book.epub'), 'epub');
    assert.equal(detectDocumentFormat('Report.docx'), 'docx');
    assert.equal(detectDocumentFormat('Notes.md'), 'md');
    assert.equal(detectDocumentFormat('Article.html'), 'html');
    assert.equal(detectDocumentFormat('Essay.rtf'), 'rtf');
    assert.equal(detectDocumentFormat('Story.txt'), 'txt');
    assert.equal(detectDocumentFormat('Legacy.doc'), null);
    assert.equal(detectDocumentFormat('Archive.zip'), null);
  });

  it('parses Markdown, HTML, and RTF cleanly without narration artifacts', () => {
    const md = parseMarkdownParagraphs(
      '# Great Story\n\nRead **carefully** with a [link](https://example.com).\n\n```\nignored code\n```'
    );
    assert.equal(md.title, 'Great Story');
    assert.equal(md.paragraphs.length, 2);
    assert.equal(md.paragraphs[1].text, 'Read carefully with a link.');

    const html = extractParagraphsFromHtml(
      '<html><head><title>Web Article</title><style>body{color:red}</style></head><body><h1>Heading</h1><p>First &amp; second.</p><script>bad()</script></body></html>'
    );
    assert.equal(html.title, 'Web Article');
    assert.equal(html.paragraphs.length, 2);
    assert.equal(html.paragraphs[0].isHeading, true);
    assert.equal(html.paragraphs[1].text, 'First & second.');

    const rtf = parseRtfParagraphs(
      '{\\rtf1\\ansi{\\fonttbl{\\f0 Arial;}}Hello world.\\par Second paragraph.\\par}'
    );
    assert.equal(rtf.length, 2);
    assert.equal(rtf[0].text, 'Hello world.');
    assert.equal(rtf[1].text, 'Second paragraph.');
  });

  it('parses a real EPUB archive in spine order with metadata and pagination', async () => {
    const JSZip = (await import('jszip')).default;
    const zip = new JSZip();
    zip.file(
      'META-INF/container.xml',
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
    );
    zip.file(
      'OEBPS/content.opf',
      '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Test EPUB</dc:title><dc:creator>Ada Lovelace</dc:creator></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/><itemref idref="ch2"/></spine></package>'
    );
    zip.file(
      'OEBPS/ch1.xhtml',
      '<html><body><h1>Chapter One</h1><p>The engine began to turn gently.</p></body></html>'
    );
    zip.file(
      'OEBPS/ch2.xhtml',
      '<html><body><h1>Chapter Two</h1><p>Numbers wove themselves into music.</p></body></html>'
    );

    const buf = await zip.generateAsync({ type: 'arraybuffer' });
    const parsed = await parseEpubBuffer(buf, 'test.epub');
    assert.equal(parsed.format, 'epub');
    assert.equal(parsed.title, 'Test EPUB');
    assert.equal(parsed.author, 'Ada Lovelace');
    assert.equal(parsed.pages.length, 2);
    assert.equal(parsed.pages[0].title, 'Chapter One');
    assert.equal(parsed.pages[1].title, 'Chapter Two');
    assert.ok(parsed.pages[0].sentences.length >= 2);

    const split = paginateParagraphs(
      Array.from({ length: 12 }, (_, i) => ({
        text: `Paragraph ${i + 1} `.repeat(35),
        isHeading: false,
      })),
      1,
      200
    );
    assert.ok(split.length >= 2);
  });
});

describe('PDF ligature and drop-cap text repair', () => {
  it('repairs broken PDF ligature glyphs for Th, ft, ff, fi, fl, ffi, and ffl', () => {
    assert.equal(
      repairPdfLigatures('“Sigh... \uE001at’s fine, honey.”'),
      '“Sigh... That’s fine, honey.”'
    );
    assert.equal(repairPdfLigatures('\uE001e novelty is gone.'), 'The novelty is gone.');
    assert.equal(
      repairPdfLigatures('\uFFFD e chocolates'.replace('\uFFFD ', '\uFFFD')),
      'The chocolates'
    );
    assert.equal(
      repairPdfLigatures('keep buying gi\u25AFs and gi\u001B-giving!'),
      'keep buying gifts and gift-giving!'
    );
    assert.equal(
      repairPdfLigatures('a\uE003er le\uE003 o\uE004en di\uE005erent o\uE006ce o\uE006ice e\uE007cient wa\uE008e'),
      'after left often different office office efficient waffle'
    );
    assert.equal(
      repairPdfLigatures('\uFB01rst \uFB02ight o\uFB00er e\uFB03cient wa\uFB04e'),
      'first flight offer efficient waffle'
    );
  });

  it('rejoins orphaned drop-cap paragraphs split across a heading and fixes ligatures on load', () => {
    const brokenPage = buildBookPage(33, [
      { text: 'Mistake #1: Gift Giving', isHeading: true },
      { text: 'e all know the tried-and-true stereotype of the nervous', isHeading: false },
      { text: 'W guy showing up to the first date with flowers.', isHeading: true },
      { text: '\uE001e chocolates may be reserved, buying gi\uE002s all night.', isHeading: false },
    ]);

    const { pages, changed } = repairBookPages([brokenPage]);
    assert.equal(changed, true);
    assert.equal(pages[0].paragraphs.length, 3);
    assert.equal(pages[0].paragraphs[0].isHeading, true);
    assert.equal(pages[0].paragraphs[1].isHeading, false);
    assert.equal(
      pages[0].paragraphs[1].sentences.map((s) => s.text).join(' '),
      'We all know the tried-and-true stereotype of the nervous guy showing up to the first date with flowers.'
    );
    assert.equal(
      pages[0].paragraphs[2].sentences.map((s) => s.text).join(' '),
      'The chocolates may be reserved, buying gifts all night.'
    );
  });

  it('strips running book-title headers, repeated chapter headers, and footer page numbers', () => {
    const samplePages = [
      buildBookPage(1, [
        { text: 'The Dead Bedroom Fix', isHeading: true },
        { text: 'Introduction to the book.', isHeading: false },
      ]),
      buildBookPage(2, [
        { text: 'THE DEAD BEDROOM FIX', isHeading: true },
        { text: 'Mistake #1: Gift Giving', isHeading: true },
        { text: 'First body sentence on page two.', isHeading: false },
        { text: '— 22 —', isHeading: false },
      ]),
      buildBookPage(3, [
        { text: 'THE COMMON MISTAKES', isHeading: true },
        { text: 'You just want everyone to be happy.', isHeading: false },
        { text: '— 35 —', isHeading: false },
      ]),
      buildBookPage(4, [
        { text: 'THE COMMON MISTAKES', isHeading: true },
        { text: 'Second paragraph under the same running header.', isHeading: false },
      ]),
    ];

    const { pages, changed } = stripRunningHeadersAndFooters(samplePages, {
      bookTitle: 'The Dead Bedroom Fix',
    });

    assert.equal(changed, true);
    // Page 1 title is preserved
    assert.equal(pages[0].paragraphs[0].sentences[0].text, 'The Dead Bedroom Fix');
    // Page 2 drops running title and footer page number, keeps real chapter heading
    assert.equal(pages[1].paragraphs[0].sentences[0].text, 'Mistake #1: Gift Giving');
    assert.equal(pages[1].paragraphs.length, 2);
    // Pages 3 and 4 drop repeated ALL-CAPS running header and page number
    assert.equal(pages[2].paragraphs[0].sentences[0].text, 'You just want everyone to be happy.');
    assert.equal(pages[2].paragraphs.length, 1);
    assert.equal(
      pages[3].paragraphs[0].sentences[0].text,
      'Second paragraph under the same running header.'
    );
  });
});
