import type { VoiceOption } from '../types/book';

export const STUDIO_VOICES: VoiceOption[] = [
  {
    id: 'studio:Kore',
    name: 'Clara',
    label: 'Clara · Natural',
    accent: 'Warm US',
    description: 'Clear, expressive storytelling voice suited for novels and essays.',
    source: 'studio',
    voiceKey: 'Kore',
    lang: 'en-US',
    previewText:
      'Turning the page gently, she paused beneath the window light and began to read aloud.',
  },
  {
    id: 'studio:Charon',
    name: 'Arthur',
    label: 'Arthur · Natural',
    accent: 'Deep US',
    description: 'Calm, measured baritone crafted for nonfiction, history, and classics.',
    source: 'studio',
    voiceKey: 'Charon',
    lang: 'en-US',
    previewText:
      'Every quiet chapter holds a steady rhythm, unfolding one clear thought at a time.',
  },
  {
    id: 'studio:Zephyr',
    name: 'Maya',
    label: 'Maya · Natural',
    accent: 'Bright US',
    description: 'Light, airy contemporary reader with crisp articulation and easy pace.',
    source: 'studio',
    voiceKey: 'Zephyr',
    lang: 'en-US',
    previewText:
      'Follow the glowing line across the page as the story moves effortlessly forward.',
  },
  {
    id: 'studio:Fenrir',
    name: 'Julian',
    label: 'Julian · Natural',
    accent: 'Rich US',
    description: 'Resonant, classic narrator with warm depth for long listening sessions.',
    source: 'studio',
    voiceKey: 'Fenrir',
    lang: 'en-US',
    previewText:
      'Beyond the harbor fog, a single lantern marked the path to the old stone library.',
  },
  {
    id: 'studio:Puck',
    name: 'Leo',
    label: 'Leo · Natural',
    accent: 'Lively US',
    description: 'Engaging, conversational voice that brings brisk prose to life.',
    source: 'studio',
    voiceKey: 'Puck',
    lang: 'en-US',
    previewText:
      'Pick any PDF from your phone, tap play, and let every page read seamlessly into the next.',
  },
];

export const DEFAULT_VOICE_ID = 'studio:Kore';

const PREFERRED_DEVICE_HINTS = [
  'Lee',
  'Ava',
  'Zoe',
  'Samantha',
  'Daniel',
  'Karen',
  'Moira',
  'Serena',
  'Tessa',
  'Allison',
  'Evan',
  'Nathan',
  'Oliver',
  'Matilda',
  'Jamie',
  'Stephanie',
  'Alex',
  'Aaron',
  'Nicky',
  'Google US English',
  'Google UK English Female',
  'Google UK English Male',
  'Microsoft Aria',
  'Microsoft Guy',
];

function getVoiceQualityTier(voice: Pick<SpeechSynthesisVoice, 'name' | 'voiceURI'>): 0 | 1 | 2 {
  const combined = `${voice.name} ${voice.voiceURI ?? ''}`.toLowerCase();
  if (combined.includes('premium') || combined.includes('neural')) return 0;
  if (combined.includes('enhanced') || combined.includes('natural')) return 1;
  return 2;
}

function getBaseVoiceName(name: string): string {
  return name
    .replace(/\s*\((Enhanced|Premium|Compact|Natural|Neural)\)\s*/gi, '')
    .replace(/\s+(Enhanced|Premium)\b/gi, '')
    .replace(/^Google\s+/i, '')
    .replace(/^Microsoft\s+/i, '')
    .trim();
}

export function mapBrowserVoices(systemVoices: SpeechSynthesisVoice[]): VoiceOption[] {
  const englishVoices = systemVoices.filter(
    (v) => v.lang.toLowerCase().startsWith('en') || v.default
  );
  const pool = englishVoices.length > 0 ? englishVoices : systemVoices;

  // Sort by quality tier first (Premium -> Enhanced -> Standard), then preference hints
  const sorted = [...pool].sort((a, b) => {
    const aTier = getVoiceQualityTier(a);
    const bTier = getVoiceQualityTier(b);
    if (aTier !== bTier) return aTier - bTier;

    const aBase = getBaseVoiceName(a.name).toLowerCase();
    const bBase = getBaseVoiceName(b.name).toLowerCase();
    const aScore = PREFERRED_DEVICE_HINTS.findIndex((hint) =>
      aBase.includes(hint.toLowerCase())
    );
    const bScore = PREFERRED_DEVICE_HINTS.findIndex((hint) =>
      bBase.includes(hint.toLowerCase())
    );
    const aRank = aScore === -1 ? 999 : aScore;
    const bRank = bScore === -1 ? 999 : bScore;
    if (aRank !== bRank) return aRank - bRank;
    if (a.localService !== b.localService) return a.localService ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  // Dedupe by base name + lang so a Premium voice always supersedes its compact twin
  const seenBaseLang = new Set<string>();
  const unique: VoiceOption[] = [];

  for (const voice of sorted) {
    const baseName = getBaseVoiceName(voice.name);
    const tier = getVoiceQualityTier(voice);
    const dedupeKey = `${baseName.toLowerCase()}::${voice.lang.toLowerCase()}`;
    if (seenBaseLang.has(dedupeKey)) continue;
    seenBaseLang.add(dedupeKey);

    const tierLabel = tier === 0 ? 'Premium' : tier === 1 ? 'Enhanced' : null;
    const displayName = tierLabel ? `${baseName} (${tierLabel})` : baseName;
    const uri = voice.voiceURI || voice.name;

    unique.push({
      id: `device:${uri}`,
      name: displayName,
      label: `${displayName} · Device`,
      accent: voice.lang,
      description:
        tier === 0
          ? 'High-definition offline voice installed on your device.'
          : tier === 1
          ? 'Enhanced offline voice installed on your device.'
          : voice.localService
          ? 'Built into your device for instant offline playback.'
          : 'Browser system voice with real-time word highlighting.',
      source: 'device',
      voiceKey: voice.name,
      voiceURI: voice.voiceURI,
      qualityTier: tier === 0 ? 'premium' : tier === 1 ? 'enhanced' : 'standard',
      lang: voice.lang,
      previewText: 'This is a preview of your selected device narration voice.',
    });
  }

  return unique;
}

export function resolveVoice(voiceId: string, deviceVoices: VoiceOption[]): VoiceOption {
  const studio = STUDIO_VOICES.find((v) => v.id === voiceId);
  if (studio) return studio;
  const device = deviceVoices.find((v) => v.id === voiceId);
  if (device) return device;
  return STUDIO_VOICES[0];
}
