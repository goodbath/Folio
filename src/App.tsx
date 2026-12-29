import { useCallback, useEffect, useRef, useState } from 'react';
import type { BookPage, BookRecord, ReaderPreferences } from './types/book';
import { STARTER_BOOKS } from './data/starterBooks';
import {
  SUPPORTED_FORMATS_LABEL,
  detectDocumentFormat,
  parseDocumentFile,
} from './lib/documentEngine';
import {
  deleteImportedBook,
  dismissStarterBook,
  filterVisibleStarterBooks,
  loadDismissedStarterIds,
  loadImportedBooks,
  loadPdfData,
  loadPreferences,
  restoreDismissedStarters,
  saveImportedBook,
  savePreferences,
  updateBookProgress,
} from './lib/libraryStore';
import {
  buildPdfFingerprint,
  findProgressByFingerprint,
  getActiveBookId,
  removeBookProgressEntry,
  setActiveBookId,
} from './lib/progressStore';
import {
  clearAllOfflineAudio,
  deleteOfflineBook,
  getGlobalOfflineSummary,
  type GlobalOfflineSummary,
} from './lib/offlineAudioStore';
import { repairBookPages } from './lib/textRepair';
import { LibraryView } from './components/LibraryView';
import { ReaderView } from './components/ReaderView';

