import type { BookPage, WordBoundary } from '../types/book';

const DB_NAME = 'folio-offline-audio-db';
const DB_VERSION = 1;
const STORE_NAME = 'audio_clips';

export interface StoredOfflineAudioClip {
  key: string;
  bookId: string;
  bookVoice: string;
  pageNumber: number;
  sentenceIndex: number;
  voiceKey: string;
  text: string;
  audioBytes: ArrayBuffer;
  mimeType: string;
  wordBoundaries: WordBoundary[];
  byteLength: number;
  savedAt: number;
}

export interface BookOfflineSummary {
  totalBytesAllVoices: number;
  totalClipsAllVoices: number;
  savedKeysForVoice: Set<string>;
  pageBytesForVoice: Map<number, number>;
  pageBytesAllVoices: Map<number, number>;
}

export interface GlobalOfflineSummary {
  totalBytes: number;
  totalClips: number;
  bookCount: number;
}

export function makeOfflineClipKey(
  bookId: string,
  pageNumber: number,
  voiceKey: string,
  sentenceIndex: number
): string {
  return `${bookId}::${pageNumber}::${voiceKey}::${sentenceIndex}`;
}

export function makeBookVoiceKey(bookId: string, voiceKey: string): string {
  return `${bookId}::${voiceKey}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

export function summarizeOfflinePageStatus(
  bookId: string,
  page: Pick<BookPage, 'pageNumber' | 'sentences'>,
  voiceKey: string,
  savedKeysForVoice: Set<string>
): { total: number; saved: number; complete: boolean } {
  const total = page.sentences.length;
  if (total === 0) return { total: 0, saved: 0, complete: false };
  let saved = 0;
  for (let i = 0; i < total; i++) {
    const key = makeOfflineClipKey(bookId, page.pageNumber, voiceKey, i);
    if (savedKeysForVoice.has(key)) saved += 1;
  }
  return { total, saved, complete: saved === total };
}

function openAudioDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        store.createIndex('bookId', 'bookId', { unique: false });
        store.createIndex('bookVoice', 'bookVoice', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('Failed to open offline audio database'));
  });
}

export async function saveOfflineClip(clip: Omit<StoredOfflineAudioClip, 'key' | 'bookVoice' | 'byteLength' | 'savedAt'>): Promise<void> {
  const db = await openAudioDb();
  const record: StoredOfflineAudioClip = {
    ...clip,
    key: makeOfflineClipKey(clip.bookId, clip.pageNumber, clip.voiceKey, clip.sentenceIndex),
    bookVoice: makeBookVoiceKey(clip.bookId, clip.voiceKey),
    byteLength: clip.audioBytes.byteLength,
    savedAt: Date.now(),
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to save offline audio clip'));
  });
}

export async function getOfflineClip(
  bookId: string,
  pageNumber: number,
  voiceKey: string,
  sentenceIndex: number,
  expectedText: string
): Promise<StoredOfflineAudioClip | null> {
  try {
    const db = await openAudioDb();
    const key = makeOfflineClipKey(bookId, pageNumber, voiceKey, sentenceIndex);
    return await new Promise<StoredOfflineAudioClip | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const result = req.result as StoredOfflineAudioClip | undefined;
        if (!result || result.text !== expectedText) {
          resolve(null);
        } else {
          resolve(result);
        }
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function getBookOfflineSummary(
  bookId: string,
  voiceKey: string
): Promise<BookOfflineSummary> {
  const empty: BookOfflineSummary = {
    totalBytesAllVoices: 0,
    totalClipsAllVoices: 0,
    savedKeysForVoice: new Set(),
    pageBytesForVoice: new Map(),
    pageBytesAllVoices: new Map(),
  };

  try {
    const db = await openAudioDb();
    return await new Promise<BookOfflineSummary>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const index = tx.objectStore(STORE_NAME).index('bookId');
      const req = index.getAll(IDBKeyRange.only(bookId));
      req.onsuccess = () => {
        const rows = (req.result as StoredOfflineAudioClip[]) || [];
        let totalBytesAllVoices = 0;
        const savedKeysForVoice = new Set<string>();
        const pageBytesForVoice = new Map<number, number>();
        const pageBytesAllVoices = new Map<number, number>();

        for (const row of rows) {
          const size = row.byteLength || row.audioBytes?.byteLength || 0;
          totalBytesAllVoices += size;
          pageBytesAllVoices.set(
            row.pageNumber,
            (pageBytesAllVoices.get(row.pageNumber) ?? 0) + size
          );
          if (row.voiceKey === voiceKey) {
            savedKeysForVoice.add(row.key);
            pageBytesForVoice.set(
              row.pageNumber,
              (pageBytesForVoice.get(row.pageNumber) ?? 0) + size
            );
          }
        }

        resolve({
          totalBytesAllVoices,
          totalClipsAllVoices: rows.length,
          savedKeysForVoice,
          pageBytesForVoice,
          pageBytesAllVoices,
        });
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return empty;
  }
}

export async function getGlobalOfflineSummary(): Promise<GlobalOfflineSummary> {
  try {
    const db = await openAudioDb();
    return await new Promise<GlobalOfflineSummary>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = (req.result as StoredOfflineAudioClip[]) || [];
        let totalBytes = 0;
        const books = new Set<string>();
        for (const row of rows) {
          totalBytes += row.byteLength || row.audioBytes?.byteLength || 0;
          books.add(row.bookId);
        }
        resolve({ totalBytes, totalClips: rows.length, bookCount: books.size });
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return { totalBytes: 0, totalClips: 0, bookCount: 0 };
  }
}

export async function deleteOfflinePage(
  bookId: string,
  pageNumber: number
): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('bookId');
      const req = index.openCursor(IDBKeyRange.only(bookId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const row = cursor.value as StoredOfflineAudioClip;
        if (row.pageNumber === pageNumber) {
          cursor.delete();
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal
  }
}

export async function deleteOfflineBook(bookId: string): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('bookId');
      const req = index.openKeyCursor(IDBKeyRange.only(bookId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        store.delete(cursor.primaryKey);
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal
  }
}

export async function clearAllOfflineAudio(): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal
  }
}
