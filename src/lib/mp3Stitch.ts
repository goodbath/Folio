import type { WordBoundary, WordToken } from '../types/book';
import { getSentenceTrimEndMs, NATURAL_SENTENCE_TAIL_MS } from './ttsBuffer';

export interface Mp3FrameInfo {
  offset: number;
  length: number;
  durationMs: number;
}

export interface StitchedInputSegment {
  pageNumber: number;
  sentenceIndex: number;
  startWordIndex: number;
  spokenWords: WordToken[];
  wordBoundaries: WordBoundary[];
  audioBytes: Uint8Array;
}

export interface AlignedWordOffset {
  offsetMs: number;
  wordIndex: number;
}

export interface StitchedTimelineEntry {
  pageNumber: number;
  sentenceIndex: number;
  startWordIndex: number;
  startMs: number;
  endMs: number;
  spokenWords: WordToken[];
  alignedBoundaries: AlignedWordOffset[];
}

export interface StitchedMp3Result {
  bytes: Uint8Array;
  totalDurationMs: number;
  timeline: StitchedTimelineEntry[];
}

const BITRATES_V1_L3 = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
];
const BITRATES_V2_L3 = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
];
const SAMPLE_RATES_V1 = [44100, 48000, 32000, 0];
const SAMPLE_RATES_V2 = [22050, 24000, 16000, 0];
const SAMPLE_RATES_V25 = [11025, 12000, 8000, 0];

/**
 * Parses sequential MPEG Layer III (MP3) frame headers.
 * Edge TTS produces clean CBR 24 kHz 48 kbps MPEG-2 Layer III frames (144 bytes / 24 ms).
 */
export function parseMp3Frames(bytes: Uint8Array): Mp3FrameInfo[] {
  const frames: Mp3FrameInfo[] = [];
  let offset = 0;

  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) {
      break;
    }
    const versionBits = (bytes[offset + 1] >> 3) & 0x03;
    const layerBits = (bytes[offset + 1] >> 1) & 0x03;
    const bitrateIdx = (bytes[offset + 2] >> 4) & 0x0f;
    const sampleRateIdx = (bytes[offset + 2] >> 2) & 0x03;
    const padding = (bytes[offset + 2] >> 1) & 0x01;

    // Require Layer III (01) and valid version (not 01)
    if (layerBits !== 0x01 || versionBits === 0x01) break;

    const isV1 = versionBits === 0x03;
    const bitrateKbps = isV1 ? BITRATES_V1_L3[bitrateIdx] : BITRATES_V2_L3[bitrateIdx];
    const sampleRate = isV1
      ? SAMPLE_RATES_V1[sampleRateIdx]
      : versionBits === 0x02
        ? SAMPLE_RATES_V2[sampleRateIdx]
        : SAMPLE_RATES_V25[sampleRateIdx];

    if (!bitrateKbps || !sampleRate) break;

    const samplesPerFrame = isV1 ? 1152 : 576;
    const coeff = isV1 ? 144 : 72;
    const frameLength = Math.floor((coeff * bitrateKbps * 1000) / sampleRate) + padding;
    if (frameLength <= 0 || offset + frameLength > bytes.length) break;

    frames.push({
      offset,
      length: frameLength,
      durationMs: (samplesPerFrame / sampleRate) * 1000,
    });
    offset += frameLength;
  }

  return frames;
}

/**
 * Trims baked-in dead trailing silence from an MP3 byte buffer at exact frame boundaries,
 * preserving the natural breath tail after the final spoken word boundary.
 */
export function trimMp3TrailingSilence(
  bytes: Uint8Array,
  wordBoundaries: WordBoundary[],
  tailMs: number = NATURAL_SENTENCE_TAIL_MS
): { bytes: Uint8Array; durationMs: number } {
  const frames = parseMp3Frames(bytes);
  if (frames.length === 0) {
    return { bytes, durationMs: Math.round((bytes.length / 6000) * 1000) };
  }

  const trimEndMs = getSentenceTrimEndMs(wordBoundaries, tailMs);
  let keepCount = frames.length;

  if (trimEndMs !== null && trimEndMs > 0) {
    let elapsedMs = 0;
    for (let i = 0; i < frames.length; i++) {
      elapsedMs += frames[i].durationMs;
      if (elapsedMs >= trimEndMs) {
        keepCount = i + 1;
        break;
      }
    }
  }

  const lastKept = frames[keepCount - 1];
  const endByte = lastKept.offset + lastKept.length;
  const durationMs = frames.slice(0, keepCount).reduce((sum, f) => sum + f.durationMs, 0);

  return {
    bytes: bytes.subarray(0, endByte),
    durationMs,
  };
}

