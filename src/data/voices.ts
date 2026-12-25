import type { VoiceOption } from '../types/book';

export const NEURAL_VOICES: VoiceOption[] = [
  {
    id: 'neural:en-AU-WilliamMultilingualNeural',
    name: 'William',
    label: 'William · Natural',
    accent: 'Australian',
    description: 'Warm, lifelike Australian narrator with clear phrasing and zero setup.',
    source: 'neural',
    voiceKey: 'en-AU-WilliamMultilingualNeural',
    lang: 'en-AU',
    previewText:
      'Turning the page gently, he paused beside the window and began to read the chapter aloud.',
  },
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
    id: 'neural:en-US-AndrewMultilingualNeural',
    name: 'Andrew',
    label: 'Andrew · Natural',
    accent: 'Warm US',
    description: 'Relaxed, human-sounding American narrator ideal for long listening sessions.',
    source: 'neural',
    voiceKey: 'en-US-AndrewMultilingualNeural',
    lang: 'en-US',
    previewText:
      'Sit back, press play, and let every sentence highlight effortlessly as the story flows.',
  },
  {
    id: 'neural:en-US-AvaMultilingualNeural',
    name: 'Ava',
    label: 'Ava · Natural',
    accent: 'Expressive US',
    description: 'Smooth, lively contemporary voice with gentle intonation and pacing.',
    source: 'neural',
    voiceKey: 'en-US-AvaMultilingualNeural',
    lang: 'en-US',
    previewText:
      'Sunlight drifted across the open pages while the calm voice carried the story forward.',
  },
  {
    id: 'neural:en-US-BrianMultilingualNeural',
    name: 'Brian',
    label: 'Brian · Natural',
    accent: 'Deep US',
    description: 'Grounded, calm baritone well suited for nonfiction, history, and classics.',
    source: 'neural',
    voiceKey: 'en-US-BrianMultilingualNeural',
    lang: 'en-US',
    previewText:
      'Across centuries of writing, a clear and steady voice brings complex ideas into focus.',
  },
  {
    id: 'neural:en-US-EmmaMultilingualNeural',
    name: 'Emma',
    label: 'Emma · Natural',
    accent: 'Bright US',
    description: 'Warm, approachable narrator with natural pauses for everyday reading.',
    source: 'neural',
    voiceKey: 'en-US-EmmaMultilingualNeural',
    lang: 'en-US',
    previewText:
      'Tap any word on the page to jump straight there and keep listening without missing a beat.',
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
];

export const DEFAULT_VOICE_ID = 'neural:en-AU-WilliamMultilingualNeural';

export function resolveVoice(voiceId: string): VoiceOption {
  return NEURAL_VOICES.find((v) => v.id === voiceId) ?? NEURAL_VOICES[0];
}
