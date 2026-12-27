import type { BookFormat, BookPage } from '../types/book';
import { buildBookPage } from './textParser';

export interface RawParagraph {
  text: string;
  isHeading: boolean;
}

export interface ParsedDocumentResult {
  format: BookFormat;
  title: string;
  author: string;
  pageCount: number;
  coverDataUrl: string;
  coverTone?: string;
  pages: BookPage[];
}

export const SUPPORTED_FORMATS_LABEL = 'PDF, EPUB, Word (.docx), TXT, Markdown, HTML, RTF';

export const ACCEPTED_FILE_INPUT = [
  '.pdf',
  '.epub',
  '.docx',
  '.txt',
  '.text',
  '.md',
  '.markdown',
  '.html',
  '.htm',
  '.xhtml',
  '.rtf',
  'application/pdf',
  'application/epub+zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
  'text/html',
  'application/rtf',
  'text/rtf',
].join(',');

const COVER_TONES: Record<BookFormat, string> = {
  pdf: 'from-stone-700 to-stone-900',
  epub: 'from-emerald-800 to-teal-950',
  docx: 'from-blue-800 to-slate-900',
  txt: 'from-zinc-700 to-neutral-900',
  md: 'from-indigo-800 to-slate-950',
  html: 'from-amber-800 to-stone-900',
  rtf: 'from-rose-900 to-stone-950',
};

const FORMAT_LABELS: Record<BookFormat, string> = {
  pdf: 'PDF',
  epub: 'EPUB',
  docx: 'Word',
  txt: 'Text',
  md: 'Markdown',
  html: 'Web Page',
  rtf: 'RTF',
};

export function getFormatLabel(format?: BookFormat): string {
  if (!format) return 'PDF';
  return FORMAT_LABELS[format] ?? 'Book';
}

export function detectDocumentFormat(fileName: string, mimeType = ''): BookFormat | null {
  const lower = fileName.toLowerCase().trim();
  const mime = mimeType.toLowerCase().trim();

  if (lower.endsWith('.pdf') || mime === 'application/pdf') return 'pdf';
  if (lower.endsWith('.epub') || mime === 'application/epub+zip') return 'epub';
  if (
    lower.endsWith('.docx') ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ) {
    return 'docx';
  }
  if (lower.endsWith('.doc') || mime === 'application/msword') return null;
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || mime === 'text/markdown') return 'md';
  if (
    lower.endsWith('.html') ||
    lower.endsWith('.htm') ||
    lower.endsWith('.xhtml') ||
    mime === 'text/html' ||
    mime === 'application/xhtml+xml'
  ) {
    return 'html';
  }
  if (lower.endsWith('.rtf') || mime === 'application/rtf' || mime === 'text/rtf') return 'rtf';
  if (lower.endsWith('.txt') || lower.endsWith('.text') || mime === 'text/plain') return 'txt';

  return null;
}

export function cleanDocumentTitle(fileName: string): string {
  return (
    fileName
      .replace(/\.(pdf|epub|docx|txt|text|md|markdown|html|htm|xhtml|rtf)$/i, '')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Untitled Book'
  );
}

function decodeTextBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  // Check UTF-16 BOMs if present
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/^\uFEFF/, '');
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&rsquo;/gi, '’')
    .replace(/&lsquo;/gi, '‘')
    .replace(/&rdquo;/gi, '”')
    .replace(/&ldquo;/gi, '“')
    .replace(/&#(\d+);/g, (_, num) => {
      const code = Number(num);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

/**
 * Splits a list of paragraphs into comfortable book-like pages (~380 words each),
 * starting a new page before major headings once the current page already has content.
 */
export function paginateParagraphs(
  paragraphs: RawParagraph[],
  startPageNumber = 1,
  targetWordsPerPage = 380,
  chapterTitle?: string
): BookPage[] {
  const cleaned = paragraphs
    .map((p) => ({
      text: p.text.replace(/\s+/g, ' ').trim(),
      isHeading: p.isHeading,
    }))
    .filter((p) => p.text.length > 0);

  if (cleaned.length === 0) return [];

  const pages: BookPage[] = [];
  let bucket: RawParagraph[] = [];
  let bucketWords = 0;

  const flush = (partIndex: number) => {
    if (bucket.length === 0) return;
    const firstHeading = bucket.find((p) => p.isHeading)?.text;
    const title =
      partIndex === 0
        ? firstHeading || chapterTitle
        : chapterTitle
          ? `${chapterTitle} (cont.)`
          : firstHeading;
    pages.push(buildBookPage(startPageNumber + pages.length, bucket, title));
    bucket = [];
    bucketWords = 0;
  };

  for (const para of cleaned) {
    const words = countWords(para.text);
    const shouldBreakForHeading =
      para.isHeading && bucket.length > 0 && bucketWords >= Math.round(targetWordsPerPage * 0.45);
    const shouldBreakForLength =
      bucket.length > 0 && bucketWords + words > targetWordsPerPage && bucketWords >= 120;

    if (shouldBreakForHeading || shouldBreakForLength) {
      flush(pages.length);
    }

    bucket.push(para);
    bucketWords += words;
  }

  flush(pages.length);
  return pages;
}

export function extractParagraphsFromHtml(html: string): {
  title?: string;
  paragraphs: RawParagraph[];
} {
  // Use browser DOMParser when available for accurate XHTML/HTML handling
  if (typeof DOMParser !== 'undefined') {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const titleText = doc.querySelector('title')?.textContent?.trim() || undefined;

    for (const el of doc.querySelectorAll('script, style, noscript, svg, iframe, nav, footer')) {
      el.remove();
    }

    const paragraphs: RawParagraph[] = [];
    const blockSelector = 'h1, h2, h3, h4, h5, h6, p, li, blockquote, pre';
    const blocks = doc.body?.querySelectorAll(blockSelector) ?? [];

    for (const el of blocks) {
      // Avoid duplicating nested <p> inside <li> or <blockquote>
      if (el.querySelector('p, h1, h2, h3, h4, h5, h6, li, blockquote')) continue;
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const tag = el.tagName.toLowerCase();
      const isHeading = /^h[1-6]$/.test(tag);
      paragraphs.push({ text, isHeading });
    }

    if (paragraphs.length === 0 && doc.body?.textContent) {
      const fallback = parsePlainTextParagraphs(doc.body.textContent);
      return { title: titleText, paragraphs: fallback };
    }

    return { title: titleText, paragraphs };
  }

  // Pure fallback for non-DOM environments (Node unit tests)
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : undefined;

  const stripped = html
    .replace(/<(script|style|noscript|svg|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n');

  const paragraphs: RawParagraph[] = [];
  const blockRegex = /<(h[1-6]|p|li|blockquote)[^>]*>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = blockRegex.exec(stripped)) !== null) {
    const tag = match[1].toLowerCase();
    const inner = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    if (inner) {
      paragraphs.push({ text: inner, isHeading: /^h[1-6]$/.test(tag) });
    }
  }

  if (paragraphs.length === 0) {
    const plain = decodeHtmlEntities(stripped.replace(/<[^>]+>/g, ' '));
    return { title, paragraphs: parsePlainTextParagraphs(plain) };
  }

  return { title, paragraphs };
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // links -> label
    .replace(/`{1,3}([^`]+)`{1,3}/g, '$1') // inline code
    .replace(/(\*\*|__)(.*?)\1/g, '$2') // bold
    .replace(/(\*|_)(.*?)\1/g, '$2') // italic
    .replace(/~~(.*?)~~/g, '$1') // strikethrough
    .replace(/<[^>]+>/g, '') // inline html
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseMarkdownParagraphs(markdown: string): {
  title?: string;
  paragraphs: RawParagraph[];
} {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const paragraphs: RawParagraph[] = [];
  let buffer: string[] = [];
  let inCodeFence = false;
  let title: string | undefined;

  const flush = () => {
    if (buffer.length === 0) return;
    const text = stripInlineMarkdown(buffer.join(' '));
    if (text) paragraphs.push({ text, isHeading: false });
    buffer = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^```|^~~~/.test(trimmed)) {
      flush();
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    if (!trimmed || /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flush();
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      flush();
      const text = stripInlineMarkdown(headingMatch[2]);
      if (text) {
        if (!title && headingMatch[1].length === 1) title = text;
        paragraphs.push({ text, isHeading: true });
      }
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s*(.*)$/);
    if (quoteMatch) {
      buffer.push(quoteMatch[1]);
      continue;
    }

    const listMatch = trimmed.match(/^(?:[-*+]|\d+\.)\s+(.*)$/);
    if (listMatch) {
      flush();
      const text = stripInlineMarkdown(listMatch[1]);
      if (text) paragraphs.push({ text, isHeading: false });
      continue;
    }

    buffer.push(trimmed);
  }

  flush();
  return { title, paragraphs };
}

