import { X } from 'lucide-react';
import type { BookPage } from '../types/book';

interface ContentsSheetProps {
  isOpen: boolean;
  bookTitle: string;
  pages: BookPage[];
  currentPageNumber: number;
  onSelectPage: (pageNumber: number) => void;
  onClose: () => void;
}

export function ContentsSheet({
  isOpen,
  bookTitle,
  pages,
  currentPageNumber,
  onSelectPage,
  onClose,
}: ContentsSheetProps) {
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label="Book pages and contents"
    >
      <div
        className="backdrop-enter absolute inset-0 bg-black/45 backdrop-blur-[2px]"
        onClick={onClose}
      />

      <div className="sheet-enter relative z-10 flex max-h-[82dvh] w-full max-w-md flex-col rounded-t-3xl border border-hairline bg-elevated text-ink shadow-2xl sm:rounded-3xl">
        <div aria-hidden="true" className="mx-auto mt-2.5 h-1.5 w-10 rounded-full bg-hairline sm:hidden" />

        <div className="flex items-center justify-between gap-3 border-b border-hairline px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-ink">Pages</h2>
            <p className="text-xs text-ink-muted truncate">{bookTitle}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close contents"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-subtle hover:text-ink transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="folio-scroll overflow-y-auto px-3 py-2 pb-safe">
          {pages.map((page) => {
            const isCurrent = page.pageNumber === currentPageNumber;
            const snippet =
              page.title ||
              page.sentences[0]?.text ||
              'No selectable text on this page';

            return (
              <button
                key={page.pageNumber}
                type="button"
                onClick={() => {
                  onSelectPage(page.pageNumber);
                  onClose();
                }}
                className={`flex min-h-[54px] w-full items-start gap-3.5 rounded-xl px-3 py-2.5 text-left transition-colors cursor-pointer ${
                  isCurrent ? 'bg-accent-soft' : 'hover:bg-subtle'
                }`}
              >
                <span
                  className={`mt-0.5 w-7 shrink-0 font-mono text-xs tabular-nums ${
                    isCurrent ? 'font-semibold text-accent' : 'text-ink-muted'
                  }`}
                >
                  {page.pageNumber}
                </span>
                <div className="min-w-0 flex-1">
                  <p
                    className={`text-sm line-clamp-1 ${
                      isCurrent ? 'font-semibold text-ink' : 'font-medium text-ink'
                    }`}
                  >
                    {snippet}
                  </p>
                  <p className="mt-0.5 text-xs text-ink-muted tabular-nums">
                    {page.sentences.length > 0
                      ? `${page.sentences.length} sentences`
                      : 'Image or blank page'}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
