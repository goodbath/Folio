import type { BookPage } from '../types/book';
import { buildBookPage } from './textParser';

// Missing-ToUnicode glyphs commonly emitted by PDF subset fonts for typographic
// ligatures (Th, ft, fi, fl, ff, ffi, ffl). CoreText on iOS renders PUA / control /
// unassigned glyphs as a hollow vertical box (▯).
const BROKEN_CHAR =
  '[\\uFFFD\\uFFF0-\\uFFFC\\uE000-\\uF8FF\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F\\u25A1\\u25AF]';

const HAS_BROKEN_OR_LIGATURE_RE = new RegExp(
  `[\\uFB00-\\uFB06\\u00AD\\u00A0\\u200B-\\u200D\\uFEFF]|${BROKEN_CHAR}`
);

const UNICODE_LIGATURE_MAP: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
};

// High-confidence English word-fragment replacements containing a broken ligature glyph.
// Each entry matches [prefix] + BROKEN_CHAR + [suffix] with word boundaries where needed.
const BROKEN_LIGATURE_RULES: Array<[RegExp, string]> = [
  // ---- Capitalized Th ligature (Adobe/Minion/InDesign fonts encode capital Th as one glyph) ----
  [
    new RegExp(
      `(^|[\\s"'“‘(\\[—–-])${BROKEN_CHAR}(at(?:['’](?:s|ll|d))?|e|ey(?:['’](?:re|ll|ve|d))?|eir|eirs|em|emselves|en|ere(?:['’](?:s|re|ll|d))?|erefore|ese|is|ose|ough|ought|oughts|rough|roughout|ink|inks|inking|ing|ings|ree|ank|anks|anked|anking|ankful|us|an|om|row|rows|rown|rowing|rew|under|ursday|eat|eater|eatre|eory|eories|esis|irst|irsty|orn|orns|read|reads|reat|reats|reaten|reatened|rill|rills|roat|rone|umb|umbs)\\b`,
      'gi'
    ),
    '$1Th$2',
  ],

  // ---- ffi / ffl ligatures (run before ft/ff so "waffle"/"office" never match shorter stems) ----
  [new RegExp(`\\b(o)${BROKEN_CHAR}(ce|ces|cer|cers|cial|cially|cials)(?![A-Za-z])`, 'gi'), '$1ffi$2'],
  [new RegExp(`\\b(e)${BROKEN_CHAR}(cient|ciently|ciency)(?![A-Za-z])`, 'gi'), '$1ffi$2'],
  [new RegExp(`\\b(di)${BROKEN_CHAR}(cult|culty|culties)(?![A-Za-z])`, 'gi'), '$1ffi$2'],
  [new RegExp(`\\b(su)${BROKEN_CHAR}(cient|ciently)(?![A-Za-z])`, 'gi'), '$1ffi$2'],
  [new RegExp(`\\b(tra)${BROKEN_CHAR}(c|cked|cking)(?![A-Za-z])`, 'gi'), '$1ffi$2'],
  [new RegExp(`\\b(o)${BROKEN_CHAR}(ine)(?![A-Za-z])`, 'gi'), '$1ffl$2'],
  [new RegExp(`\\b(ba|bu|ra|shu|scu|wa|mu)${BROKEN_CHAR}(e|es|ed|ing)(?![A-Za-z])`, 'gi'), '$1ffl$2'],

  // ---- ft ligature (gift, gifts, gift-giving, left, soft, after, often, shift, lift, etc.) ----
  [new RegExp(`\\b(gi)${BROKEN_CHAR}(s|ed|ing|able|wrap)?(?![A-Za-z])`, 'gi'), '$1ft$2'],
  [new RegExp(`\\b(a)${BROKEN_CHAR}(er(?:ward|wards|noon|noons|math|thought|life|burn|shock|effect|effects|taste|glow|care)?|s)?(?![A-Za-z])`, 'gi'), '$1ft$2'],
  [new RegExp(`\\b(herea|therea)${BROKEN_CHAR}(er)(?![A-Za-z])`, 'gi'), '$1ft$2'],
  [new RegExp(`\\b(o)${BROKEN_CHAR}(en|entimes)(?![A-Za-z])`, 'gi'), '$1ft$2'],
  [new RegExp(`\\b(le)${BROKEN_CHAR}(s|over|overs|ward|wards|ist|hand|handed)?(?![A-Za-z])`, 'gi'), '$1ft$2'],
  [new RegExp(`\\b(so)${BROKEN_CHAR}(er|est|ly|en|ens|ened|ening|ness|ware|ball|y|s)?(?![A-Za-z])`, 'gi'), '$1ft$2'],
  [new RegExp(`\\b(li|upli|shi|dri|cra|dra|sha|lo|ra|wa|tu)${BROKEN_CHAR}(s|ed|ing|er|ers|y|ier|iest|off|sman|wood)?(?![A-Za-z])`, 'gi'), '$1ft$2'],
  [new RegExp(`\\b(swi|de)${BROKEN_CHAR}(ly|ness|er|est)?(?![A-Za-z])`, 'gi'), '$1ft$2'],
  [new RegExp(`\\b(fi)${BROKEN_CHAR}(y|ieth|een|eenth)(?![A-Za-z])`, 'gi'), '$1ft$2'],
  [new RegExp(`\\b(the|he|ri|cle)${BROKEN_CHAR}(s|y)?(?![A-Za-z])`, 'gi'), '$1ft$2'],

  // ---- ff ligature ----
  [new RegExp(`\\b(di)${BROKEN_CHAR}(er|ers|ered|ering|erent|erently|erence|erences)(?![A-Za-z])`, 'gi'), '$1ff$2'],
  [new RegExp(`\\b(e)${BROKEN_CHAR}(ect|ects|ected|ecting|ective|ectively|ectiveness|ort|orts|ortless|ortlessly)(?![A-Za-z])`, 'gi'), '$1ff$2'],
  [new RegExp(`\\b(a)${BROKEN_CHAR}(ect|ects|ected|ecting|ection|ord|ords|orded|ordable|air|airs|irm|irmed|irmation)(?![A-Za-z])`, 'gi'), '$1ff$2'],
  [new RegExp(`\\b(o)${BROKEN_CHAR}(er|ers|ered|ering|ice|ices|icer|icers|icial|icially|icials|s|set|sets|line|spring|stage|beat|guard)?(?![A-Za-z])`, 'gi'), '$1ff$2'],
  [new RegExp(`\\b(su)${BROKEN_CHAR}(er|ers|ered|ering)(?![A-Za-z])`, 'gi'), '$1ff$2'],
  [new RegExp(`\\b(co)${BROKEN_CHAR}(ee|ees)(?![A-Za-z])`, 'gi'), '$1ff$2'],
  [new RegExp(`\\b(stu|bu|cu|pu|ru|cli|sti|sni|whi|blo|gru|flu)${BROKEN_CHAR}(s|ed|ing|er|ers|y)?(?![A-Za-z])`, 'gi'), '$1ff$2'],

  // ---- fi ligature ----
  [
    new RegExp(
      `\\b${BROKEN_CHAR}(rst|nd|nds|nding|ve|ne|ner|nest|nely|re|res|red|ring|ll|lls|lled|lling|t|ts|tted|tting|x|xes|xed|xing|nal|nally|nish|nished|nishing|gure|gures|gured|guring|ght|ghts|ghting|eld|elds|lm|lms|rm|rmly|sh|nger|ngers|nancial|nance|ction|fty|fteen|zz|ve|rework|reworks)\\b`,
      'gi'
    ),
    'fi$1',
  ],
  [new RegExp(`\\b(de|re|con)${BROKEN_CHAR}(ne|nes|ned|ning|nite|nitely|nition|dence|dent|dently|rm|rms|rmed|rming|ne|ned)\\b`, 'gi'), '$1fi$2'],
  [new RegExp(`\\b(bene)${BROKEN_CHAR}(t|ts|tted|tting|cial)\\b`, 'gi'), '$1fi$2'],
  [new RegExp(`\\b(speci|signi|pro|terri|horri|magni|scienti|paci|arti)${BROKEN_CHAR}(c|cally|cation|cations|t|ts|le|les|ed|er)?\\b`, 'gi'), '$1fi$2'],
  [new RegExp(`\\b(veri|identi|justi|simpli|ampli|quali|satis|noti|modi|classi|certi|clari|magni|glori|terri)${BROKEN_CHAR}(ed|es|er|ing|cation)?\\b`, 'gi'), '$1fi$2'],
  [new RegExp(`\\b(sel)${BROKEN_CHAR}(sh|shly|shness)\\b`, 'gi'), '$1fi$2'],
  [new RegExp(`\\b(in)${BROKEN_CHAR}(nite|nitely|nity)\\b`, 'gi'), '$1fi$2'],

  // ---- fl ligature ----
  [
    new RegExp(
      `\\b${BROKEN_CHAR}(ow|ows|owing|owed|y|ies|ying|oor|oors|at|ex|exible|ip|ips|ipped|ipping|ash|ashes|ashed|ight|ights|ag|ags|ee|ew|oat|oats|oating|ock|ood|oods|ower|owers|ute|ame|ames|esh|ick|uid|ush|ywheel|irt|irting)\\b`,
      'gi'
    ),
    'fl$1',
  ],
  [new RegExp(`\\b(re|de|in)${BROKEN_CHAR}(ect|ects|ected|ecting|ection|ections|ective|ectively|uence|uences|uenced|uential|ation)\\b`, 'gi'), '$1fl$2'],
  [new RegExp(`\\b(con)${BROKEN_CHAR}(ict|icts|icted|icting)\\b`, 'gi'), '$1fl$2'],
];

