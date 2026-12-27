import { useState } from 'react';
import { BookOpen } from 'lucide-react';
import type { BookRecord } from '../types/book';

interface BookCoverProps {
  book: BookRecord;
  className?: string;
  priority?: boolean;
}

export function BookCover({ book, className = '', priority = false }: BookCoverProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const showImage = Boolean(book.coverUrl) && !imgFailed;

  return (
    <div
      className={`relative aspect-[3/4] w-full overflow-hidden rounded-lg bg-subtle shadow-book select-none ${className}`}
    >
      {showImage ? (
        <img
          src={book.coverUrl}
          alt={`Cover of ${book.title}`}
          loading={priority ? 'eager' : 'lazy'}
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className="h-full w-full object-cover object-center"
        />
      ) : (
        <div
          className={`flex h-full w-full flex-col justify-between bg-gradient-to-br ${
            book.coverTone || 'from-[#2b303a] via-[#1f242d] to-[#14171c]'
          } p-4 text-white`}
        >
          <div className="flex items-center justify-between opacity-75">
            <BookOpen className="h-4 w-4" strokeWidth={1.6} />
            <span className="font-mono text-[10px] tracking-wide tabular-nums">
              {book.format && book.format !== 'pdf'
                ? `${book.format.toUpperCase()} · ${book.pageCount}p`
                : `${book.pageCount}p`}
            </span>
          </div>
          <div>
            <p className="font-serif text-base font-medium leading-snug line-clamp-3">
              {book.title}
            </p>
            <p className="mt-1.5 text-xs text-white/70 line-clamp-1">{book.author}</p>
          </div>
        </div>
      )}

      {/* Subtle left book-spine crease for authentic hardcover depth */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 w-[6px] bg-gradient-to-r from-black/28 via-white/10 to-transparent"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded-lg ring-1 ring-inset ring-black/8 dark:ring-white/10"
      />
    </div>
  );
}
