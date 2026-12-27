import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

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

// Gentle FIFO concurrency limiter to prevent upstream throttling during rapid buffering
const MAX_CONCURRENT_SYNTHS = 3;
let activeSynths = 0;
const synthWaitQueue: Array<() => void> = [];

async function withSynthSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeSynths >= MAX_CONCURRENT_SYNTHS) {
    await new Promise<void>((resolve) => {
      synthWaitQueue.push(resolve);
    });
  }
  activeSynths += 1;
  try {
    return await fn();
  } finally {
    activeSynths -= 1;
    const next = synthWaitQueue.shift();
    if (next) next();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function synthesizeOnce(voice: string, text: string): Promise<SynthesizedClip> {
  const tts = new MsEdgeTTS({
    connectionTimeoutMs: 10000,
    synthesisTimeoutMs: 20000,
  });

  try {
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
  } finally {
    try {
      tts.close();
    } catch {
      // Ignore cleanup errors
    }
  }
}

async function synthesizeWithRetry(voice: string, text: string): Promise<SynthesizedClip> {
  const key = `${voice}::${text}`;
  const cached = getCachedClip(key);
  if (cached) return cached;

  const existing = inflightSynths.get(key);
  if (existing) return existing;

  const job = withSynthSlot(async () => {
    const retryDelaysMs = [350, 900, 1800];
    let lastError: unknown;

    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      try {
        const clip = await synthesizeOnce(voice, text);
        setCachedClip(key, clip);
        return clip;
      } catch (err) {
        lastError = err;
        if (attempt < retryDelaysMs.length) {
          await sleep(retryDelaysMs[attempt]);
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('Unable to generate neural audio.');
  });

  inflightSynths.set(key, job);
  try {
    return await job;
  } finally {
    inflightSynths.delete(key);
  }
}

const app = express();
app.use(express.json({ limit: '1mb' }));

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

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Spoken Folio server running at http://localhost:${PORT}`);
  });
}

startServer();
