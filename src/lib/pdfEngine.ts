import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { BookPage } from '../types/book';
import { buildBookPage } from './textParser';
import { repairPdfLigatures, stripRunningHeadersAndFooters } from './textRepair';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface RawTextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
}

export interface ParsedPdfResult {
  title: string;
  author: string;
  pageCount: number;
  coverDataUrl: string;
  pages: BookPage[];
}

function cleanFileTitle(fileName: string): string {
  return fileName
    .replace(/\.pdf$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function reconstructParagraphs(items: RawTextItem[]): Array<{ text: string; isHeading: boolean }> {
  if (items.length === 0) return [];

  // Filter empty whitespace-only fragments while preserving meaningful gaps
  const filtered = items.filter((item) => item.str.trim().length > 0);
  if (filtered.length === 0) return [];

  // Estimate median body font size on this page for heading and drop-cap detection
  const sizes = filtered
    .map((item) => Math.round(item.fontSize * 10) / 10)
    .filter((s) => s > 4)
    .sort((a, b) => a - b);
  const medianFont = sizes.length > 0 ? sizes[Math.floor(sizes.length / 2)] : 12;

  // Detect and reattach oversized drop-cap letters (e.g. tall "W" next to "e all know...")
  // so they join the top line of their paragraph instead of merging into line 2 as a heading.
  const workingItems: RawTextItem[] = filtered.map((item) => ({ ...item }));
  const consumedIndices = new Set<number>();

  for (let i = 0; i < workingItems.length; i++) {
    const cap = workingItems[i];
    const capText = cap.str.trim();
    if (!/^[A-Z]$/.test(capText)) continue;
    if (cap.fontSize < medianFont * 1.65) continue;

    const capRight = cap.x + Math.max(cap.width, cap.fontSize * 0.45);
    const overlapping: Array<{ idx: number; item: RawTextItem }> = [];

    for (let j = 0; j < workingItems.length; j++) {
      if (j === i || consumedIndices.has(j)) continue;
      const other = workingItems[j];
      if (other.fontSize >= medianFont * 1.45) continue;
      const toTheRight =
        other.x >= cap.x + Math.max(2, cap.width * 0.35) &&
        other.x - capRight <= medianFont * 3.5;
      const verticalOverlap =
        other.y >= cap.y - medianFont * 0.55 &&
        other.y <= cap.y + cap.fontSize * 1.35;
      if (toTheRight && verticalOverlap) {
        overlapping.push({ idx: j, item: other });
      }
    }

    if (overlapping.length === 0) continue;

    // Pick the topmost, leftmost overlapping body item (line 1 beside the drop cap)
    overlapping.sort((a, b) => {
      const yDiff = b.item.y - a.item.y;
      if (Math.abs(yDiff) > Math.max(3, medianFont * 0.45)) return yDiff;
      return a.item.x - b.item.x;
    });

    const topTarget = overlapping[0].item;
    const topText = topTarget.str.trimStart();
    const hasLowercaseContinuation = /^[a-z]/.test(topText);
    const distinctLineCount = new Set(
      overlapping.map((o) => Math.round(o.item.y / Math.max(4, medianFont * 0.6)))
    ).size;

    if (hasLowercaseContinuation || distinctLineCount >= 2) {
      const gap = topTarget.x - capRight;
      const joinWithoutSpace = hasLowercaseContinuation || gap <= medianFont * 0.65;
      topTarget.str = joinWithoutSpace ? `${capText}${topText}` : `${capText} ${topText}`;
      consumedIndices.add(i);
    }
  }

  const normalizedItems = workingItems.filter((_, idx) => !consumedIndices.has(idx));

  // Group items into visual lines by similar Y baseline (PDF origin is bottom-left)
  const sorted = [...normalizedItems].sort((a, b) => {
    const yDiff = b.y - a.y;
    if (Math.abs(yDiff) > Math.max(3, medianFont * 0.45)) {
      return yDiff;
    }
    return a.x - b.x;
  });

  interface VisualLine {
    y: number;
    fontSize: number;
    text: string;
    xStart: number;
  }

  const lines: VisualLine[] = [];
  for (const item of sorted) {
    const lastLine = lines[lines.length - 1];
    if (
      lastLine &&
      Math.abs(lastLine.y - item.y) <= Math.max(3, Math.min(lastLine.fontSize, item.fontSize) * 0.55)
    ) {
      // Join fragments on the same visual line with a smart space check
      const needsSpace =
        lastLine.text.length > 0 &&
        !lastLine.text.endsWith(' ') &&
        !item.str.startsWith(' ') &&
        !/^[,.;:!?)}\]]/.test(item.str);
      lastLine.text = needsSpace ? `${lastLine.text} ${item.str.trim()}` : `${lastLine.text}${item.str.trim()}`;
      lastLine.fontSize = Math.max(lastLine.fontSize, item.fontSize);
    } else {
      lines.push({
        y: item.y,
        fontSize: item.fontSize,
        text: item.str.trim(),
        xStart: item.x,
      });
    }
  }

  // Merge visual lines into paragraphs using vertical gap and heading heuristics
  const lineGaps: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const gap = lines[i - 1].y - lines[i].y;
    if (gap > 2 && gap < medianFont * 4) {
      lineGaps.push(gap);
    }
  }
  lineGaps.sort((a, b) => a - b);
  const normalLineGap =
    lineGaps.length > 0 ? lineGaps[Math.floor(lineGaps.length / 2)] : medianFont * 1.35;

  const paragraphs: Array<{ text: string; isHeading: boolean }> = [];
  let currentText = '';
  let currentHeading = false;

  const flush = () => {
    const trimmed = repairPdfLigatures(currentText.replace(/\s+/g, ' ').trim());
    if (trimmed) {
      paragraphs.push({ text: trimmed, isHeading: currentHeading });
    }
    currentText = '';
    currentHeading = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isLineHeading =
      line.fontSize >= medianFont * 1.24 && line.text.length <= 120 && !/[.!?]$/.test(line.text);

    if (!currentText) {
      currentText = line.text;
      currentHeading = isLineHeading;
      continue;
    }

    const prevLine = lines[i - 1];
    const gap = prevLine.y - line.y;
    const isBigGap = gap > Math.max(normalLineGap * 1.38, medianFont * 1.85);
    const isBullet = /^[•\-–—*]\s+|^\d+[.)]\s+/.test(line.text);
    const prevEndedSentence = /[.!?]["'”’)]*$/.test(prevLine.text);
    const indentJump = line.xStart - prevLine.xStart > medianFont * 1.4 && prevEndedSentence;

    if (isLineHeading || currentHeading || isBigGap || isBullet || indentJump) {
      flush();
      currentText = line.text;
      currentHeading = isLineHeading;
      continue;
    }

    // De-hyphenate wrapped words ("won-\nderful" -> "wonderful")
    if (/[A-Za-z]-$/.test(currentText) && /^[a-z]/.test(line.text)) {
      currentText = currentText.slice(0, -1) + line.text;
    } else {
      currentText = `${currentText} ${line.text}`;
    }
  }

  flush();
  return paragraphs;
}