export function parsePlainTextParagraphs(raw: string): RawParagraph[] {
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];

  // Split by blank lines first (standard book/article paragraphs)
  const blocks = normalized.split(/\n{2,}/);
  const paragraphs: RawParagraph[] = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;

    // If a block is a single short heading-like line, mark it as a heading
    if (
      lines.length === 1 &&
      lines[0].length <= 80 &&
      /^(chapter|part|book|section|prologue|epilogue|preface)\b/i.test(lines[0])
    ) {
      paragraphs.push({ text: lines[0], isHeading: true });
      continue;
    }

    // Join soft-wrapped prose lines cleanly
    const joined = lines.join(' ').replace(/\s+/g, ' ').trim();
    if (joined) {
      paragraphs.push({ text: joined, isHeading: false });
    }
  }

  return paragraphs;
}

export function parseRtfParagraphs(rtf: string): RawParagraph[] {
  // Remove metadata/header destination groups that shouldn't be narrated
  let cleaned = rtf.replace(/\{\\\*(?:\\[a-z]+[^}]*|[^}]+)\}/gi, ' ');
  cleaned = cleaned.replace(
    /\{\\(?:fonttbl|colortbl|stylesheet|info|pict|header|footer|object)\b[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/gi,
    ' '
  );

  // Convert paragraph breaks & Unicode escapes before stripping remaining control words
  cleaned = cleaned
    .replace(/\\par\b\s?|\\line\b\s?/g, '\n\n')
    .replace(/\\tab\b\s?/g, ' ')
    .replace(/\\u(-?\d+)\??/g, (_, num) => {
      let code = Number(num);
      if (code < 0) code += 65536;
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    })
    .replace(/\\'([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\([\\{}])/g, '$1')
    .replace(/[{}]/g, ' ')
    .replace(/\\[a-z]+-?\d* ?/gi, '');

  return parsePlainTextParagraphs(cleaned);
}

function resolveZipPath(baseDir: string, relativeHref: string): string {
  const cleanHref = relativeHref.split('#')[0].split('?')[0];
  if (!baseDir) return cleanHref.replace(/^\/+/, '');
  const parts = `${baseDir}/${cleanHref}`.split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.join('/');
}

function findZipFile(
  zip: import('jszip'),
  targetPath: string
): import('jszip').JSZipObject | null {
  const direct = zip.file(targetPath);
  if (direct) return direct;
  const decoded = (() => {
    try {
      return decodeURIComponent(targetPath);
    } catch {
      return targetPath;
    }
  })();
  const decodedFile = zip.file(decoded);
  if (decodedFile) return decodedFile;

  const lower = decoded.toLowerCase();
  const matchKey = Object.keys(zip.files).find((k) => k.toLowerCase() === lower);
  return matchKey ? zip.files[matchKey] : null;
}

function guessImageMime(path: string, fallback = 'image/jpeg'): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return fallback;
}

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

export async function parseEpubBuffer(
  buffer: ArrayBuffer,
  fileName: string,
  onProgress?: (current: number, total: number) => void
): Promise<ParsedDocumentResult> {
  const JSZipModule = await import('jszip');
  const JSZip = JSZipModule.default ?? JSZipModule;
  const zip = await JSZip.loadAsync(buffer);

  const containerEntry = findZipFile(zip, 'META-INF/container.xml');
  if (!containerEntry) {
    throw new Error('This EPUB is missing its container metadata (META-INF/container.xml).');
  }
  const containerXml = await containerEntry.async('text');
  const rootfileMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
  if (!rootfileMatch) {
    throw new Error('Could not locate the book package inside this EPUB.');
  }

  const opfPath = rootfileMatch[1];
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const opfEntry = findZipFile(zip, opfPath);
  if (!opfEntry) {
    throw new Error('This EPUB package file could not be opened.');
  }
  const opfXml = await opfEntry.async('text');

  // Parse OPF metadata, manifest items, and spine reading order
  let title = cleanDocumentTitle(fileName);
  let author = 'Imported EPUB';
  const manifest = new Map<string, { href: string; mediaType: string; properties?: string }>();
  const spineIds: string[] = [];
  let coverId: string | undefined;

  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(opfXml, 'application/xml');
    const dcTitle = doc.getElementsByTagNameNS('*', 'title')[0]?.textContent?.trim();
    const dcCreator = doc.getElementsByTagNameNS('*', 'creator')[0]?.textContent?.trim();
    if (dcTitle) title = dcTitle;
    if (dcCreator) author = dcCreator;

    for (const meta of doc.getElementsByTagNameNS('*', 'meta')) {
      if (meta.getAttribute('name')?.toLowerCase() === 'cover') {
        coverId = meta.getAttribute('content') || undefined;
      }
    }

    for (const item of doc.getElementsByTagNameNS('*', 'item')) {
      const id = item.getAttribute('id');
      const href = item.getAttribute('href');
      const mediaType = item.getAttribute('media-type') || '';
      const properties = item.getAttribute('properties') || undefined;
      if (id && href) {
        manifest.set(id, { href, mediaType, properties });
        if (!coverId && properties?.includes('cover-image')) {
          coverId = id;
        }
      }
    }

    for (const itemref of doc.getElementsByTagNameNS('*', 'itemref')) {
      const idref = itemref.getAttribute('idref');
      if (idref) spineIds.push(idref);
    }
  } else {
    const titleMatch = opfXml.match(/<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i);
    const authorMatch = opfXml.match(/<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i);
    if (titleMatch) title = decodeHtmlEntities(titleMatch[1]).trim() || title;
    if (authorMatch) author = decodeHtmlEntities(authorMatch[1]).trim() || author;

    const itemRegex = /<item\b([^>]*?)\/?>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRegex.exec(opfXml)) !== null) {
      const attrs = m[1];
      const id = attrs.match(/\bid=["']([^"']+)["']/i)?.[1];
      const href = attrs.match(/\bhref=["']([^"']+)["']/i)?.[1];
      const mediaType = attrs.match(/\bmedia-type=["']([^"']+)["']/i)?.[1] || '';
      const properties = attrs.match(/\bproperties=["']([^"']+)["']/i)?.[1];
      if (id && href) {
        manifest.set(id, { href, mediaType, properties });
        if (!coverId && properties?.includes('cover-image')) coverId = id;
      }
    }

    const spineRegex = /<itemref\b[^>]*\bidref=["']([^"']+)["']/gi;
    while ((m = spineRegex.exec(opfXml)) !== null) {
      spineIds.push(m[1]);
    }
  }

  // Extract optional cover image
  let coverDataUrl = '';
  if (coverId && manifest.has(coverId)) {
    const coverMeta = manifest.get(coverId)!;
    const coverPath = resolveZipPath(opfDir, coverMeta.href);
    const coverFile = findZipFile(zip, coverPath);
    if (coverFile && coverMeta.mediaType.startsWith('image/')) {
      try {
        const bytes = await coverFile.async('uint8array');
        // Skip oversized raw images to keep IndexedDB nimble
        if (bytes.byteLength > 0 && bytes.byteLength <= 1_500_000) {
          const mime = guessImageMime(coverPath, coverMeta.mediaType);
          coverDataUrl = `data:${mime};base64,${uint8ToBase64(bytes)}`;
        }
      } catch {
        // Non-fatal: fall back to typographic cover
      }
    }
  }

  // Read spine chapters in order
  const chapterEntries = spineIds
    .map((id) => manifest.get(id))
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));

  const pages: BookPage[] = [];
  const totalChapters = Math.max(1, chapterEntries.length);

  for (let i = 0; i < chapterEntries.length; i++) {
    onProgress?.(i + 1, totalChapters);
    const item = chapterEntries[i];
    if (
      item.mediaType &&
      !item.mediaType.includes('html') &&
      !item.mediaType.includes('xml')
    ) {
      continue;
    }

    const fullPath = resolveZipPath(opfDir, item.href);
    const fileEntry = findZipFile(zip, fullPath);
    if (!fileEntry) continue;

    const xhtml = await fileEntry.async('text');
    const extracted = extractParagraphsFromHtml(xhtml);
    if (extracted.paragraphs.length === 0) continue;

    const chapterPages = paginateParagraphs(
      extracted.paragraphs,
      pages.length + 1,
      400,
      extracted.title
    );
    pages.push(...chapterPages);
  }

  if (pages.length === 0) {
    throw new Error('Could not extract readable text from this EPUB (it may be DRM-protected).');
  }

  return {
    format: 'epub',
    title,
    author,
    pageCount: pages.length,
    coverDataUrl,
    coverTone: COVER_TONES.epub,
    pages,
  };
}

