import type { BookPage, BookRecord } from '../types/book';

export const PROGRESS_STORAGE_KEY = 'folio.reading_progress.v1';
export const LEGACY_STARTER_PROGRESS_KEY = 'folio.starter_progress.v1';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface BookProgressEntry {
  bookId: string;
  currentPage: number; // 1-based
  currentSentenceIndex: number; // 0-based
  currentWordIndex: number; // -1 or 0-based
  scrollY: number;
  lastReadAt: number;
  fingerprint?: string;
}

export interface ReadingProgressSnapshot {
  version: 1;
  activeBookId: string | null;
  books: Record<string, BookProgressEntry>;
}

interface LegacyProgressMap {
  [bookId: string]: {
    currentPage?: number;
    currentSentenceIndex?: number;
    lastReadAt?: number;
  };
}

export function createEmptySnapshot(): ReadingProgressSnapshot {
  return {
    version: 1,
    activeBookId: null,
    books: {},
  };
}

export function buildPdfFingerprint(
  title: string,
  pageCount: number,
  fileSizeBytes?: number
): string {
  const normalizedTitle = title.trim().toLowerCase().replace(/\s+/g, ' ');
  return `pdf::${normalizedTitle}::${pageCount}::${fileSizeBytes ?? 0}`;
}

function toSafeInt(value: unknown, fallback: number, min: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

export function normalizeProgressSnapshot(raw: unknown): ReadingProgressSnapshot {
  if (!raw || typeof raw !== 'object') {
    return createEmptySnapshot();
  }

  const candidate = raw as Partial<ReadingProgressSnapshot>;
  const books: Record<string, BookProgressEntry> = {};

  if (candidate.books && typeof candidate.books === 'object') {
    for (const [id, entry] of Object.entries(candidate.books)) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Partial<BookProgressEntry>;
      const bookId = typeof item.bookId === 'string' && item.bookId ? item.bookId : id;
      books[bookId] = {
        bookId,
        currentPage: toSafeInt(item.currentPage, 1, 1),
        currentSentenceIndex: toSafeInt(item.currentSentenceIndex, 0, 0),
        currentWordIndex:
          typeof item.currentWordIndex === 'number' && Number.isFinite(item.currentWordIndex)
            ? Math.max(-1, Math.floor(item.currentWordIndex))
            : -1,
        scrollY: toSafeInt(item.scrollY, 0, 0),
        lastReadAt: toSafeInt(item.lastReadAt, 0, 0),
        fingerprint: typeof item.fingerprint === 'string' ? item.fingerprint : undefined,
      };
    }
  }

  const activeBookId =
    typeof candidate.activeBookId === 'string' && candidate.activeBookId.length > 0
      ? candidate.activeBookId
      : null;

  return {
    version: 1,
    activeBookId,
    books,
  };
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Ignore restricted storage environments
  }
  return null;
}

export function readProgressSnapshot(
  storage: StorageLike | null = getDefaultStorage()
): ReadingProgressSnapshot {
  if (!storage) return createEmptySnapshot();

  let snapshot = createEmptySnapshot();

  try {
    const raw = storage.getItem(PROGRESS_STORAGE_KEY);
    if (raw) {
      snapshot = normalizeProgressSnapshot(JSON.parse(raw));
    }
  } catch {
    snapshot = createEmptySnapshot();
  }

  // Safely migrate legacy starter progress entries if not already present
  try {
    const legacyRaw = storage.getItem(LEGACY_STARTER_PROGRESS_KEY);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw) as LegacyProgressMap;
      if (legacy && typeof legacy === 'object') {
        let migrated = false;
        for (const [bookId, entry] of Object.entries(legacy)) {
          if (!entry || typeof entry !== 'object') continue;
          const existing = snapshot.books[bookId];
          const legacyTime = toSafeInt(entry.lastReadAt, 0, 0);
          if (!existing || legacyTime > existing.lastReadAt) {
            snapshot.books[bookId] = {
              bookId,
              currentPage: toSafeInt(entry.currentPage, 1, 1),
              currentSentenceIndex: toSafeInt(entry.currentSentenceIndex, 0, 0),
              currentWordIndex: existing?.currentWordIndex ?? -1,
              scrollY: existing?.scrollY ?? 0,
              lastReadAt: legacyTime,
            };
            migrated = true;
          }
        }
        if (migrated) {
          writeProgressSnapshot(snapshot, storage);
        }
      }
    }
  } catch {
    // Non-fatal migration error
  }

  return snapshot;
}

export function writeProgressSnapshot(
  snapshot: ReadingProgressSnapshot,
  storage: StorageLike | null = getDefaultStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignore storage quota errors
  }
}

