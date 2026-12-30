import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD =
  process.env.NODE_ENV === 'production' || process.env.RENDER === 'true';

const ALLOWED_NEURAL_VOICES: ReadonlySet<string> = new Set([
  'en-AU-NatashaNeural',
  'en-GB-OliverNeural',
  'en-GB-RyanNeural',
  'en-GB-HollieNeural',
  'en-US-BrianNeural',
  'en-US-GuyNeural',
  'en-US-AvaNeural',
  'en-US-EmmaNeural',
]);

// Map older multilingual/flaky voice keys to fast, reliable standard equivalents
const LEGACY_VOICE_FALLBACKS: Record<string, string> = {
  'en-AU-WilliamMultilingualNeural': 'en-GB-OliverNeural',
  'en-AU-WilliamNeural': 'en-GB-OliverNeural',
  'en-US-AndrewMultilingualNeural': 'en-US-BrianNeural',
  'en-US-AndrewNeural': 'en-US-BrianNeural',
  'en-US-AvaMultilingualNeural': 'en-US-AvaNeural',
  'en-US-BrianMultilingualNeural': 'en-US-BrianNeural',
  'en-US-EmmaMultilingualNeural': 'en-US-EmmaNeural',
};

const DEFAULT_NEURAL_VOICE = 'en-AU-NatashaNeural';

function resolveServerVoice(requested: string): string {
  if (ALLOWED_NEURAL_VOICES.has(requested)) return requested;
  return LEGACY_VOICE_FALLBACKS[requested] ?? DEFAULT_NEURAL_VOICE;
}

function escapeXml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

interface RawMetadataChunk {
  Metadata?: Array<{
    Type?: string;
    Data?: {
      Offset?: number;
      Duration?: number;
      text?: {
        Text?: string;
      };
    };
  }>;
}

interface SynthesizedClip {
  audioBase64: string;
  mimeType: string;
  wordBoundaries: Array<{ offsetMs: number; durationMs: number; text: string }>;
}

const SERVER_CACHE_LIMIT = 200;
const serverClipCache = new Map<string, SynthesizedClip>();
const inflightSynths = new Map<string, Promise<SynthesizedClip>>();

function getCachedClip(key: string): SynthesizedClip | undefined {
  const existing = serverClipCache.get(key);
  if (!existing) return undefined;
  // Refresh LRU order
  serverClipCache.delete(key);
  serverClipCache.set(key, existing);
  return existing;
}

function setCachedClip(key: string, clip: SynthesizedClip): void {
  if (serverClipCache.size >= SERVER_CACHE_LIMIT) {
    const oldestKey = serverClipCache.keys().next().value;
    if (oldestKey) serverClipCache.delete(oldestKey);
  }
  serverClipCache.set(key, clip);
}

// Priority FIFO concurrency limiter so live-stream audio jumps ahead of background prefetches
const MAX_CONCURRENT_SYNTHS = 5;
let activeSynths = 0;
const highPriorityQueue: Array<() => void> = [];
const normalPriorityQueue: Array<() => void> = [];

async function withSynthSlot<T>(
  fn: () => Promise<T>,
  priority: 'high' | 'normal' = 'normal'
): Promise<T> {
  if (activeSynths >= MAX_CONCURRENT_SYNTHS) {
    await new Promise<void>((resolve) => {
      if (priority === 'high') {
        highPriorityQueue.push(resolve);
      } else {
        normalPriorityQueue.push(resolve);
      }
    });
  }
  activeSynths += 1;
  try {
    return await fn();
  } finally {
    activeSynths -= 1;
    const next = highPriorityQueue.shift() ?? normalPriorityQueue.shift();
    if (next) next();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function synthesizeOnce(
  voice: string,
  text: string,
  hardTimeoutMs = 15000
): Promise<SynthesizedClip> {
  const tts = new MsEdgeTTS({
    connectionTimeoutMs: Math.min(8000, hardTimeoutMs),
    synthesisTimeoutMs: hardTimeoutMs,
  });

  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      try {
        tts.close();
      } catch {
        // Ignore close race
      }
      reject(new Error(`Neural voice request timed out after ${hardTimeoutMs}ms.`));
    }, hardTimeoutMs);
  });

  const runSynth = async (): Promise<SynthesizedClip> => {
    await tts.setMetadata(
      voice,
      OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
      { wordBoundaryEnabled: true }
    );

    const { audioStream, metadataStream } = tts.toStream(escapeXml(text));
    const audioChunks: Buffer[] = [];
    const wordBoundaries: Array<{ offsetMs: number; durationMs: number; text: string }> = [];

    if (metadataStream) {
      metadataStream.on('data', (chunk: Buffer) => {
        try {
          const parsed = JSON.parse(chunk.toString('utf8')) as RawMetadataChunk;
          for (const item of parsed.Metadata ?? []) {
            if (item.Type !== 'WordBoundary') continue;
            const offset = item.Data?.Offset;
            const duration = item.Data?.Duration ?? 0;
            const wordText = item.Data?.text?.Text;
            if (typeof offset === 'number' && typeof wordText === 'string' && wordText) {
              wordBoundaries.push({
                offsetMs: Math.round(offset / 10_000),
                durationMs: Math.round(duration / 10_000),
                text: wordText,
              });
            }
          }
        } catch {
          // Ignore malformed partial metadata packets
        }
      });
      metadataStream.on('error', () => {
        // Non-fatal: client falls back smoothly to proportional word sync
      });
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };
      audioStream.on('data', (chunk: Buffer) => {
        audioChunks.push(chunk);
      });
      audioStream.on('end', done);
      audioStream.on('close', done);
      audioStream.on('error', fail);
    });

    const audioBuffer = Buffer.concat(audioChunks);
    if (audioBuffer.length === 0) {
      throw new Error('No audio returned from the neural voice service.');
    }

    wordBoundaries.sort((a, b) => a.offsetMs - b.offsetMs);

    return {
      audioBase64: audioBuffer.toString('base64'),
      mimeType: 'audio/mpeg',
      wordBoundaries,
    };
  };

  try {
    return await Promise.race([runSynth(), timeoutPromise]);
  } finally {
    if (timeoutHandle !== null) clearTimeout(timeoutHandle);
    try {
      tts.close();
    } catch {
      // Ignore cleanup errors
    }
  }
}