export async function parseDocxBuffer(
  buffer: ArrayBuffer,
  fileName: string
): Promise<ParsedDocumentResult> {
  const mammothModule = await import('mammoth');
  const mammoth = mammothModule.default ?? mammothModule;

  let paragraphs: RawParagraph[] = [];
  try {
    const htmlResult = await mammoth.convertToHtml({ arrayBuffer: buffer });
    if (htmlResult.value) {
      paragraphs = extractParagraphsFromHtml(htmlResult.value).paragraphs;
    }
  } catch {
    // Fallback to raw text below
  }

  if (paragraphs.length === 0) {
    const rawResult = await mammoth.extractRawText({ arrayBuffer: buffer });
    paragraphs = parsePlainTextParagraphs(rawResult.value || '');
  }

  const pages = paginateParagraphs(paragraphs, 1, 380);
  if (pages.length === 0) {
    throw new Error('This Word document appears to be empty.');
  }

  return {
    format: 'docx',
    title: cleanDocumentTitle(fileName),
    author: 'Word Document',
    pageCount: pages.length,
    coverDataUrl: '',
    coverTone: COVER_TONES.docx,
    pages,
  };
}

export async function parseDocumentFile(
  buffer: ArrayBuffer,
  fileName: string,
  mimeType = '',
  onProgress?: (current: number, total: number) => void
): Promise<ParsedDocumentResult> {
  const lower = fileName.toLowerCase().trim();
  if (lower.endsWith('.doc') && !lower.endsWith('.docx')) {
    throw new Error(
      'Older binary .doc files are not supported in the browser yet. Please save it as .docx or PDF and import again.'
    );
  }

  const format = detectDocumentFormat(fileName, mimeType);
  if (!format) {
    throw new Error(`Unsupported file type. Spoken Folio supports ${SUPPORTED_FORMATS_LABEL}.`);
  }

  if (format === 'pdf') {
    const { parsePdfFile } = await import('./pdfEngine');
    const parsed = await parsePdfFile(buffer, fileName, onProgress);
    return {
      format: 'pdf',
      title: parsed.title,
      author: parsed.author,
      pageCount: parsed.pageCount,
      coverDataUrl: parsed.coverDataUrl,
      coverTone: COVER_TONES.pdf,
      pages: parsed.pages,
    };
  }

  if (format === 'epub') {
    return parseEpubBuffer(buffer, fileName, onProgress);
  }

  if (format === 'docx') {
    onProgress?.(1, 1);
    return parseDocxBuffer(buffer, fileName);
  }

  onProgress?.(1, 1);
  const text = decodeTextBuffer(buffer);
  let title = cleanDocumentTitle(fileName);
  let paragraphs: RawParagraph[] = [];

  if (format === 'md') {
    const parsed = parseMarkdownParagraphs(text);
    if (parsed.title) title = parsed.title;
    paragraphs = parsed.paragraphs;
  } else if (format === 'html') {
    const parsed = extractParagraphsFromHtml(text);
    if (parsed.title) title = parsed.title;
    paragraphs = parsed.paragraphs;
  } else if (format === 'rtf') {
    paragraphs = parseRtfParagraphs(text);
  } else {
    paragraphs = parsePlainTextParagraphs(text);
  }

  const pages = paginateParagraphs(paragraphs, 1, 380);
  if (pages.length === 0) {
    throw new Error(`Could not find readable text in this ${FORMAT_LABELS[format]} file.`);
  }

  return {
    format,
    title,
    author: FORMAT_LABELS[format],
    pageCount: pages.length,
    coverDataUrl: '',
    coverTone: COVER_TONES[format],
    pages,
  };
}