export function saveBookProgressEntry(
  entry: Omit<BookProgressEntry, 'lastReadAt'> & { lastReadAt?: number },
  storage: StorageLike | null = getDefaultStorage()
): BookProgressEntry {
  const snapshot = readProgressSnapshot(storage);
  const saved: BookProgressEntry = {
    bookId: entry.bookId,
    currentPage: toSafeInt(entry.currentPage, 1, 1),
    currentSentenceIndex: toSafeInt(entry.currentSentenceIndex, 0, 0),
    currentWordIndex:
      typeof entry.currentWordIndex === 'number' && Number.isFinite(entry.currentWordIndex)
        ? Math.max(-1, Math.floor(entry.currentWordIndex))
        : -1,
    scrollY: toSafeInt(entry.scrollY, 0, 0),
    lastReadAt: entry.lastReadAt ?? Date.now(),
    fingerprint: entry.fingerprint,
  };
  snapshot.books[saved.bookId] = saved;
  writeProgressSnapshot(snapshot, storage);
  return saved;
}

export function removeBookProgressEntry(
  bookId: string,
  storage: StorageLike | null = getDefaultStorage()
): void {
  const snapshot = readProgressSnapshot(storage);
  if (snapshot.books[bookId]) {
    delete snapshot.books[bookId];
  }
  if (snapshot.activeBookId === bookId) {
    snapshot.activeBookId = null;
  }
  writeProgressSnapshot(snapshot, storage);
}

export function setActiveBookId(
  bookId: string | null,
  storage: StorageLike | null = getDefaultStorage()
): void {
  const snapshot = readProgressSnapshot(storage);
  snapshot.activeBookId = bookId;
  writeProgressSnapshot(snapshot, storage);
}

export function getActiveBookId(
  storage: StorageLike | null = getDefaultStorage()
): string | null {
  return readProgressSnapshot(storage).activeBookId;
}

export function findProgressByFingerprint(
  fingerprint: string,
  storage: StorageLike | null = getDefaultStorage()
): BookProgressEntry | null {
  if (!fingerprint) return null;
  const snapshot = readProgressSnapshot(storage);
  let best: BookProgressEntry | null = null;
  for (const entry of Object.values(snapshot.books)) {
    if (entry.fingerprint === fingerprint) {
      if (!best || entry.lastReadAt > best.lastReadAt) {
        best = entry;
      }
    }
  }
  return best;
}

export function applySavedProgressToBooks(
  books: BookRecord[],
  storage: StorageLike | null = getDefaultStorage()
): BookRecord[] {
  const snapshot = readProgressSnapshot(storage);
  return books.map((book) => {
    let saved: BookProgressEntry | undefined = snapshot.books[book.id];
    if (!saved && book.source === 'pdf') {
      const fp = buildPdfFingerprint(book.title, book.pageCount, book.fileSizeBytes);
      saved = findProgressByFingerprint(fp, storage) ?? undefined;
    }
    if (!saved) return book;

    const maxPage = Math.max(1, book.pageCount);
    return {
      ...book,
      currentPage: Math.max(1, Math.min(maxPage, saved.currentPage)),
      currentSentenceIndex: Math.max(0, saved.currentSentenceIndex),
      currentWordIndex: saved.currentWordIndex,
      lastScrollY: saved.scrollY,
      lastReadAt: saved.lastReadAt > 0 ? saved.lastReadAt : book.lastReadAt,
    };
  });
}

export function clampResumePosition(
  book: Pick<BookRecord, 'currentPage' | 'currentSentenceIndex' | 'currentWordIndex'>,
  pages: BookPage[]
): { pageNumber: number; sentenceIndex: number; wordIndex: number } {
  if (pages.length === 0) {
    return { pageNumber: 1, sentenceIndex: 0, wordIndex: -1 };
  }
  const pageNumber = Math.max(1, Math.min(pages.length, Math.floor(book.currentPage) || 1));
  const page = pages.find((p) => p.pageNumber === pageNumber) ?? pages[0];
  const maxSentence = Math.max(0, page.sentences.length - 1);
  const sentenceIndex =
    page.sentences.length > 0
      ? Math.max(0, Math.min(maxSentence, Math.floor(book.currentSentenceIndex) || 0))
      : 0;
  const activeSentence = page.sentences[sentenceIndex];
  const rawWord =
    typeof book.currentWordIndex === 'number' && Number.isFinite(book.currentWordIndex)
      ? Math.floor(book.currentWordIndex)
      : -1;
  const wordIndex =
    activeSentence && rawWord >= 0
      ? Math.min(Math.max(0, activeSentence.words.length - 1), rawWord)
      : -1;

  return { pageNumber: page.pageNumber, sentenceIndex, wordIndex };
}