function normalizeToken(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

export function alignWordBoundaries(
  spokenWords: WordToken[],
  boundaries: WordBoundary[]
): AlignedWordOffset[] {
  if (boundaries.length === 0 || spokenWords.length === 0) return [];
  const aligned: AlignedWordOffset[] = [];
  let cursor = 0;

  for (const b of boundaries) {
    const target = normalizeToken(b.text);
    if (!target) continue;
    const limit = Math.min(spokenWords.length, cursor + 4);
    for (let i = cursor; i < limit; i++) {
      const candidate = normalizeToken(spokenWords[i].text);
      if (
        candidate &&
        (candidate === target ||
          (target.length >= 2 && candidate.startsWith(target)) ||
          (candidate.length >= 2 && target.startsWith(candidate)))
      ) {
        aligned.push({ offsetMs: b.offsetMs, wordIndex: i });
        cursor = i;
        break;
      }
    }
  }
  return aligned;
}

/**
 * Concatenates multiple trimmed MP3 sentence clips into one continuous MP3 byte buffer
 * with exact timeline offsets so mobile browsers play continuously in the background
 * with zero gaps and accurate word-level highlighting when unlocked.
 */
export function stitchMp3Segments(
  segments: StitchedInputSegment[],
  tailMs: number = NATURAL_SENTENCE_TAIL_MS
): StitchedMp3Result {
  const chunks: Uint8Array[] = [];
  const timeline: StitchedTimelineEntry[] = [];
  let totalBytes = 0;
  let cursorMs = 0;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const trimmed = trimMp3TrailingSilence(seg.audioBytes, seg.wordBoundaries, tailMs);
    chunks.push(trimmed.bytes);
    totalBytes += trimmed.bytes.byteLength;

    const startMs = cursorMs;
    const endMs = startMs + trimmed.durationMs;
    const alignedLocal = alignWordBoundaries(seg.spokenWords, seg.wordBoundaries);

    timeline.push({
      pageNumber: seg.pageNumber,
      sentenceIndex: seg.sentenceIndex,
      startWordIndex: seg.startWordIndex,
      startMs,
      endMs,
      spokenWords: seg.spokenWords,
      alignedBoundaries: alignedLocal.map((item) => ({
        offsetMs: startMs + item.offsetMs,
        wordIndex: item.wordIndex,
      })),
    });

    cursorMs = endMs;
  }

  const combined = new Uint8Array(totalBytes);
  let writeOffset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, writeOffset);
    writeOffset += chunk.byteLength;
  }

  return {
    bytes: combined,
    totalDurationMs: cursorMs,
    timeline,
  };
}

export function findTimelineEntryAtMs(
  timeline: StitchedTimelineEntry[],
  timeMs: number
): StitchedTimelineEntry | null {
  if (timeline.length === 0) return null;
  for (let i = 0; i < timeline.length; i++) {
    const entry = timeline[i];
    if (timeMs < entry.endMs) return entry;
  }
  return timeline[timeline.length - 1];
}

/**
 * Generates a short valid silent MPEG-2 Layer III (24 kHz, 48 kbps, mono) MP3 buffer.
 * Playing this synchronously inside onended prevents iOS Safari from terminating the
 * lock-screen audio session during brief network waits between chapters.
 */
export function createSilentMp3Bytes(durationMs = 1200): Uint8Array {
  const frameSize = 144;
  const frameDurationMs = 24;
  const frameCount = Math.max(4, Math.ceil(durationMs / frameDurationMs));
  const bytes = new Uint8Array(frameCount * frameSize);

  for (let i = 0; i < frameCount; i++) {
    const off = i * frameSize;
    // MPEG-2 Layer III, 24 kHz, 48 kbps, mono (CBR, no CRC)
    bytes[off] = 0xff;
    bytes[off + 1] = 0xf3;
    bytes[off + 2] = 0x64;
    bytes[off + 3] = 0xc4;
    // Fill ancillary bytes with 0x55 padding (matches LAME/Edge TTS silent frame body)
    bytes.fill(0x55, off + 21, off + frameSize);
  }

  return bytes;
}
