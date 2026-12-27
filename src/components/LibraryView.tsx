import { useRef, useState } from 'react';
import {
  FileUp,
  HardDrive,
  Headphones,
  Loader2,
  Plus,
  Trash2,
  Moon,
  Sun,
} from 'lucide-react';
import type { BookRecord, ReaderTheme } from '../types/book';
import { formatBytes, type GlobalOfflineSummary } from '../lib/offlineAudioStore';
import { ACCEPTED_FILE_INPUT } from '../lib/documentEngine';
import { BookCover } from './BookCover';
import { PWAInstallButton } from './PWAInstallButton';
import { SpokenFolioLogo } from './SpokenFolioLogo';

interface LibraryViewProps {
  books: BookRecord[];
  activeTheme: ReaderTheme;
  isImporting: boolean;
  importProgress: { current: number; total: number; fileName: string } | null;
  importError: string | null;
  offlineSummary?: GlobalOfflineSummary;
  hasDismissedStarters?: boolean;
  onImportFile: (file: File) => void;
  onOpenBook: (book: BookRecord, autoPlay?: boolean) => void;
  onDeleteBook: (bookId: string) => void;
  onRestoreStarterBooks?: () => void;
  onClearOfflineAudio?: () => void;
  onToggleThemeQuick: () => void;
  onClearImportError: () => void;
}