interface SynthOptions {
  priority?: 'high' | 'normal';
  maxRetries?: number;
  retryDelaysMs?: number[];
  timeoutMs?: number;
  isCancelled?: () => boolean;
}

async function synthesizeWithRetry(
  voice: string,
  text: string,
  options?: SynthOptions
): Promise<SynthesizedClip> {
  const key = `${voice}::${text}`;
  const cached = getCachedClip(key);
  if (cached) return cached;

  const existing = inflightSynths.get(key);
  if (existing) return existing;

  const priority = options?.priority ?? 'normal';
  const retryDelaysMs = options?.retryDelaysMs ?? [350, 900, 1800];
  const maxRetries = Math.min(options?.maxRetries ?? retryDelaysMs.length, retryDelaysMs.length);
  const timeoutMs = options?.timeoutMs ?? 15000;
  const isCancelled = options?.isCancelled;

  const job = withSynthSlot(async () => {
    const doubleCheck = getCachedClip(key);
    if (doubleCheck) return doubleCheck;
    if (isCancelled?.()) {
      throw new Error('Stream synthesis cancelled.');
    }

    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (isCancelled?.()) {
        throw new Error('Stream synthesis cancelled.');
      }
      try {
        const clip = await synthesizeOnce(voice, text, timeoutMs);
        setCachedClip(key, clip);
        return clip;
      } catch (err) {
        lastError = err;
        if (attempt < maxRetries && !isCancelled?.()) {
          await sleep(retryDelaysMs[attempt]);
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('Unable to generate neural audio.');
  }, priority);

  inflightSynths.set(key, job);
  try {
    return await job;
  } finally {
    inflightSynths.delete(key);
  }
}

// ---- Continuous HTTP MP3 Streaming for uninterrupted iOS/Android locked-screen playback ----
const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const SAMPLE_RATES_V1 = [44100, 48000, 32000, 0];
const SAMPLE_RATES_V2 = [22050, 24000, 16000, 0];
const SAMPLE_RATES_V25 = [11025, 12000, 8000, 0];
const NATURAL_STREAM_TAIL_MS = 180;

function trimMp3BufferTrailingSilence(
  buffer: Buffer,
  wordBoundaries: Array<{ offsetMs: number; durationMs: number; text: string }>,
  tailMs = NATURAL_STREAM_TAIL_MS
): { buffer: Buffer; durationMs: number } {
  const frames: Array<{ offset: number; length: number; durationMs: number }> = [];
  let offset = 0;

  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff || (buffer[offset + 1] & 0xe0) !== 0xe0) break;
    const versionBits = (buffer[offset + 1] >> 3) & 0x03;
    const layerBits = (buffer[offset + 1] >> 1) & 0x03;
    const bitrateIdx = (buffer[offset + 2] >> 4) & 0x0f;
    const sampleRateIdx = (buffer[offset + 2] >> 2) & 0x03;
    const padding = (buffer[offset + 2] >> 1) & 0x01;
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
    if (frameLength <= 0 || offset + frameLength > buffer.length) break;

    frames.push({
      offset,
      length: frameLength,
      durationMs: (samplesPerFrame / sampleRate) * 1000,
    });
    offset += frameLength;
  }

  if (frames.length === 0) {
    return { buffer, durationMs: Math.round((buffer.length / 6000) * 1000) };
  }

  let maxEndMs = 0;
  for (const b of wordBoundaries) {
    const end = b.offsetMs + Math.max(0, b.durationMs);
    if (end > maxEndMs) maxEndMs = end;
  }
  const trimEndMs = maxEndMs > 0 ? maxEndMs + Math.max(0, tailMs) : null;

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
  return { buffer: buffer.subarray(0, endByte), durationMs };
}