export async function parsePdfFile(
  buffer: ArrayBuffer,
  fileName: string,
  onProgress?: (current: number, total: number) => void
): Promise<ParsedPdfResult> {
  // Clone buffer because pdf.js transfers/detaches the ArrayBuffer it receives
  const copy = buffer.slice(0);
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(copy) });
  const pdf = await loadingTask.promise;

  let title = cleanFileTitle(fileName) || 'Untitled PDF';
  let author = 'Imported PDF';

  try {
    const meta = await pdf.getMetadata();
    const info = meta.info as Record<string, unknown> | undefined;
    if (info && typeof info.Title === 'string' && info.Title.trim().length > 1) {
      title = info.Title.trim();
    }
    if (info && typeof info.Author === 'string' && info.Author.trim().length > 0) {
      author = info.Author.trim();
    }
  } catch {
    // Metadata optional
  }

  // Generate crisp thumbnail of page 1 for the library shelf
  let coverDataUrl = '';
  try {
    const firstPage = await pdf.getPage(1);
    const baseViewport = firstPage.getViewport({ scale: 1 });
    const targetWidth = 420;
    const scale = targetWidth / Math.max(1, baseViewport.width);
    const viewport = firstPage.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await firstPage.render({
        canvas,
        canvasContext: ctx,
        viewport,
      }).promise;
      coverDataUrl = canvas.toDataURL('image/jpeg', 0.82);
    }
  } catch {
    coverDataUrl = '';
  }

  const totalPages = pdf.numPages;
  const pages: BookPage[] = [];

  for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const content = await page.getTextContent();
    const rawItems: RawTextItem[] = [];

    for (const item of content.items) {
      if ('str' in item && typeof item.str === 'string') {
        const tx = item.transform;
        const fontSize = Math.hypot(tx[0], tx[1]) || item.height || 12;
        rawItems.push({
          str: repairPdfLigatures(item.str),
          x: tx[4],
          y: tx[5],
          width: item.width,
          height: item.height || fontSize,
          fontSize,
        });
      }
    }

    const paragraphs = reconstructParagraphs(rawItems);
    const pageTitle = paragraphs.find((p) => p.isHeading)?.text;
    pages.push(buildBookPage(pageNum, paragraphs, pageTitle));

    if (onProgress && (pageNum === totalPages || pageNum % 3 === 0 || pageNum === 1)) {
      onProgress(pageNum, totalPages);
    }
  }

  await loadingTask.destroy();

  const cleaned = stripRunningHeadersAndFooters(pages, {
    bookTitle: title,
    bookAuthor: author,
  });

  return {
    title,
    author,
    pageCount: totalPages,
    coverDataUrl,
    pages: cleaned.pages,
  };
}

