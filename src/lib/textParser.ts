import type { BookPage, ReaderParagraph, ReaderSentence, WordToken } from '../types/book';

const ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'vs',
  'etc',
  'e.g',
  'i.e',
  'no',
  'fig',
  'vol',
  'ch',
  'jan',
  'feb',
  'mar',
  'apr',
  'jun',
  'jul',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
]);

export function tokenizeWords(sentence: string): WordToken[] {
  const tokens: WordToken[] = [];
  const regex = /\S+/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(sentence)) !== null) {
    const word = match[0];
    const start = match.index;
    const end = start + word.length;
    // Estimate relative duration weight by readable characters plus punctuation pauses
    const alphaLen = word.replace(/[^a-zA-Z0-9]/g, '').length;
    let weight = Math.max(2.1, alphaLen * 0.85 + 1.2);
    if (/[.!?]["'”’)]*$/.test(word)) {
      weight += 3.8;
    } else if (/[,;:]["'”’)]*$/.test(word)) {
      weight += 2.2;
    } else if (/[-—–]$/.test(word)) {
      weight += 1.4;
    }
    tokens.push({ text: word, start, end, weight });
  }

  return tokens;
}

export function splitParagraphIntoSentences(paragraph: string): string[] {
  const cleaned = paragraph.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];

  const result: string[] = [];
  let current = '';

  const parts = cleaned.split(/(?<=[.!?])(?:["'”’)\]]*)\s+(?=[A-Z0-9"'“‘(\[])/);

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].trim();
    if (!part) continue;

    if (current) {
      // Check if previous chunk ended with an abbreviation like "Mr." or single initial "H."
      const lastWordMatch = current.match(/([A-Za-z.]+)[.!?]["'”’)\]]*$/);
      const token = lastWordMatch ? lastWordMatch[1].toLowerCase().replace(/\.$/, '') : '';
      const isInitial = token.length === 1 && /^[a-z]$/.test(token);
      if (ABBREVIATIONS.has(token) || isInitial) {
        current = `${current} ${part}`;
        continue;
      }
      result.push(current);
      current = part;
    } else {
      current = part;
    }
  }

  if (current) {
    result.push(current);
  }

  // Soft-split excessively long sentences (over ~340 chars) at clause punctuation for smooth narration
  const balanced: string[] = [];
  for (const s of result) {
    if (s.length <= 360) {
      balanced.push(s);
      continue;
    }
    const clauses = s.split(/(?<=[;:])\s+/);
    let buffer = '';
    for (const clause of clauses) {
      if (buffer && buffer.length + clause.length > 320) {
        balanced.push(buffer.trim());
        buffer = clause;
      } else {
        buffer = buffer ? `${buffer} ${clause}` : clause;
      }
    }
    if (buffer.trim()) {
      balanced.push(buffer.trim());
    }
  }

  return balanced;
}

export function buildBookPage(
  pageNumber: number,
  rawParagraphs: Array<{ text: string; isHeading?: boolean }>,
  title?: string
): BookPage {
  const paragraphs: ReaderParagraph[] = [];
  const sentences: ReaderSentence[] = [];
  let sentenceCounter = 0;

  rawParagraphs.forEach((raw, pIdx) => {
    const normalized = raw.text.replace(/\s+/g, ' ').trim();
    if (!normalized) return;

    const isHeading = Boolean(raw.isHeading);
    const sentenceTexts = isHeading
      ? [normalized]
      : splitParagraphIntoSentences(normalized);

    const pSentences: ReaderSentence[] = sentenceTexts.map((text) => {
      const sentence: ReaderSentence = {
        index: sentenceCounter,
        paragraphIndex: pIdx,
        text,
        words: tokenizeWords(text),
      };
      sentenceCounter += 1;
      sentences.push(sentence);
      return sentence;
    });

    paragraphs.push({
      index: paragraphs.length,
      isHeading,
      sentences: pSentences,
    });
  });

  return {
    pageNumber,
    title,
    rawText: paragraphs
      .map((p) => p.sentences.map((s) => s.text).join(' '))
      .join('\n\n'),
    paragraphs,
    sentences,
  };
}

/**
 * Find the word token index matching a character offset from SpeechSynthesis boundary events.
 */
export function findWordIndexAtChar(words: WordToken[], charIndex: number): number {
  if (words.length === 0) return -1;
  for (let i = 0; i < words.length; i++) {
    if (charIndex < words[i].end) {
      return i;
    }
  }
  return words.length - 1;
}

/**
 * Map normalized playback progress (0..1) inside an audio clip onto a word index using weighted word lengths.
 */
export function findWordIndexAtProgress(words: WordToken[], progress: number): number {
  if (words.length === 0) return -1;
  const clamped = Math.max(0, Math.min(0.9999, progress));
  const totalWeight = words.reduce((acc, w) => acc + w.weight, 0);
  if (totalWeight <= 0) return 0;

  let cursor = 0;
  const target = clamped * totalWeight;
  for (let i = 0; i < words.length; i++) {
    cursor += words[i].weight;
    if (target <= cursor) {
      return i;
    }
  }
  return words.length - 1;
}

export function estimateReadingMinutes(pages: BookPage[], wordsPerMinute = 155): number {
  const words = pages.reduce(
    (sum, p) => sum + p.sentences.reduce((sSum, s) => sSum + s.words.length, 0),
    0
  );
  return Math.max(1, Math.round(words / wordsPerMinute));
}

function normalizeMatchText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Locate the sentence and starting word index matching a user-selected snippet on a page.
 */
export function findPositionForSelection(
  page: BookPage,
  selectedText: string
): { sentenceIndex: number; wordIndex: number } | null {
  const cleanQuery = normalizeMatchText(selectedText);
  if (!cleanQuery) return null;

  const queryWords = cleanQuery.split(' ').filter(Boolean);
  if (queryWords.length === 0) return null;

  // 1) Exact substring match inside a single sentence
  for (const sentence of page.sentences) {
    const cleanSentence = normalizeMatchText(sentence.text);
    const idx = cleanSentence.indexOf(cleanQuery);
    if (idx !== -1) {
      const before = cleanSentence.slice(0, idx).trim();
      const wordOffset = before ? before.split(' ').length : 0;
      return {
        sentenceIndex: sentence.index,
        wordIndex: Math.min(Math.max(0, sentence.words.length - 1), wordOffset),
      };
    }
  }

  // 2) Prefix match using the first 2-4 words (handles selections that span two sentences)
  const prefixSize = Math.min(4, queryWords.length);
  for (let size = prefixSize; size >= 1; size--) {
    const snippet = queryWords.slice(0, size).join(' ');
    if (snippet.length < 3) continue;
    for (const sentence of page.sentences) {
      const cleanSentence = normalizeMatchText(sentence.text);
      const idx = cleanSentence.indexOf(snippet);
      if (idx !== -1) {
        const before = cleanSentence.slice(0, idx).trim();
        const wordOffset = before ? before.split(' ').length : 0;
        return {
          sentenceIndex: sentence.index,
          wordIndex: Math.min(Math.max(0, sentence.words.length - 1), wordOffset),
        };
      }
    }
  }

  return null;
}