function createSilentMp3Buffer(durationMs = 480): { buffer: Buffer; durationMs: number } {
  const frameSize = 144;
  const frameDurationMs = 24;
  const frameCount = Math.max(4, Math.ceil(durationMs / frameDurationMs));
  const buffer = Buffer.alloc(frameCount * frameSize);
  for (let i = 0; i < frameCount; i++) {
    const off = i * frameSize;
    buffer[off] = 0xff;
    buffer[off + 1] = 0xf3;
    buffer[off + 2] = 0x64;
    buffer[off + 3] = 0xc4;
    buffer.fill(0x55, off + 21, off + frameSize);
  }
  return { buffer, durationMs: frameCount * frameDurationMs };
}

interface StreamSegmentInput {
  pageNumber: number;
  sentenceIndex: number;
  startWordIndex: number;
  text: string;
}

interface StreamTimelineEntry {
  pageNumber: number;
  sentenceIndex: number;
  startWordIndex: number;
  startMs: number;
  endMs: number;
  startByte: number;
  endByte: number;
  wordBoundaries: Array<{ offsetMs: number; durationMs: number; text: string }>;
}

interface StreamPart {
  partId: number;
  startIndex: number;
  timeline: StreamTimelineEntry[];
  done: boolean;
  hasStarted: boolean;
  totalBytesEmitted: number;
}

interface HlsSegmentEntry {
  index: number;
  pageNumber: number;
  sentenceIndex: number;
  startWordIndex: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  wordBoundaries: Array<{ offsetMs: number; durationMs: number; text: string }>;
  buffer?: Buffer;
}

interface StreamSession {
  id: string;
  voice: string;
  segments: StreamSegmentInput[];
  parts: Map<number, StreamPart>;
  currentPartId: number;
  stopped: boolean;
  activeStreamId: number;
  generation: number;
  lastAccessAt: number;
  // Native Apple HLS EVENT playlist state (iOS locked-screen playback)
  hlsTimeline: HlsSegmentEntry[];
  hlsBufferedOrder: number[];
  hlsNextCursorMs: number;
  hlsHighestRequestedIdx: number;
  hlsPumpPromise: Promise<void> | null;
  hlsDone: boolean;
  hlsTargetDuration: number;
}

const MAX_STREAM_SESSIONS = 24;
const MAX_STREAM_SEGMENTS = 3000;
const MAX_PARTS_PER_SESSION = 6;
const STREAM_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const STREAM_PREFETCH_WINDOW = 4;
const HLS_BUFFER_AHEAD_SEGMENTS = 18;
const HLS_INITIAL_WAIT_SEGMENTS = 2;
const HLS_MAX_CACHED_BUFFERS = 48;
const HLS_DEFAULT_TARGET_DURATION = 30;
const streamSessions = new Map<string, StreamSession>();

// Builds the 73-byte ID3v2.4 PRIV tag required by RFC 8216 for packed audio (MP3) HLS segments
// so iOS AVPlayer stitches segments continuously with zero drift or audio glitches.
const ID3_TIMESTAMP_OWNER = Buffer.from('com.apple.streaming.transportStreamTimestamp\0', 'ascii');
function createId3TimestampHeader(startMs: number): Buffer {
  const header = Buffer.alloc(73);
  // ID3v2.4 header (10 bytes): "ID3", version 4.0, flags 0, syncsafe size 63 (0x3f)
  header[0] = 0x49; // 'I'
  header[1] = 0x44; // 'D'
  header[2] = 0x33; // '3'
  header[3] = 0x04;
  header[4] = 0x00;
  header[5] = 0x00;
  header[6] = 0x00;
  header[7] = 0x00;
  header[8] = 0x00;
  header[9] = 0x3f;
  // PRIV frame header (10 bytes): "PRIV", syncsafe size 53 (0x35), flags 0
  header[10] = 0x50; // 'P'
  header[11] = 0x52; // 'R'
  header[12] = 0x49; // 'I'
  header[13] = 0x56; // 'V'
  header[14] = 0x00;
  header[15] = 0x00;
  header[16] = 0x00;
  header[17] = 0x35;
  header[18] = 0x00;
  header[19] = 0x00;
  // Owner identifier (45 bytes, null-terminated)
  ID3_TIMESTAMP_OWNER.copy(header, 20);
  // 33-bit MPEG 90kHz PTS stored as 8-byte big-endian unsigned integer
  const pts = BigInt(Math.max(0, Math.round(startMs * 90))) & BigInt('0x1ffffffff');
  header.writeBigUInt64BE(pts, 65);
  return header;
}

function wrapHlsMp3Segment(rawMp3: Buffer, startMs: number): Buffer {
  return Buffer.concat([createId3TimestampHeader(startMs), rawMp3]);
}

function cacheHlsBuffer(session: StreamSession, entry: HlsSegmentEntry, buf: Buffer): void {
  entry.buffer = buf;
  session.hlsBufferedOrder.push(entry.index);
  while (session.hlsBufferedOrder.length > HLS_MAX_CACHED_BUFFERS) {
    const oldestIdx = session.hlsBufferedOrder.shift();
    if (oldestIdx === undefined) break;
    const oldEntry = session.hlsTimeline[oldestIdx];
    if (oldEntry) {
      oldEntry.buffer = undefined;
    }
  }
}