export interface PdfOverlayBox {
  id: string;
  text: string;
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
  sentenceIndex: number;
  wordIndex: number;
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export async function renderPdfPageToCanvas(
  pdfBuffer: ArrayBuffer,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  maxWidth: number
): Promise<void> {
  await renderPdfPageWithOverlay(pdfBuffer, pageNumber, canvas, maxWidth);
}

export async function renderPdfPageWithOverlay(
  pdfBuffer: ArrayBuffer,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  maxWidth: number,
  sentences?: Array<{ index: number; words: Array<{ text: string }> }>
): Promise<PdfOverlayBox[]> {
  const copy = pdfBuffer.slice(0);
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(copy) });
  const pdf = await loadingTask.promise;

  try {
    const clampedPage = Math.max(1, Math.min(pdf.numPages, pageNumber));
    const page = await pdf.getPage(clampedPage);
    const baseViewport = page.getViewport({ scale: 1 });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssScale = Math.max(0.4, Math.min(2.2, maxWidth / Math.max(1, baseViewport.width)));
    const viewport = page.getViewport({ scale: cssScale * dpr });

    const cssWidth = baseViewport.width * cssScale;
    const cssHeight = baseViewport.height * cssScale;

    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    canvas.style.width = `${Math.round(cssWidth)}px`;
    canvas.style.height = `${Math.round(cssHeight)}px`;

    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({
        canvas,
        canvasContext: ctx,
        viewport,
      }).promise;
    }

    // Build scaled interactive overlay boxes mapped to sentence/word indices
    const overlayBoxes: PdfOverlayBox[] = [];
    if (sentences && sentences.length > 0) {
      const flatWords: Array<{
        norm: string;
        sentenceIndex: number;
        wordIndex: number;
      }> = [];
      for (const s of sentences) {
        s.words.forEach((w, wIdx) => {
          flatWords.push({
            norm: normalizeToken(w.text),
            sentenceIndex: s.index,
            wordIndex: wIdx,
          });
        });
      }

      const content = await page.getTextContent();
      const cssViewport = page.getViewport({ scale: cssScale });
      let cursor = 0;

      for (let idx = 0; idx < content.items.length; idx++) {
        const item = content.items[idx];
        if (!('str' in item) || typeof item.str !== 'string') continue;
        const rawText = item.str;
        if (!rawText.trim()) continue;

        const tx = pdfjsLib.Util.transform(cssViewport.transform, item.transform);
        const fontHeight = Math.max(8, Math.hypot(tx[2], tx[3]) || item.height * cssScale || 12);
        const totalWidth = Math.max(4, item.width * cssScale);
        const xBase = tx[4];
        const yTop = tx[5] - fontHeight * 0.88;

        // Split run into individual words proportionally by character count for crisp word highlighting
        const regex = /\S+/g;
        let match: RegExpExecArray | null;
        const denom = Math.max(1, rawText.length);

        while ((match = regex.exec(rawText)) !== null) {
          const wordText = match[0];
          const norm = normalizeToken(wordText);
          let matchedSentence = -1;
          let matchedWord = -1;

          // Search ahead modestly from cursor to keep sequential alignment tight
          for (let look = 0; look < 14 && cursor + look < flatWords.length; look++) {
            const candidate = flatWords[cursor + look];
            if (norm && candidate.norm === norm) {
              matchedSentence = candidate.sentenceIndex;
              matchedWord = candidate.wordIndex;
              cursor = cursor + look + 1;
              break;
            }
          }

          if (matchedSentence === -1 && norm.length >= 2) {
            for (let back = Math.max(0, cursor - 4); back < Math.min(flatWords.length, cursor + 24); back++) {
              const candidate = flatWords[back];
              if (candidate.norm && (candidate.norm.includes(norm) || norm.includes(candidate.norm))) {
                matchedSentence = candidate.sentenceIndex;
                matchedWord = candidate.wordIndex;
                break;
              }
            }
          }

          const startFrac = match.index / denom;
          const endFrac = (match.index + wordText.length) / denom;
          const left = xBase + totalWidth * startFrac;
          const width = Math.max(4, totalWidth * (endFrac - startFrac));

          overlayBoxes.push({
            id: `${idx}-${match.index}`,
            text: wordText,
            leftPct: (left / cssWidth) * 100,
            topPct: (yTop / cssHeight) * 100,
            widthPct: (width / cssWidth) * 100,
            heightPct: ((fontHeight * 1.18) / cssHeight) * 100,
            sentenceIndex: matchedSentence,
            wordIndex: matchedWord,
          });
        }
      }
    }

    return overlayBoxes;
  } finally {
    await loadingTask.destroy();
  }
}