export function LibraryView({
  books,
  activeTheme,
  isImporting,
  importProgress,
  importError,
  offlineSummary,
  hasDismissedStarters = false,
  onImportFile,
  onOpenBook,
  onDeleteBook,
  onRestoreStarterBooks,
  onClearOfflineAudio,
  onToggleThemeQuick,
  onClearImportError,
}: LibraryViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [filter, setFilter] = useState<'all' | 'pdf' | 'starter'>('all');
  const [isDragging, setIsDragging] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmClearOffline, setConfirmClearOffline] = useState(false);

  const sortedBooks = [...books].sort((a, b) => b.lastReadAt - a.lastReadAt);
  const continueBook = sortedBooks[0] ?? null;

  const filteredBooks = sortedBooks.filter((book) => {
    if (filter === 'all') return true;
    return book.source === filter;
  });

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) {
      onImportFile(file);
    }
    event.target.value = '';
  };

  const handleDrop = (event: React.DragEvent) => {
    event.preventDefault();
    setIsDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) {
      onImportFile(file);
    }
  };

  const openPicker = () => {
    if (!isImporting) {
      fileInputRef.current?.click();
    }
  };

  const getProgressPercent = (book: BookRecord): number => {
    if (book.pageCount <= 0) return 0;
    return Math.min(100, Math.round((book.currentPage / book.pageCount) * 100));
  };

  return (
    <div
      className="min-h-[100dvh] bg-canvas text-ink transition-colors duration-200"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPTED_FILE_INPUT}
        className="hidden"
        onChange={handleFileChange}
      />

      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-hairline bg-chrome backdrop-blur-xl pt-safe">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-6 px-5 sm:px-8">
          <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
            <SpokenFolioLogo className="h-7 w-auto shrink-0 text-[#0B1F44] dark:text-[#FBF4E4]" />
            <span className="font-serif text-xl font-semibold tracking-tight text-ink">
              Spoken Folio
            </span>
          </div>

          <nav
            aria-label="Library sections"
            className="hidden sm:flex items-center gap-6 text-sm font-medium text-ink-secondary"
          >
            <button
              type="button"
              onClick={() => setFilter('all')}
              className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                filter === 'all' ? 'text-ink underline underline-offset-8 decoration-2' : 'hover:text-ink'
              }`}
            >
              All Books
            </button>
            <button
              type="button"
              onClick={() => setFilter('pdf')}
              className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                filter === 'pdf' ? 'text-ink underline underline-offset-8 decoration-2' : 'hover:text-ink'
              }`}
            >
              My Imports
            </button>
            <button
              type="button"
              onClick={() => setFilter('starter')}
              className={`whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                filter === 'starter' ? 'text-ink underline underline-offset-8 decoration-2' : 'hover:text-ink'
              }`}
            >
              Classics
            </button>
          </nav>

          <div className="flex items-center gap-2 shrink-0">
            <PWAInstallButton />

            <button
              type="button"
              onClick={onToggleThemeQuick}
              aria-label={activeTheme === 'night' ? 'Switch to light theme' : 'Switch to dark theme'}
              className="flex h-10 w-10 items-center justify-center rounded-full text-ink-secondary hover:bg-subtle hover:text-ink transition-colors cursor-pointer"
            >
              {activeTheme === 'night' ? (
                <Sun className="h-[18px] w-[18px]" strokeWidth={1.8} />
              ) : (
                <Moon className="h-[18px] w-[18px]" strokeWidth={1.8} />
              )}
            </button>

            <button
              type="button"
              onClick={openPicker}
              disabled={isImporting}
              className="inline-flex h-10 items-center gap-1.5 rounded-full bg-accent px-4 text-sm font-medium text-accent-ink transition-opacity hover:opacity-92 active:scale-[0.98] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {isImporting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Plus className="h-4 w-4" strokeWidth={2.2} />
              )}
              <span>Add Book</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-5 pb-16 pt-7 sm:px-8 sm:pt-10">
        {/* Import Feedback Banner */}
        {isImporting && importProgress && (
          <div className="mb-7 rounded-2xl border border-hairline bg-elevated p-4 sm:p-5">
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-medium text-ink truncate">
                  Preparing “{importProgress.fileName}”
                </p>
                <p className="mt-0.5 text-xs text-ink-muted tabular-nums">
                  Extracting page {importProgress.current} of {importProgress.total}
                </p>
              </div>
              <Loader2 className="h-5 w-5 shrink-0 animate-spin text-accent" />
            </div>
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-subtle">
              <div
                className="h-full rounded-full bg-accent transition-all duration-200"
                style={{
                  width: `${Math.max(
                    6,
                    Math.round((importProgress.current / Math.max(1, importProgress.total)) * 100)
                  )}%`,
                }}
              />
            </div>
          </div>
        )}

        {importError && (
          <div className="mb-7 flex items-start justify-between gap-4 rounded-2xl border border-red-500/25 bg-red-500/8 p-4 text-sm text-ink">
            <p className="leading-relaxed">{importError}</p>
            <button
              type="button"
              onClick={onClearImportError}
              className="shrink-0 text-xs font-medium text-ink-secondary hover:text-ink underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Continue Listening Hero Section */}
        {continueBook && (
          <section className="mb-10 sm:mb-12">
            <div className="grid gap-6 rounded-2xl border border-hairline bg-elevated p-5 sm:grid-cols-[180px_1fr] sm:gap-8 sm:p-7 items-center">
              <button
                type="button"
                onClick={() => onOpenBook(continueBook, false)}
                className="mx-auto w-36 sm:mx-0 sm:w-full transition-transform duration-200 hover:scale-[1.02] cursor-pointer"
                aria-label={`Open ${continueBook.title}`}
              >
                <BookCover book={continueBook} priority />
              </button>

              <div className="text-center sm:text-left">
                <p className="text-xs font-medium text-ink-muted">
                  Continue Listening
                </p>
                <h1 className="mt-1.5 font-serif text-3xl sm:text-4xl font-semibold tracking-tight text-ink text-balance">
                  {continueBook.title}
                </h1>
                <p className="mt-1.5 text-sm text-ink-secondary">
                  {continueBook.author}
                  <span aria-hidden="true" className="mx-2 text-ink-muted">·</span>
                  <span className="tabular-nums">
                    Page {continueBook.currentPage} of {continueBook.pageCount}
                  </span>
                  {continueBook.currentSentenceIndex > 0 && (
                    <>
                      <span aria-hidden="true" className="mx-2 text-ink-muted">·</span>
                      <span className="tabular-nums">
                        Line {continueBook.currentSentenceIndex + 1}
                      </span>
                    </>
                  )}
                  <span aria-hidden="true" className="mx-2 text-ink-muted">·</span>
                  <span className="tabular-nums">{getProgressPercent(continueBook)}%</span>
                </p>

                <div className="mx-auto mt-5 h-1.5 w-full max-w-sm overflow-hidden rounded-full bg-subtle sm:mx-0">
                  <div
                    className="h-full rounded-full bg-accent transition-all duration-300"
                    style={{ width: `${Math.max(4, getProgressPercent(continueBook))}%` }}
                  />
                </div>

                <div className="mt-6 flex flex-wrap items-center justify-center gap-3 sm:justify-start">
                  <button
                    type="button"
                    onClick={() => onOpenBook(continueBook, true)}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-full bg-accent px-6 text-sm font-medium text-accent-ink transition-opacity hover:opacity-92 active:scale-[0.98] whitespace-nowrap cursor-pointer"
                  >
                    <Headphones className="h-4 w-4" strokeWidth={2} />
                    <span>Listen Aloud</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenBook(continueBook, false)}
                    className="inline-flex min-h-[44px] items-center rounded-full border border-hairline bg-canvas px-5 text-sm font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap cursor-pointer"
                  >
                    Open Book
                  </button>
                </div>
              </div>
            </div>
          </section>
        )}

        {/* Mobile Filter Tabs */}
        <div className="mb-5 flex items-center justify-between gap-4">
          <h2 className="font-serif text-2xl font-semibold tracking-tight text-ink">
            Library
          </h2>
          <div className="flex sm:hidden items-center gap-1 rounded-lg bg-subtle p-1">
            {(['all', 'pdf', 'starter'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  filter === tab ? 'bg-elevated text-ink shadow-sm' : 'text-ink-secondary'
                }`}
              >
                {tab === 'all' ? 'All' : tab === 'pdf' ? 'Imports' : 'Classics'}
              </button>
            ))}
          </div>
        </div>

        {/* Bookshelf Grid */}
        <div className="grid grid-cols-2 gap-x-5 gap-y-8 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {filteredBooks.map((book) => {
            const pct = getProgressPercent(book);
            const isDeleting = confirmDeleteId === book.id;

            return (
              <article key={book.id} className="group flex flex-col">
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => onOpenBook(book, false)}
                    className="block w-full text-left transition-transform duration-200 hover:-translate-y-0.5 active:scale-[0.985] cursor-pointer"
                    aria-label={`Read and listen to ${book.title}`}
                  >
                    <BookCover book={book} />
                  </button>

                  {!isDeleting && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setConfirmDeleteId(book.id);
                      }}
                      aria-label={`Remove ${book.title}`}
                      className="absolute right-2 top-2 flex h-8 w-8 items-center justify-center rounded-full bg-black/60 text-white opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  )}

                  {isDeleting && (
                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-lg bg-black/78 p-3 text-center text-white backdrop-blur-sm">
                      <p className="text-xs font-medium leading-snug">
                        Remove from library?
                      </p>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            onDeleteBook(book.id);
                            setConfirmDeleteId(null);
                          }}
                          className="rounded-full bg-red-600 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
                        >
                          Remove
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rounded-full bg-white/15 px-3 py-1.5 text-xs font-medium text-white cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => onOpenBook(book, false)}
                  className="mt-3 text-left cursor-pointer"
                >
                  <h3 className="text-sm font-semibold leading-snug text-ink line-clamp-2">
                    {book.title}
                  </h3>
                  <p className="mt-0.5 text-xs text-ink-secondary line-clamp-1">
                    {book.author}
                  </p>
                  <p className="mt-1 text-xs text-ink-muted tabular-nums">
                    Page {book.currentPage} of {book.pageCount}
                    <span aria-hidden="true" className="mx-1.5">·</span>
                    {pct}%
                  </p>
                </button>
              </article>
            );
          })}

          {/* Tactile Import Card right on the bookshelf */}
          <button
            type="button"
            onClick={openPicker}
            disabled={isImporting}
            className="flex aspect-[3/4] w-full flex-col items-center justify-center gap-2.5 rounded-lg border border-dashed border-hairline bg-elevated/60 px-4 text-center text-ink-secondary transition-colors hover:border-accent/50 hover:bg-accent-soft hover:text-ink disabled:opacity-60 cursor-pointer"
          >
            <FileUp className="h-6 w-6" strokeWidth={1.6} />
            <div>
              <p className="text-sm font-medium text-ink">Import Book</p>
              <p className="mt-1 text-xs text-ink-muted leading-snug">
                PDF, EPUB, Word, TXT, MD, HTML, RTF
              </p>
            </div>
          </button>
        </div>

        {filter === 'pdf' && filteredBooks.length === 0 && (
          <p className="mt-4 text-sm text-ink-muted">
            No imported books yet. Tap Import Book to add a PDF, EPUB, Word (.docx), TXT, Markdown, HTML, or RTF file.
          </p>
        )}

        {hasDismissedStarters && onRestoreStarterBooks && (
          <div className="mt-6 flex items-center justify-start">
            <button
              type="button"
              onClick={onRestoreStarterBooks}
              className="text-xs font-medium text-ink-muted hover:text-ink underline underline-offset-4 transition-colors cursor-pointer"
            >
              Restore starter classics
            </button>
          </div>
        )}

        {offlineSummary && offlineSummary.totalBytes > 0 && onClearOfflineAudio && (
          <div className="mt-12 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-hairline bg-elevated px-4 py-3.5 text-sm">
            <div className="flex items-center gap-2.5 text-ink-secondary">
              <HardDrive className="h-4 w-4 shrink-0 text-accent" />
              <span className="tabular-nums">
                <strong className="font-medium text-ink">
                  {formatBytes(offlineSummary.totalBytes)}
                </strong>{' '}
                of offline audio stored across {offlineSummary.bookCount}{' '}
                {offlineSummary.bookCount === 1 ? 'book' : 'books'}
              </span>
            </div>

            {!confirmClearOffline ? (
              <button
                type="button"
                onClick={() => setConfirmClearOffline(true)}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-full border border-hairline bg-canvas px-3.5 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink transition-colors whitespace-nowrap cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Clean offline audio</span>
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    onClearOfflineAudio();
                    setConfirmClearOffline(false);
                  }}
                  className="min-h-[36px] rounded-full bg-red-600 px-3.5 text-xs font-medium text-white cursor-pointer"
                >
                  Delete all
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmClearOffline(false)}
                  className="min-h-[36px] rounded-full border border-hairline bg-canvas px-3 text-xs font-medium text-ink-secondary cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        )}
      </main>

      {/* Drag-and-Drop Overlay */}
      {isDragging && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-canvas/90 backdrop-blur-sm p-6"
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
        >
          <div className="flex max-w-sm flex-col items-center rounded-2xl border-2 border-dashed border-accent bg-elevated p-10 text-center">
            <FileUp className="h-9 w-9 text-accent" strokeWidth={1.6} />
            <p className="mt-3 font-serif text-xl font-semibold text-ink">
              Drop file to add to Spoken Folio
            </p>
            <p className="mt-1 text-sm text-ink-secondary">
              PDF, EPUB, Word (.docx), TXT, Markdown, HTML, and RTF are read locally on your device.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