function ensureHlsBufferAhead(session: StreamSession, minTargetCount?: number): Promise<void> {
  if (session.stopped || session.hlsDone) return Promise.resolve();
  if (session.hlsPumpPromise) return session.hlsPumpPromise;

  const run = async () => {
    try {
      const prefetched = new Map<
        number,
        Promise<{
          buffer: Buffer;
          durationMs: number;
          wordBoundaries: Array<{ offsetMs: number; durationMs: number; text: string }>;
        }>
      >();

      while (!session.stopped && session.hlsTimeline.length < session.segments.length) {
        const desiredCount = Math.min(
          session.segments.length,
          Math.max(
            minTargetCount ?? 0,
            session.hlsHighestRequestedIdx + HLS_BUFFER_AHEAD_SEGMENTS
          )
        );
        if (session.hlsTimeline.length >= desiredCount) break;

        const nextIdx = session.hlsTimeline.length;
        const prefetchEnd = Math.min(desiredCount, nextIdx + STREAM_PREFETCH_WINDOW);
        for (let j = nextIdx; j < prefetchEnd; j++) {
          if (!prefetched.has(j)) {
            const seg = session.segments[j];
            prefetched.set(
              j,
              synthesizeTrimmedSegment(session.voice, seg.text, () => session.stopped)
            );
          }
        }

        const seg = session.segments[nextIdx];
        const job =
          prefetched.get(nextIdx) ??
          synthesizeTrimmedSegment(session.voice, seg.text, () => session.stopped);
        const result = await job;
        prefetched.delete(nextIdx);
        if (session.stopped) break;

        const startMs = session.hlsNextCursorMs;
        const durationMs = Math.max(120, Math.round(result.durationMs));
        const endMs = startMs + durationMs;
        session.hlsNextCursorMs = endMs;

        const segSec = Math.ceil(durationMs / 1000);
        if (segSec > session.hlsTargetDuration) {
          session.hlsTargetDuration = segSec;
        }

        const entry: HlsSegmentEntry = {
          index: nextIdx,
          pageNumber: seg.pageNumber,
          sentenceIndex: seg.sentenceIndex,
          startWordIndex: seg.startWordIndex,
          startMs,
          endMs,
          durationMs,
          wordBoundaries: result.wordBoundaries,
        };
        cacheHlsBuffer(session, entry, wrapHlsMp3Segment(result.buffer, startMs));
        session.hlsTimeline.push(entry);
      }

      if (!session.stopped && session.hlsTimeline.length >= session.segments.length) {
        session.hlsDone = true;
      }
    } finally {
      session.hlsPumpPromise = null;
    }
  };

  session.hlsPumpPromise = run();
  return session.hlsPumpPromise;
}

function pruneStreamSessions(): void {
  const now = Date.now();
  for (const [id, session] of streamSessions.entries()) {
    if (now - session.lastAccessAt > STREAM_SESSION_TTL_MS) {
      session.stopped = true;
      streamSessions.delete(id);
    }
  }
  while (streamSessions.size >= MAX_STREAM_SESSIONS) {
    const oldest = streamSessions.keys().next().value;
    if (!oldest) break;
    const oldSession = streamSessions.get(oldest);
    if (oldSession) oldSession.stopped = true;
    streamSessions.delete(oldest);
  }
}

async function synthesizeTrimmedSegment(
  voice: string,
  text: string,
  isCancelled?: () => boolean
): Promise<{
  buffer: Buffer;
  durationMs: number;
  wordBoundaries: Array<{ offsetMs: number; durationMs: number; text: string }>;
}> {
  try {
    const clip = await synthesizeWithRetry(voice, text, {
      priority: 'high',
      maxRetries: 2,
      retryDelaysMs: [250, 650],
      timeoutMs: 10000,
      isCancelled,
    });
    const raw = Buffer.from(clip.audioBase64, 'base64');
    const trimmed = trimMp3BufferTrailingSilence(raw, clip.wordBoundaries, NATURAL_STREAM_TAIL_MS);
    return {
      buffer: trimmed.buffer,
      durationMs: trimmed.durationMs,
      wordBoundaries: clip.wordBoundaries,
    };
  } catch (err: unknown) {
    if (!isCancelled?.()) {
      console.error('[StreamTTS] skipping failed segment:', err instanceof Error ? err.message : err);
    }
    const silence = createSilentMp3Buffer(360);
    return {
      buffer: silence.buffer,
      durationMs: silence.durationMs,
      wordBoundaries: [],
    };
  }
}

const app = express();
app.use(express.json({ limit: '6mb' }));

app.get('/healthz', (_req, res) => {
  res.status(200).json({ ok: true });
});

app.post('/api/neural-tts', async (req, res) => {
  const rawText = typeof req.body?.text === 'string' ? req.body.text : '';
  const requestedVoice =
    typeof req.body?.voice === 'string' ? req.body.voice : DEFAULT_NEURAL_VOICE;
  const text = rawText.replace(/\s+/g, ' ').trim();

  if (!text) {
    res.status(400).json({ error: 'Text is required for narration.' });
    return;
  }
  if (text.length > 2200) {
    res.status(400).json({ error: 'Text chunk exceeds maximum length.' });
    return;
  }

  const voice = resolveServerVoice(requestedVoice);

  try {
    const clip = await synthesizeWithRetry(voice, text);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(clip);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unable to generate neural audio.';
    console.error('[NeuralTTS]', message);
    res.status(502).json({
      error:
        'Could not reach the voice service right now. Spoken Folio will keep trying when you tap Play or Download.',
    });
  }
});

