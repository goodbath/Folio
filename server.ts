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
  'en-AU-WilliamMultilingualNeural',
  'en-AU-NatashaNeural',
  'en-US-AndrewMultilingualNeural',
  'en-US-AvaMultilingualNeural',
  'en-US-BrianMultilingualNeural',
  'en-US-EmmaMultilingualNeural',
  'en-GB-OliverNeural',
  'en-GB-HollieNeural',
]);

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

const app = express();
app.use(express.json({ limit: '1mb' }));

app.post('/api/neural-tts', async (req, res) => {
  const rawText = typeof req.body?.text === 'string' ? req.body.text : '';
  const requestedVoice =
    typeof req.body?.voice === 'string'
      ? req.body.voice
      : 'en-AU-WilliamMultilingualNeural';
  const text = rawText.replace(/\s+/g, ' ').trim();

  if (!text) {
    res.status(400).json({ error: 'Text is required for narration.' });
    return;
  }
  if (text.length > 2200) {
    res.status(400).json({ error: 'Text chunk exceeds maximum length.' });
    return;
  }

  const voice = ALLOWED_NEURAL_VOICES.has(requestedVoice)
    ? requestedVoice
    : 'en-AU-WilliamMultilingualNeural';

  const tts = new MsEdgeTTS({
    connectionTimeoutMs: 8000,
    synthesisTimeoutMs: 12000,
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
      res.status(502).json({ error: 'No audio returned from the neural voice service.' });
      return;
    }

    wordBoundaries.sort((a, b) => a.offsetMs - b.offsetMs);

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      audioBase64: audioBuffer.toString('base64'),
      mimeType: 'audio/mpeg',
      wordBoundaries,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unable to generate neural audio.';
    console.error('[NeuralTTS]', message);
    res.status(502).json({
      error:
        'Could not reach the free neural voice service right now. Try again or switch to another voice.',
    });
  } finally {
    try {
      tts.close();
    } catch {
      // Ignore cleanup errors
    }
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
    console.log(`Folio server running at http://localhost:${PORT}`);
  });
}

startServer();
