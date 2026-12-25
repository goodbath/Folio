import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { ReaderSentence } from '../types/book';
import { renderPdfPageWithOverlay, type PdfOverlayBox } from '../lib/pdfEngine';

interface PdfPageCanvasProps {
  pdfBuffer: ArrayBuffer;
  pageNumber: number;
  sentences: ReaderSentence[];
  activeSentenceIndex: number;
  activeWordIndex: number;
  isPlaying: boolean;
  onSelectPosition: (sentenceIndex: number, wordIndex: number) => void;
}

export function PdfPageCanvas({
  pdfBuffer,
  pageNumber,
  sentences,
  activeSentenceIndex,
  activeWordIndex,
  isPlaying,
  onSelectPosition,
}: PdfPageCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeBoxRef = useRef<HTMLButtonElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [overlayBoxes, setOverlayBoxes] = useState<PdfOverlayBox[]>([]);

  useEffect(() => {
    let cancelled = false;
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const render = async () => {
      setLoading(true);
      setError(null);
      try {
        const availableWidth = Math.max(260, Math.min(820, container.clientWidth - 8));
        const boxes = await renderPdfPageWithOverlay(
          pdfBuffer,
          pageNumber,
          canvas,
          availableWidth,
          sentences
        );
        if (!cancelled) {
          setOverlayBoxes(boxes);
        }
      } catch {
        if (!cancelled) {
          setError('Could not render this PDF page visually.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    render();

    const resizeObserver = new ResizeObserver(() => {
      render();
    });
    resizeObserver.observe(container);

    return () => {
      cancelled = true;
      resizeObserver.disconnect();
    };
  }, [pdfBuffer, pageNumber, sentences]);

  // Gently keep active PDF highlight scrolled into view while reading aloud
  useEffect(() => {
    if (!isPlaying) return;
    const el = activeBoxRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.top < 88 || rect.bottom > window.innerHeight - 130) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [activeSentenceIndex, activeWordIndex, isPlaying]);

  let assignedActiveRef = false;

  return (
    <div ref={containerRef} className="relative flex w-full flex-col items-center">
      {loading && (
        <div className="absolute inset-0 z-20 flex items-center justify-center rounded-md bg-canvas/50">
          <Loader2 className="h-6 w-6 animate-spin text-ink-secondary" />
        </div>
      )}
      {error ? (
        <div className="w-full rounded-xl border border-hairline bg-elevated p-8 text-center text-sm text-ink-secondary">
          {error}
        </div>
      ) : (
        <div className="relative inline-block max-w-full overflow-hidden rounded-md bg-white shadow-book">
          <canvas ref={canvasRef} className="block max-w-full" />

          {/* Interactive highlight & tap-to-read overlay synced directly to PDF page text */}
          {overlayBoxes.length > 0 && (
            <div
              className="absolute inset-0 z-10 select-text"
              aria-label="Selectable PDF page text"
            >
              {overlayBoxes.map((box) => {
                const isActiveSentence =
                  box.sentenceIndex >= 0 && box.sentenceIndex === activeSentenceIndex;
                const isActiveWord =
                  isActiveSentence &&
                  box.wordIndex >= 0 &&
                  activeWordIndex >= 0 &&
                  box.wordIndex === activeWordIndex;

                const shouldAttachRef =
                  !assignedActiveRef && (isActiveWord || isActiveSentence);
                if (shouldAttachRef) assignedActiveRef = true;

                return (
                  <button
                    key={box.id}
                    ref={shouldAttachRef ? activeBoxRef : null}
                    type="button"
                    onClick={() => {
                      const selection = window.getSelection()?.toString().trim();
                      if (selection) return;
                      if (box.sentenceIndex >= 0) {
                        onSelectPosition(box.sentenceIndex, Math.max(0, box.wordIndex));
                      }
                    }}
                    title={box.sentenceIndex >= 0 ? 'Tap to read from here' : undefined}
                    style={{
                      left: `${box.leftPct}%`,
                      top: `${box.topPct}%`,
                      width: `${box.widthPct}%`,
                      height: `${box.heightPct}%`,
                    }}
                    className={`absolute border-0 p-0 text-left text-transparent transition-colors duration-100 focus:outline-none ${
                      box.sentenceIndex >= 0 ? 'cursor-pointer hover:bg-amber-300/30' : 'pointer-events-none'
                    } ${
                      isActiveWord
                        ? 'pdf-hl-word'
                        : isActiveSentence
                        ? 'pdf-hl-sentence'
                        : ''
                    }`}
                  >
                    {box.text}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