app.post('/api/tts/stream-session', (req, res) => {
  const requestedVoice =
    typeof req.body?.voice === 'string' ? req.body.voice : DEFAULT_NEURAL_VOICE;
  const rawSegments = Array.isArray(req.body?.segments) ? req.body.segments : [];
  const voice = resolveServerVoice(requestedVoice);

  const segments: StreamSegmentInput[] = [];
  for (const item of rawSegments) {
    if (segments.length >= MAX_STREAM_SEGMENTS) break;
    if (!item || typeof item !== 'object') continue;
    const rawText = typeof item.text === 'string' ? item.text : '';
    const text = rawText.replace(/\s+/g, ' ').trim();
    if (!text || text.length > 2200) continue;
    const pageNumber =
      typeof item.pageNumber === 'number' && Number.isFinite(item.pageNumber)
        ? Math.max(1, Math.floor(item.pageNumber))
        : 1;
    const sentenceIndex =
      typeof item.sentenceIndex === 'number' && Number.isFinite(item.sentenceIndex)
        ? Math.max(0, Math.floor(item.sentenceIndex))
        : 0;
    const startWordIndex =
      typeof item.startWordIndex === 'number' && Number.isFinite(item.startWordIndex)
        ? Math.max(0, Math.floor(item.startWordIndex))
        : 0;
    segments.push({ pageNumber, sentenceIndex, startWordIndex, text });
  }

  if (segments.length === 0) {
    res.status(400).json({ error: 'At least one readable sentence is required.' });
    return;
  }

  pruneStreamSessions();
  const id = crypto.randomBytes(12).toString('hex');
  const firstPart: StreamPart = {
    partId: 1,
    startIndex: 0,
    timeline: [],
    done: false,
    hasStarted: false,
    totalBytesEmitted: 0,
  };
  const session: StreamSession = {
    id,
    voice,
    segments,
    parts: new Map([[1, firstPart]]),
    currentPartId: 1,
    stopped: false,
    activeStreamId: 0,
    generation: 1,
    lastAccessAt: Date.now(),
    hlsTimeline: [],
    hlsBufferedOrder: [],
    hlsNextCursorMs: 0,
    hlsHighestRequestedIdx: 0,
    hlsPumpPromise: null,
    hlsDone: false,
    hlsTargetDuration: HLS_DEFAULT_TARGET_DURATION,
  };
  streamSessions.set(id, session);

  const requestedMode = req.body?.mode === 'hls' ? 'hls' : 'stream';
  if (requestedMode === 'hls') {
    // Kick off HLS producer immediately so seg/0..N are ready when AVPlayer fetches index.m3u8
    void ensureHlsBufferAhead(session, Math.min(HLS_BUFFER_AHEAD_SEGMENTS, segments.length));
  } else {
    // Warm the first 2 clips immediately with high priority so the audio element starts speaking fast
    for (let i = 0; i < Math.min(2, segments.length); i++) {
      void synthesizeWithRetry(voice, segments[i].text, {
        priority: 'high',
        maxRetries: 1,
        retryDelaysMs: [250],
        timeoutMs: 10000,
        isCancelled: () => session.stopped,
      }).catch(() => {
        // Stream handler retries or bridges safely if needed
      });
    }
  }

  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ sessionId: id, totalSegments: segments.length, partId: 1, mode: requestedMode });
});

app.post('/api/tts/stream-session/:sessionId/stop', (req, res) => {
  const session = streamSessions.get(req.params.sessionId);
  if (session) {
    session.stopped = true;
    session.activeStreamId += 1;
    streamSessions.delete(req.params.sessionId);
  }
  res.status(204).end();
});

function pruneSessionParts(session: StreamSession): void {
  while (session.parts.size > MAX_PARTS_PER_SESSION) {
    const oldestKey = session.parts.keys().next().value;
    if (oldestKey === undefined || oldestKey === session.currentPartId) break;
    session.parts.delete(oldestKey);
  }
}

function resolveResumeStartIndex(prevPart: StreamPart | undefined, atMs: number, maxSegments: number): number {
  if (!prevPart) return 0;
  const tl = prevPart.timeline;
  if (tl.length === 0) {
    return Math.max(0, Math.min(maxSegments, prevPart.startIndex));
  }
  const safeMs = Number.isFinite(atMs) && atMs > 0 ? atMs : 0;
  for (let idx = 0; idx < tl.length; idx++) {
    const entry = tl[idx];
    if (safeMs < entry.endMs) {
      const segDuration = Math.max(1, entry.endMs - entry.startMs);
      const elapsed = Math.max(0, safeMs - entry.startMs);
      const advance = elapsed >= Math.max(400, segDuration * 0.55) ? 1 : 0;
      return Math.max(0, Math.min(maxSegments, prevPart.startIndex + idx + advance));
    }
  }
  // Heard past the last recorded entry in prevPart — resume at the very next unemitted segment
  return Math.max(0, Math.min(maxSegments, prevPart.startIndex + tl.length));
}

