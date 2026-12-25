export type ReaderTheme = 'original' | 'quiet' | 'paper' | 'night';

export type ReaderViewMode = 'reading' | 'continuous' | 'original';

export type VoiceSource = 'studio' | 'device';

export interface VoiceOption {
  id: string;
  name: string;
  label: string;
  accent: string;
  description: string;
  source: VoiceSource;
  /** Underlying voice name for server TTS or SpeechSynthesisVoice.name */
  voiceKey: string;
  /** Unique browser voice URI (e.g. com.apple.voice.premium.en-AU.Lee) */
  voiceURI?: string;
  /** Detected quality tier for filtering */
  qualityTier?: 'premium' | 'enhanced' | 'standard';
  lang: string;
  previewText: string;
}

export interface WordToken {
  text: string;
  /** Character offset from the start of the sentence text */
  start: number;
  /** Exclusive character offset from the start of the sentence text */
  end: number;
  /** Relative speaking weight (accounts for length and punctuation pauses) */
  weight: number;
}

export interface ReaderSentence {
  /** Index within the page (0-based across all paragraphs on the page) */
  index: number;
  paragraphIndex: number;
  text: string;
  words: WordToken[];
}

export interface ReaderParagraph {
  index: number;
  isHeading: boolean;
  sentences: ReaderSentence[];
}

export interface BookPage {
  pageNumber: number; // 1-based
  title?: string;
  rawText: string;
  paragraphs: ReaderParagraph[];
  sentences: ReaderSentence[];
}

export interface BookRecord {
  id: string;
  title: string;
  author: string;
  source: 'pdf' | 'starter';
  coverUrl?: string;
  coverTone?: string;
  pageCount: number;
  currentPage: number; // 1-based
  currentSentenceIndex: number; // 0-based
  currentWordIndex?: number; // -1 or 0-based
  lastScrollY?: number;
  lastReadAt: number;
  addedAt: number;
  fileSizeBytes?: number;
  /** Starter books include pages inline; imported PDFs store pages in IndexedDB */
  pages?: BookPage[];
}

export type SleepTimerOption = 'off' | '15' | '30' | '45' | 'page';

export interface ReaderPreferences {
  theme: ReaderTheme;
  fontSize: number; // 16..28 px
  lineHeight: number; // 1.5..2.1
  fontFamily: 'serif' | 'sans';
  viewMode: ReaderViewMode;
  voiceId: string;
  playbackRate: number; // 0.75..2.0
  autoAdvancePage: boolean;
  autoScroll: boolean;
}