export default function App() {
  const [books, setBooks] = useState<BookRecord[]>(() =>
    filterVisibleStarterBooks(STARTER_BOOKS)
  );
  const [hasDismissedStarters, setHasDismissedStarters] = useState<boolean>(
    () => loadDismissedStarterIds().length > 0
  );
  const [preferences, setPreferences] = useState<ReaderPreferences>(() =>
    loadPreferences()
  );

  const [activeBook, setActiveBook] = useState<BookRecord | null>(null);
  const [activePages, setActivePages] = useState<BookPage[]>([]);
  const [activePdfBuffer, setActivePdfBuffer] = useState<ArrayBuffer | null>(null);
  const [autoPlayOnOpen, setAutoPlayOnOpen] = useState(false);

  const [isImporting, setIsImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<{
    current: number;
    total: number;
    fileName: string;
  } | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [offlineSummary, setOfflineSummary] = useState<GlobalOfflineSummary>({
    totalBytes: 0,
    totalClips: 0,
    bookCount: 0,
  });
  const didAttemptAutoResumeRef = useRef(false);

  const refreshOfflineSummary = useCallback(() => {
    getGlobalOfflineSummary().then(setOfflineSummary).catch(() => {
      // Ignore storage read errors
    });
  }, []);

  // Sync theme to document root (paired with @custom-variant dark in src/index.css)
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute('data-theme', preferences.theme);
    if (preferences.theme === 'night') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      const colors: Record<string, string> = {
        original: '#fafaf9',
        quiet: '#ebedf0',
        paper: '#f5efe3',
        night: '#141416',
      };
      metaTheme.setAttribute('content', colors[preferences.theme] ?? '#fafaf9');
    }
    savePreferences(preferences);
  }, [preferences]);

  const handleOpenBook = useCallback(async (book: BookRecord, autoPlay = false) => {
    setImportError(null);
    if (book.source === 'starter') {
      setActivePages(book.pages ?? []);
      setActivePdfBuffer(null);
      setAutoPlayOnOpen(autoPlay);
      setActiveBook(book);
      setActiveBookId(book.id);
      return;
    }

    const stored = await loadPdfData(book.id);
    if (!stored) {
      setActiveBookId(null);
      setImportError(
        `Could not reopen “${book.title}” from device storage. Please import the file again.`
      );
      return;
    }
    const isPdf = (book.format ?? 'pdf') === 'pdf';
    const repaired = isPdf
      ? repairBookPages(stored.pages, {
          bookTitle: book.title,
          bookAuthor: book.author,
        })
      : { pages: stored.pages, changed: false };
    if (repaired.changed) {
      saveImportedBook(book, stored.buffer, repaired.pages).catch(() => {
        // Non-fatal: still show repaired text in this session
      });
    }
    setActivePages(repaired.pages);
    setActivePdfBuffer(isPdf ? stored.buffer : null);
    setAutoPlayOnOpen(autoPlay);
    setActiveBook(book);
    setActiveBookId(book.id);
  }, []);

  // Load saved PDFs from IndexedDB and automatically reopen the last active book on reload
  useEffect(() => {
    let active = true;
    const savedActiveId = getActiveBookId();

    loadImportedBooks().then((imported) => {
      if (!active) return;
      const visibleStarters = filterVisibleStarterBooks(STARTER_BOOKS);
      const merged =
        imported.length > 0 ? [...imported, ...visibleStarters] : visibleStarters;
      setBooks(merged);
      setHasDismissedStarters(loadDismissedStarterIds().length > 0);

      if (!didAttemptAutoResumeRef.current && savedActiveId) {
        didAttemptAutoResumeRef.current = true;
        const match = merged.find((b) => b.id === savedActiveId);
        if (match) {
          handleOpenBook(match, false);
        } else {
          setActiveBookId(null);
        }
      }
    });

    refreshOfflineSummary();

    return () => {
      active = false;
    };
  }, [handleOpenBook, refreshOfflineSummary]);

  const handleUpdatePreferences = useCallback((patch: Partial<ReaderPreferences>) => {
    setPreferences((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleToggleThemeQuick = useCallback(() => {
    setPreferences((prev) => ({
      ...prev,
      theme: prev.theme === 'night' ? 'original' : 'night',
    }));
  }, []);

  const handleImportFile = useCallback(async (file: File) => {
    const lowerName = file.name.toLowerCase();
    if (lowerName.endsWith('.doc') && !lowerName.endsWith('.docx')) {
      setImportError(
        'Older binary .doc files are not supported yet. Save it as .docx or PDF and import again.'
      );
      return;
    }
    const detectedFormat = detectDocumentFormat(file.name, file.type);
    if (!detectedFormat) {
      setImportError(`Please select a supported file: ${SUPPORTED_FORMATS_LABEL}.`);
      return;
    }

    setIsImporting(true);
    setImportError(null);
    setImportProgress({ current: 1, total: 1, fileName: file.name });

    try {
      const buffer = await file.arrayBuffer();
      const parsed = await parseDocumentFile(buffer, file.name, file.type, (current, total) => {
        setImportProgress({ current, total, fileName: file.name });
      });

      if (parsed.pageCount === 0) {
        throw new Error('This file contains no readable pages.');
      }

      // Restore previous checkpoint if the user re-imports the same file
      const fingerprint = buildPdfFingerprint(parsed.title, parsed.pageCount, file.size);
      const priorProgress = findProgressByFingerprint(fingerprint);

      const id = `${parsed.format}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const now = Date.now();
      const record: BookRecord = {
        id,
        title: parsed.title,
        author: parsed.author,
        source: 'pdf',
        format: parsed.format,
        coverUrl: parsed.coverDataUrl || undefined,
        coverTone: parsed.coverTone,
        pageCount: parsed.pageCount,
        currentPage: priorProgress
          ? Math.max(1, Math.min(parsed.pageCount, priorProgress.currentPage))
          : 1,
        currentSentenceIndex: priorProgress ? priorProgress.currentSentenceIndex : 0,
        currentWordIndex: priorProgress ? priorProgress.currentWordIndex : -1,
        lastScrollY: priorProgress ? priorProgress.scrollY : 0,
        lastReadAt: now,
        addedAt: now,
        fileSizeBytes: file.size,
      };

      await saveImportedBook(record, buffer, parsed.pages);
      await updateBookProgress(
        record,
        record.currentPage,
        record.currentSentenceIndex,
        record.currentWordIndex ?? -1,
        record.lastScrollY ?? 0
      );
      setBooks((prev) => [record, ...prev]);

      // Open the newly imported book immediately at its saved or starting position
      setActivePages(parsed.pages);
      setActivePdfBuffer(parsed.format === 'pdf' ? buffer : null);
      setAutoPlayOnOpen(false);
      setActiveBook(record);
      setActiveBookId(record.id);
    } catch (err: unknown) {
      const msg =
        err instanceof Error && err.message
          ? err.message
          : 'Could not read that file. Make sure it is not password-protected, DRM-locked, or corrupted.';
      setImportError(msg);
    } finally {
      setIsImporting(false);
      setImportProgress(null);
    }
  }, []);

  const handleDeleteBook = useCallback(async (bookId: string) => {
    const target = books.find((b) => b.id === bookId);
    if (target?.source === 'starter') {
      dismissStarterBook(bookId);
      setHasDismissedStarters(true);
    } else {
      try {
        await deleteImportedBook(bookId);
      } catch {
        // Proceed removing from UI list
      }
    }
    await deleteOfflineBook(bookId);
    removeBookProgressEntry(bookId);
    setBooks((prev) => prev.filter((b) => b.id !== bookId));
    refreshOfflineSummary();
  }, [books, refreshOfflineSummary]);

  const handleRestoreStarterBooks = useCallback(() => {
    restoreDismissedStarters();
    setHasDismissedStarters(false);
    setBooks((prev) => {
      const pdfOnly = prev.filter((b) => b.source === 'pdf');
      return [...pdfOnly, ...filterVisibleStarterBooks(STARTER_BOOKS)];
    });
  }, []);

  const handleClearOfflineAudio = useCallback(async () => {
    await clearAllOfflineAudio();
    refreshOfflineSummary();
  }, [refreshOfflineSummary]);

  const handleSaveProgress = useCallback(
    (pageNumber: number, sentenceIndex: number, wordIndex = -1, scrollY = 0) => {
      if (!activeBook) return;
      const now = Date.now();
      setBooks((prev) =>
        prev.map((b) =>
          b.id === activeBook.id
            ? {
                ...b,
                currentPage: pageNumber,
                currentSentenceIndex: sentenceIndex,
                currentWordIndex: wordIndex,
                lastScrollY: scrollY,
                lastReadAt: now,
              }
            : b
        )
      );
      setActiveBook((prev) =>
        prev
          ? {
              ...prev,
              currentPage: pageNumber,
              currentSentenceIndex: sentenceIndex,
              currentWordIndex: wordIndex,
              lastScrollY: scrollY,
              lastReadAt: now,
            }
          : prev
      );
      updateBookProgress(activeBook, pageNumber, sentenceIndex, wordIndex, scrollY).catch(() => {
        // Non-fatal: synchronous mirror already persisted progress
      });
    },
    [activeBook]
  );

  if (activeBook && activePages.length > 0) {
    return (
      <ReaderView
        book={activeBook}
        pages={activePages}
        pdfBuffer={activePdfBuffer}
        preferences={preferences}
        autoPlayOnOpen={autoPlayOnOpen}
        onBack={() => {
          setActiveBookId(null);
          setActiveBook(null);
          setActivePages([]);
          setActivePdfBuffer(null);
          setAutoPlayOnOpen(false);
          refreshOfflineSummary();
        }}
        onUpdatePreferences={handleUpdatePreferences}
        onSaveProgress={handleSaveProgress}
      />
    );
  }

  return (
    <LibraryView
      books={books}
      activeTheme={preferences.theme}
      isImporting={isImporting}
      importProgress={importProgress}
      importError={importError}
      offlineSummary={offlineSummary}
      hasDismissedStarters={hasDismissedStarters}
      onImportFile={handleImportFile}
      onOpenBook={handleOpenBook}
      onDeleteBook={handleDeleteBook}
      onRestoreStarterBooks={handleRestoreStarterBooks}
      onClearOfflineAudio={handleClearOfflineAudio}
      onToggleThemeQuick={handleToggleThemeQuick}
      onClearImportError={() => setImportError(null)}
    />
  );
}