function handleRangeProbe(req: express.Request, res: express.Response): boolean {
  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
  if (rangeHeader === 'bytes=0-1') {
    res.status(206);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Range', 'bytes 0-1/*');
    res.setHeader('Content-Length', '2');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.end(Buffer.from([0xff, 0xf3]));
    return true;
  }
  return false;
}

async function serveStreamPart(
  req: express.Request,
  res: express.Response,
  session: StreamSession,
  part: StreamPart
): Promise<void> {
  if (handleRangeProbe(req, res)) return;

  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
  let requestedByteStart = 0;
  let isRangeResume = false;
  const rangeMatch = rangeHeader.match(/^bytes=(\d+)-(\d*)$/);
  if (rangeMatch) {
    requestedByteStart = Math.max(0, Number(rangeMatch[1]) || 0);
    isRangeResume = requestedByteStart > 0;
  }

  let startIndex = part.startIndex;
  let skipBytesInFirstSegment = 0;
  let cursorMs = 0;
  let cursorByte = 0;

  if (isRangeResume && part.timeline.length > 0) {
    const frameAlignedByte = Math.floor(requestedByteStart / 144) * 144;
    const matchIdx = part.timeline.findIndex(
      (entry) => frameAlignedByte >= entry.startByte && frameAlignedByte < entry.endByte
    );
    if (matchIdx >= 0) {
      const matched = part.timeline[matchIdx];
      startIndex = part.startIndex + matchIdx;
      skipBytesInFirstSegment = Math.max(0, frameAlignedByte - matched.startByte);
      cursorMs = matched.startMs;
      cursorByte = matched.startByte;
    } else if (frameAlignedByte >= part.totalBytesEmitted) {
      startIndex = part.startIndex + part.timeline.length;
      const last = part.timeline[part.timeline.length - 1];
      cursorMs = last.endMs;
      cursorByte = last.endByte;
    } else {
      res.status(416).end();
      return;
    }
  } else if (part.hasStarted && part.timeline.length > 2) {
    console.warn(
      `[StreamTTS] 410 non-range restart rejected for session ${session.id} part=${part.partId} (timeline=${part.timeline.length})`
    );
    res.status(410).json({ error: 'Stream expired. Restart from current position.' });
    return;
  } else if (!part.hasStarted) {
    part.hasStarted = true;
    part.timeline = [];
    part.done = false;
    part.totalBytesEmitted = 0;
  }

  if (startIndex >= session.segments.length) {
    part.done = true;
    res.status(204).end();
    return;
  }

  const streamRunId = ++session.activeStreamId;
  session.currentPartId = part.partId;

  if (isRangeResume) {
    const responseStart = Math.max(0, cursorByte + skipBytesInFirstSegment);
    res.status(206);
    res.setHeader('Content-Range', `bytes ${responseStart}-/*`);
  } else {
    res.status(200);
  }
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  let clientClosed = false;
  const isRunCancelled = () =>
    clientClosed || res.destroyed || session.stopped || session.activeStreamId !== streamRunId;

  const onClose = () => {
    if (!res.writableEnded) {
      clientClosed = true;
    }
  };
  res.on('close', onClose);

  const waitForDrain = () =>
    new Promise<void>((resolve) => {
      if (clientClosed || res.destroyed) {
        resolve();
        return;
      }
      const done = () => {
        res.off('drain', done);
        res.off('close', done);
        res.off('error', done);
        resolve();
      };
      res.once('drain', done);
      res.once('close', done);
      res.once('error', done);
    });

  const prefetched = new Map<
    number,
    Promise<{
      buffer: Buffer;
      durationMs: number;
      wordBoundaries: Array<{ offsetMs: number; durationMs: number; text: string }>;
    }>
  >();

  const schedulePrefetch = (fromIdx: number) => {
    const endIdx = Math.min(session.segments.length, fromIdx + STREAM_PREFETCH_WINDOW);
    for (let j = fromIdx; j < endIdx; j++) {
      if (!prefetched.has(j)) {
        const seg = session.segments[j];
        prefetched.set(j, synthesizeTrimmedSegment(session.voice, seg.text, isRunCancelled));
      }
    }
  };

  try {
    schedulePrefetch(startIndex);
    for (let i = startIndex; i < session.segments.length; i++) {
      if (isRunCancelled()) {
        break;
      }
      session.lastAccessAt = Date.now();
      schedulePrefetch(i + 1);

      const seg = session.segments[i];
      const job =
        prefetched.get(i) ?? synthesizeTrimmedSegment(session.voice, seg.text, isRunCancelled);
      const result = await job;
      prefetched.delete(i);

      if (isRunCancelled()) {
        break;
      }

      let chunkToWrite = result.buffer;
      if (i === startIndex && skipBytesInFirstSegment > 0) {
        const safeSkip = Math.min(skipBytesInFirstSegment, chunkToWrite.length);
        chunkToWrite = chunkToWrite.subarray(safeSkip);
        skipBytesInFirstSegment = 0;
      }

      const localIdx = i - part.startIndex;
      if (localIdx === part.timeline.length) {
        const startMs = cursorMs;
        const endMs = startMs + result.durationMs;
        const startByte = cursorByte;
        const endByte = startByte + result.buffer.length;
        cursorMs = endMs;
        cursorByte = endByte;
        part.totalBytesEmitted = endByte;

        part.timeline.push({
          pageNumber: seg.pageNumber,
          sentenceIndex: seg.sentenceIndex,
          startWordIndex: seg.startWordIndex,
          startMs,
          endMs,
          startByte,
          endByte,
          wordBoundaries: result.wordBoundaries,
        });
      } else if (localIdx >= 0 && localIdx < part.timeline.length) {
        cursorMs = part.timeline[localIdx].endMs;
        cursorByte = part.timeline[localIdx].endByte;
      }

      if (chunkToWrite.length > 0) {
        const ok = res.write(chunkToWrite);
        if (!ok) {
          await waitForDrain();
        }
      }
    }

    if (session.activeStreamId === streamRunId && !session.stopped && !clientClosed) {
      part.done = true;
    }
  } catch (err: unknown) {
    console.error('[StreamTTS] stream error:', err instanceof Error ? err.message : err);
  } finally {
    res.off('close', onClose);
    prefetched.clear();
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}

app.get('/api/tts/stream/:sessionId/timeline', (req, res) => {
  const session = streamSessions.get(req.params.sessionId);
  if (!session) {
    res.status(404).json({ error: 'Stream session not found.' });
    return;
  }
  session.lastAccessAt = Date.now();
  const partRaw = Number(req.query.part);
  const requestedPartId =
    Number.isFinite(partRaw) && partRaw >= 1 ? Math.floor(partRaw) : session.currentPartId;
  const part = session.parts.get(requestedPartId) ?? session.parts.get(session.currentPartId);
  const sinceRaw = Number(req.query.since);
  const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    partId: part?.partId ?? session.currentPartId,
    generation: session.generation,
    done: part?.done ?? false,
    totalSegments: session.segments.length,
    nextIndex: part?.timeline.length ?? 0,
    entries: part ? part.timeline.slice(since) : [],
  });
});

app.head('/api/tts/stream/:sessionId', (req, res) => {
  const session = streamSessions.get(req.params.sessionId);
  if (!session) {
    res.status(404).end();
    return;
  }
  session.lastAccessAt = Date.now();
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store, no-transform');
  res.status(200).end();
});

app.get('/api/tts/stream/:sessionId/resume', async (req, res) => {
  const session = streamSessions.get(req.params.sessionId);
  if (!session || session.stopped) {
    res.status(404).json({ error: 'Stream session not found.' });
    return;
  }
  session.lastAccessAt = Date.now();

  if (handleRangeProbe(req, res)) return;

  const partRaw = Number(req.query.r);
  const partId =
    Number.isFinite(partRaw) && partRaw >= 2 ? Math.floor(partRaw) : session.currentPartId + 1;
  let part = session.parts.get(partId);
  if (!part) {
    const atMs = Number(req.query.atMs);
    const prevPart = session.parts.get(session.currentPartId);
    const nextStartIndex = resolveResumeStartIndex(prevPart, atMs, session.segments.length);
    part = {
      partId,
      startIndex: nextStartIndex,
      timeline: [],
      done: false,
      hasStarted: false,
      totalBytesEmitted: 0,
    };
    session.parts.set(partId, part);
    session.currentPartId = partId;
    pruneSessionParts(session);
    console.info(
      `[StreamTTS] locked-screen resume session=${session.id} part=${partId} seg=${nextStartIndex}/${session.segments.length} atMs=${Number.isFinite(atMs) ? Math.floor(atMs) : 0}`
    );
  }

  await serveStreamPart(req, res, session, part);
});

app.get('/api/tts/stream/:sessionId', async (req, res) => {
  const session = streamSessions.get(req.params.sessionId);
  if (!session || session.stopped) {
    res.status(404).json({ error: 'Stream session not found.' });
    return;
  }
  session.lastAccessAt = Date.now();

  const part = session.parts.get(1);
  if (!part) {
    res.status(410).json({ error: 'Stream expired. Restart from current position.' });
    return;
  }

  await serveStreamPart(req, res, session, part);
});

// ---- Native Apple HLS EVENT playlist endpoints (runs 100% inside iOS mediaserverd when locked) ----
app.get('/api/tts/hls/:sessionId/index.m3u8', async (req, res) => {
  const session = streamSessions.get(req.params.sessionId);
  if (!session || session.stopped) {
    res.status(404).send('#EXTM3U\n#EXT-X-ENDLIST\n');
    return;
  }
  session.lastAccessAt = Date.now();

  const minInitial = Math.min(HLS_INITIAL_WAIT_SEGMENTS, session.segments.length);
  if (session.hlsTimeline.length < minInitial) {
    void ensureHlsBufferAhead(session, minInitial);
    const waitStart = Date.now();
    while (!session.stopped && session.hlsTimeline.length < minInitial && Date.now() - waitStart < 15000) {
      await sleep(60);
    }
  } else {
    // Keep buffer well ahead while AVPlayer keeps polling on the locked screen
    void ensureHlsBufferAhead(session);
  }

  if (session.stopped) {
    res.status(404).send('#EXTM3U\n#EXT-X-ENDLIST\n');
    return;
  }

  const lines: string[] = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${session.hlsTargetDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:EVENT',
    '#EXT-X-START:TIME-OFFSET=0,PRECISE=YES',
  ];

  for (const entry of session.hlsTimeline) {
    const durSec = Math.max(0.12, entry.durationMs / 1000).toFixed(3);
    lines.push(`#EXTINF:${durSec},`);
    lines.push(`/api/tts/hls/${session.id}/seg/${entry.index}.mp3`);
  }

  if (session.hlsDone) {
    lines.push('#EXT-X-ENDLIST');
  }

  const body = `${lines.join('\n')}\n`;
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Content-Length', String(Buffer.byteLength(body, 'utf8')));
  res.status(200).send(body);
});

app.head('/api/tts/hls/:sessionId/index.m3u8', (req, res) => {
  const session = streamSessions.get(req.params.sessionId);
  if (!session || session.stopped) {
    res.status(404).end();
    return;
  }
  session.lastAccessAt = Date.now();
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.status(200).end();
});

app.get('/api/tts/hls/:sessionId/seg/:segIndex.mp3', async (req, res) => {
  const session = streamSessions.get(req.params.sessionId);
  if (!session || session.stopped) {
    res.status(404).end();
    return;
  }
  const idx = Number(req.params.segIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx >= session.segments.length) {
    res.status(404).end();
    return;
  }

  session.lastAccessAt = Date.now();
  session.hlsHighestRequestedIdx = Math.max(session.hlsHighestRequestedIdx, idx);

  if (idx >= session.hlsTimeline.length) {
    const waitStart = Date.now();
    void ensureHlsBufferAhead(session, idx + HLS_BUFFER_AHEAD_SEGMENTS);
    while (!session.stopped && idx >= session.hlsTimeline.length && Date.now() - waitStart < 15000) {
      await sleep(80);
    }
  } else {
    void ensureHlsBufferAhead(session);
  }

  const entry = session.hlsTimeline[idx];
  if (!entry || session.stopped) {
    res.status(503).end();
    return;
  }

  let segBuffer = entry.buffer;
  if (!segBuffer) {
    // Evicted older segment (e.g., user scrubbed backwards): rebuild cleanly with identical PTS
    const seg = session.segments[idx];
    const rebuilt = await synthesizeTrimmedSegment(session.voice, seg.text, () => session.stopped);
    if (session.stopped) {
      res.status(404).end();
      return;
    }
    segBuffer = wrapHlsMp3Segment(rebuilt.buffer, entry.startMs);
    cacheHlsBuffer(session, entry, segBuffer);
  }

  const totalLen = segBuffer.length;
  const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
  const match = rangeHeader.match(/^bytes=(\d+)-(\d*)$/);

  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=3600');

  if (match) {
    const start = Math.max(0, Number(match[1]) || 0);
    const end = match[2] ? Math.min(totalLen - 1, Number(match[2])) : totalLen - 1;
    if (start >= totalLen || end < start) {
      res.setHeader('Content-Range', `bytes */${totalLen}`);
      res.status(416).end();
      return;
    }
    const slice = segBuffer.subarray(start, end + 1);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${totalLen}`);
    res.setHeader('Content-Length', String(slice.length));
    res.status(206).end(slice);
    return;
  }

  res.setHeader('Content-Length', String(totalLen));
  res.status(200).end(segBuffer);
});