/**
 * Normalizes standard Unicode ligatures and repairs broken/missing-ToUnicode
 * PDF ligature glyphs (e.g. "▯at's" -> "That's", "▯e" -> "The", "gi▯s" -> "gifts").
 */
export function repairPdfLigatures(input: string): string {
  if (!input || !HAS_BROKEN_OR_LIGATURE_RE.test(input)) {
    return input;
  }

  let out = input
    .replace(/[\uFB00-\uFB06]/g, (ch) => UNICODE_LIGATURE_MAP[ch] ?? ch)
    .replace(/\u00AD/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '');

  for (const [pattern, replacement] of BROKEN_LIGATURE_RULES) {
    out = out.replace(pattern, replacement);
  }

  // Strip any leftover invisible C0/C1 control characters so speech engines never choke
  out = out.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '');

  return out;
}

function normalizeHeaderText(text: string): string {
  return text
    .toLowerCase()
    .replace(/^\s*[\d—–\-•·]+(?:\s+|$)/, '')
    .replace(/(?:\s+|$)[\d—–\-•·]+\s*$/, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isMostlyUpperCase(text: string): boolean {
  const letters = text.replace(/[^A-Za-z]/g, '');
  if (letters.length < 4) return false;
  const upper = letters.replace(/[^A-Z]/g, '').length;
  return upper / letters.length >= 0.85;
}

function isStandalonePageNumber(text: string): boolean {
  return /^[\s—–\-•·]*(?:page\s+)?\d{1,5}[\s—–\-•·]*$/i.test(text.trim());
}

function isLikelyRunningHeaderText(text: string, normTitle: string, normAuthor: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 95) return false;
  const norm = normalizeHeaderText(trimmed);
  if (!norm) return false;
  if (normTitle && norm === normTitle) return true;
  if (normAuthor && normAuthor.length >= 4 && norm === normAuthor) return true;
  return false;
}

export interface RepairBookOptions {
  bookTitle?: string;
  bookAuthor?: string;
}

/**
 * Strips repeating running headers (such as the book title or chapter name at the top
 * of every page) and standalone running page numbers (e.g. "— 35 —") so narration flows
 * continuously without reading page chrome aloud.
 */
export function stripRunningHeadersAndFooters(
  pages: BookPage[],
  options: RepairBookOptions = {}
): { pages: BookPage[]; changed: boolean } {
  if (pages.length < 2) return { pages, changed: false };

  const normTitle = options.bookTitle ? normalizeHeaderText(options.bookTitle) : '';
  const normAuthor = options.bookAuthor ? normalizeHeaderText(options.bookAuthor) : '';

  // Count how many pages share the exact same short top paragraph (running header detection)
  const topCounts = new Map<string, number>();
  for (const page of pages) {
    if (page.paragraphs.length < 2) continue;
    const firstText = page.paragraphs[0].sentences.map((s) => s.text).join(' ').trim();
    if (!firstText || firstText.length > 95) continue;
    const norm = normalizeHeaderText(firstText);
    if (!norm || norm.length < 3) continue;
    topCounts.set(norm, (topCounts.get(norm) ?? 0) + 1);
  }

  let anyChanged = false;
  const nextPages = pages.map((page) => {
    if (page.paragraphs.length < 2) return page;

    const rawParas = page.paragraphs.map((p) => ({
      text: p.sentences.map((s) => s.text).join(' ').trim(),
      isHeading: Boolean(p.isHeading),
    }));

    let pageChanged = false;

    // 1. Strip running header at the very top of the page (keep page 1 title intact)
    while (rawParas.length >= 2) {
      const top = rawParas[0];
      const normTop = normalizeHeaderText(top.text);
      const count = topCounts.get(normTop) ?? 0;

      const matchesTitleOrAuthor =
        page.pageNumber > 1 && isLikelyRunningHeaderText(top.text, normTitle, normAuthor);
      const matchesRepeatedHeader =
        top.text.length <= 95 &&
        (count >= 3 || (count >= 2 && pages.length >= 4 && isMostlyUpperCase(top.text)));
      const matchesTopPageNumber = isStandalonePageNumber(top.text);

      if (matchesTitleOrAuthor || matchesRepeatedHeader || matchesTopPageNumber) {
        rawParas.shift();
        pageChanged = true;
        continue;
      }
      break;
    }

    // 2. Strip standalone page numbers at the bottom of the page (e.g. "— 35 —")
    while (rawParas.length >= 2 && isStandalonePageNumber(rawParas[rawParas.length - 1].text)) {
      rawParas.pop();
      pageChanged = true;
    }

    if (!pageChanged) return page;
    anyChanged = true;

    const nextTitle = rawParas.find((p) => p.isHeading)?.text;
    return buildBookPage(page.pageNumber, rawParas, nextTitle);
  });

  return { pages: anyChanged ? nextPages : pages, changed: anyChanged };
}

/**
 * Safely repairs already-imported BookPage[] records loaded from IndexedDB:
 * 1. Fixes missing-glyph PDF ligatures (Th, ft, ff, fi, fl, ffi, ffl).
 * 2. Rejoins orphaned drop-cap paragraphs split by older PDF extraction
 *    (e.g. "e all know..." followed by heading "W guy showing up..." -> "We all know... guy showing up...").
 * 3. Removes repeating running headers (book title / chapter name) and page numbers.
 */
export function repairBookPages(
  pages: BookPage[],
  options: RepairBookOptions = {}
): { pages: BookPage[]; changed: boolean } {
  let anyPageChanged = false;

  const ligatureAndDropCapPages = pages.map((page) => {
    const rawParas = page.paragraphs.map((p) => ({
      text: p.sentences.map((s) => s.text).join(' '),
      isHeading: Boolean(p.isHeading),
    }));

    let pageChanged = false;

    // 1. Repair ligatures in each paragraph
    const ligatureFixed = rawParas.map((p) => {
      const cleaned = repairPdfLigatures(p.text);
      if (cleaned !== p.text) pageChanged = true;
      return { ...p, text: cleaned };
    });

    // 2. Repair orphaned drop-cap heading pairs
    const mergedParas: Array<{ text: string; isHeading: boolean }> = [];
    for (let i = 0; i < ligatureFixed.length; i++) {
      const current = ligatureFixed[i];
      const next = ligatureFixed[i + 1];

      if (
        next &&
        next.isHeading &&
        !current.isHeading &&
        /^[a-z]/.test(current.text) &&
        /^([B-HJ-Z])\s+([a-z][\s\S]*)$/.test(next.text)
      ) {
        const match = next.text.match(/^([B-HJ-Z])\s+([a-z][\s\S]*)$/);
        if (match) {
          const dropCap = match[1];
          const rest = match[2];
          mergedParas.push({
            text: `${dropCap}${current.text} ${rest}`.replace(/\s+/g, ' ').trim(),
            isHeading: false,
          });
          pageChanged = true;
          i += 1;
          continue;
        }
      }

      mergedParas.push(current);
    }

    const fixedTitle = page.title ? repairPdfLigatures(page.title) : page.title;
    if (fixedTitle !== page.title) {
      pageChanged = true;
    }

    if (!pageChanged) return page;
    anyPageChanged = true;
    return buildBookPage(page.pageNumber, mergedParas, fixedTitle);
  });

  const stripped = stripRunningHeadersAndFooters(
    anyPageChanged ? ligatureAndDropCapPages : pages,
    options
  );
  return {
    pages: stripped.pages,
    changed: anyPageChanged || stripped.changed,
  };
}
