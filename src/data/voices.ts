import type { VoiceOption } from '../types/book';

export const NEURAL_VOICES: VoiceOption[] = [
  {
    id: 'neural:en-AU-NatashaNeural',
    name: 'Natasha',
    label: 'Natasha · Natural',
    accent: 'Australian',
    description: 'Crisp, expressive Australian storyteller suited for novels and articles.',
    source: 'neural',
    voiceKey: 'en-AU-NatashaNeural',
    lang: 'en-AU',
    previewText:
      'Every quiet page unfolds smoothly with natural rhythm, warmth, and clear articulation.',
  },
  {
    id: 'neural:en-NZ-MitchellNeural',
    name: 'Mitchell',
    label: 'Mitchell · Natural',
    accent: 'New Zealand',
    description: 'Relaxed, warm New Zealand male narrator with crisp, fast pacing.',
    source: 'neural',
    voiceKey: 'en-NZ-MitchellNeural',
    lang: 'en-NZ',
    previewText:
      'Quiet hills faded into the evening mist as the story carried steadily across each page.',
  },
  {
    id: 'neural:en-GB-OliverNeural',
    name: 'Oliver',
    label: 'Oliver · Natural',
    accent: 'British',
    description: 'Classic, measured British audiobook narrator with refined tone.',
    source: 'neural',
    voiceKey: 'en-GB-OliverNeural',
    lang: 'en-GB',
    previewText:
      'Beyond the quiet harbor fog, a single lantern glowed behind the tall library windows.',
  },
  {
    id: 'neural:en-GB-RyanNeural',
    name: 'Ryan',
    label: 'Ryan · Natural',
    accent: 'British',
    description: 'Warm, articulate British narrator built for smooth long-form listening.',
    source: 'neural',
    voiceKey: 'en-GB-RyanNeural',
    lang: 'en-GB',
    previewText:
      'Turning the page gently, he paused beside the window and began to read the chapter aloud.',
  },
  {
    id: 'neural:en-GB-HollieNeural',
    name: 'Hollie',
    label: 'Hollie · Natural',
    accent: 'British',
    description: 'Soft, lucid British storyteller designed for relaxed evening reading.',
    source: 'neural',
    voiceKey: 'en-GB-HollieNeural',
    lang: 'en-GB',
    previewText:
      'Each chapter turns gently into the next, keeping your place right where you left off.',
  },
  {
    id: 'neural:en-US-BrianNeural',
    name: 'Brian',
    label: 'Brian · Natural',
    accent: 'Deep US',
    description: 'Grounded, calm baritone well suited for nonfiction, history, and classics.',
    source: 'neural',
    voiceKey: 'en-US-BrianNeural',
    lang: 'en-US',
    previewText:
      'Across centuries of writing, a clear and steady voice brings complex ideas into focus.',
  },
  {
    id: 'neural:en-US-GuyNeural',
    name: 'Guy',
    label: 'Guy · Natural',
    accent: 'Classic US',
    description: 'Steady, natural American narrator ideal for long listening sessions.',
    source: 'neural',
    voiceKey: 'en-US-GuyNeural',
    lang: 'en-US',
    previewText:
      'Sit back, press play, and let every sentence highlight effortlessly as the story flows.',
  },
  {
    id: 'neural:en-US-AvaNeural',
    name: 'Ava',
    label: 'Ava · Natural',
    accent: 'Expressive US',
    description: 'Smooth, lively contemporary voice with gentle intonation and pacing.',
    source: 'neural',
    voiceKey: 'en-US-AvaNeural',
    lang: 'en-US',
    previewText:
      'Sunlight drifted across the open pages while the calm voice carried the story forward.',
  },
  {
    id: 'neural:en-US-EmmaNeural',
    name: 'Emma',
    label: 'Emma · Natural',
    accent: 'Bright US',
    description: 'Warm, approachable narrator with natural pauses for everyday reading.',
    source: 'neural',
    voiceKey: 'en-US-EmmaNeural',
    lang: 'en-US',
    previewText:
      'Tap any word on the page to jump straight there and keep listening without missing a beat.',
  },
];

export const DEFAULT_VOICE_ID = 'neural:en-AU-NatashaNeural';

const LEGACY_VOICE_ID_MAP: Record<string, string> = {
  'neural:en-AU-WilliamMultilingualNeural': 'neural:en-GB-OliverNeural',
  'neural:en-AU-WilliamNeural': 'neural:en-GB-OliverNeural',
  'neural:en-US-AndrewMultilingualNeural': 'neural:en-US-BrianNeural',
  'neural:en-US-AndrewNeural': 'neural:en-US-BrianNeural',
  'neural:en-US-AvaMultilingualNeural': 'neural:en-US-AvaNeural',
  'neural:en-US-BrianMultilingualNeural': 'neural:en-US-BrianNeural',
  'neural:en-US-EmmaMultilingualNeural': 'neural:en-US-EmmaNeural',
};

export function resolveVoice(voiceId: string): VoiceOption {
  const mappedId = LEGACY_VOICE_ID_MAP[voiceId] ?? voiceId;
  return NEURAL_VOICES.find((v) => v.id === mappedId) ?? NEURAL_VOICES[0];
}