app.get('/api/tts/hls/:sessionId/timeline', (req, res) => {
  const session = streamSessions.get(req.params.sessionId);
  if (!session) {
    res.status(404).json({ error: 'Stream session not found.' });
    return;
  }
  session.lastAccessAt = Date.now();
  const sinceRaw = Number(req.query.since);
  const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    partId: 1,
    generation: session.generation,
    done: session.hlsDone,
    totalSegments: session.segments.length,
    nextIndex: session.hlsTimeline.length,
    entries: session.hlsTimeline.slice(since).map((entry) => ({
      pageNumber: entry.pageNumber,
      sentenceIndex: entry.sentenceIndex,
      startWordIndex: entry.startWordIndex,
      startMs: entry.startMs,
      endMs: entry.endMs,
      wordBoundaries: entry.wordBoundaries,
    })),
  });
});

async function startServer() {
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    // Vite 8's @vite/client unconditionally calls transport.connect() against port 24678
    // in middlewareMode when no ws server is attached, throwing "WebSocket closed without opened."
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result) {
          next();
          return;
        }
        const code = result.code
          .replace(
            'transport.connect(createHMRHandler(handleMessage));',
            '/* HMR WebSocket disabled in Express middleware mode */'
          )
          .replace(
            'throw new SendBeforeConnectError("send was called before connect");',
            'return; /* HMR send disabled in Express middleware mode */'
          );
        res.setHeader('Content-Type', 'application/javascript');
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).send(code);
      } catch (err) {
        next(err);
      }
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Spoken Folio server running at http://localhost:${PORT} (mode=${IS_PROD ? 'production' : 'development'})`
    );
  });
  // Match Render's load balancer idle timeouts to avoid premature 502s and dropped audio streams
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
}

startServer();
