import type { BookPage, BookRecord, ReaderPreferences } from '../types/book';
import { DEFAULT_VOICE_ID } from '../data/voices';
import {
  applySavedProgressToBooks,
  buildPdfFingerprint,
  saveBookProgressEntry,
} from './progressStore';

const DB_NAME = 'folio-library-db';
const DB_VERSION = 1;
const META_STORE = 'books';
const BLOB_STORE = 'pdf_blobs';

const PREFS_KEY = 'folio.preferences.v1';
const DISMISSED_STARTERS_KEY = 'folio.dismissed_starters.v1';

export const DEFAULT_PREFERENCES: ReaderPreferences = {
  theme: 'night',
  fontSize: 19,
  lineHeight: 1.72,
  fontFamily: 'serif',
  viewMode: 'continuous',
  voiceId: DEFAULT_VOICE_ID,
  playbackRate: 1.0,
  autoAdvancePage: true,
  autoScroll: true,
};

interface StoredPdfEntry {
  id: string;
  buffer: ArrayBuffer;
  pages: BookPage[];
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(BLOB_STORE)) {
        db.createObjectStore(BLOB_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open library database'));
  });
}

export async function loadImportedBooks(): Promise<BookRecord[]> {
  try {
    const db = await openDb();
    const rows = await new Promise<BookRecord[]>((resolve, reject) => {
      const tx = db.transaction(META_STORE, 'readonly');
      const store = tx.objectStore(META_STORE);
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result as BookRecord[]) || []);
      req.onerror = () => reject(req.error);
    });
    const hydrated = applySavedProgressToBooks(rows);
    hydrated.sort((a, b) => b.lastReadAt - a.lastReadAt);
    return hydrated;
  } catch {
    return [];
  }
}

export async function saveImportedBook(
  meta: BookRecord,
  buffer: ArrayBuffer,
  pages: BookPage[]
): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([META_STORE, BLOB_STORE], 'readwrite');
    // Store metadata separately from heavy PDF bytes for fast shelf loading
    const cleanMeta: BookRecord = { ...meta, pages: undefined };
    tx.objectStore(META_STORE).put(cleanMeta);
    const entry: StoredPdfEntry = { id: meta.id, buffer, pages };
    tx.objectStore(BLOB_STORE).put(entry);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to save PDF to library'));
  });
}

export async function loadPdfData(
  bookId: string
): Promise<{ buffer: ArrayBuffer; pages: BookPage[] } | null> {
  try {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(BLOB_STORE, 'readonly');
      const req = tx.objectStore(BLOB_STORE).get(bookId);
      req.onsuccess = () => {
        const result = req.result as StoredPdfEntry | undefined;
        if (!result) {
          resolve(null);
        } else {
          resolve({ buffer: result.buffer, pages: result.pages });
        }
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function updateBookProgress(
  book: BookRecord,
  currentPage: number,
  currentSentenceIndex: number,
  currentWordIndex = -1,
  scrollY = 0
): Promise<void> {
  const lastReadAt = Date.now();
  const fingerprint =
    book.source === 'pdf'
      ? buildPdfFingerprint(book.title, book.pageCount, book.fileSizeBytes)
      : undefined;

  // Synchronous mirror guarantees progress survives sudden tab closes / reloads on iPhone
  saveBookProgressEntry({
    bookId: book.id,
    currentPage,
    currentSentenceIndex,
    currentWordIndex,
    scrollY,
    lastReadAt,
    fingerprint,
  });

  if (book.source === 'starter') {
    return;
  }

  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(META_STORE, 'readwrite');
      const store = tx.objectStore(META_STORE);
      const getReq = store.get(book.id);
      getReq.onsuccess = () => {
        const existing = getReq.result as BookRecord | undefined;
        if (existing) {
          store.put({
            ...existing,
            currentPage,
            currentSentenceIndex,
            currentWordIndex,
            lastScrollY: scrollY,
            lastReadAt,
          });
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal: synchronous mirror already persisted progress
  }
}

export function applyStarterProgress(books: BookRecord[]): BookRecord[] {
  return applySavedProgressToBooks(books);
}

export function loadDismissedStarterIds(): string[] {
  try {
    const raw = localStorage.getItem(DISMISSED_STARTERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string')
      : [];
  } catch {
    return [];
  }
}

export function dismissStarterBook(bookId: string): void {
  try {
    const current = new Set(loadDismissedStarterIds());
    current.add(bookId);
    localStorage.setItem(DISMISSED_STARTERS_KEY, JSON.stringify([...current]));
  } catch {
    // Ignore storage quota errors
  }
}

export function restoreDismissedStarters(): void {
  try {
    localStorage.removeItem(DISMISSED_STARTERS_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function filterVisibleStarterBooks(books: BookRecord[]): BookRecord[] {
  const dismissed = new Set(loadDismissedStarterIds());
  return applySavedProgressToBooks(books.filter((b) => !dismissed.has(b.id)));
}

export async function deleteImportedBook(bookId: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([META_STORE, BLOB_STORE], 'readwrite');
    tx.objectStore(META_STORE).delete(bookId);
    tx.objectStore(BLOB_STORE).delete(bookId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function loadPreferences(): ReaderPreferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<ReaderPreferences>;
    const validViewMode =
      parsed.viewMode === 'reading' ||
      parsed.viewMode === 'continuous' ||
      parsed.viewMode === 'original'
        ? parsed.viewMode
        : DEFAULT_PREFERENCES.viewMode;
    return { ...DEFAULT_PREFERENCES, ...parsed, viewMode: validViewMode };
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

export function savePreferences(prefs: ReaderPreferences): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}
