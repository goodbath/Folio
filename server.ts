import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// Audio TTS requires v1beta (@google/genai 3.0+ defaults to v1).
const audioAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

const ALLOWED_VOICES: Readonly<Record<string, string>> = {
  Kore: 'Warm, expressive audiobook narrator with clear natural phrasing',
  Charon: 'Deep, calm, measured baritone narrator ideal for nonfiction and classics',
  Zephyr: 'Bright, airy, gentle contemporary reader with smooth pacing',
  Fenrir: 'Rich, resonant, dramatic classic storyteller voice',
  Puck: 'Lively, engaging, articulate conversational narrator',
};

const app = express();
app.use(express.json({ limit: '1mb' }));

app.post('/api/tts', async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      res.status(503).json({
        error: 'Natural narration voices are unavailable because no API key is configured. Switch to a Device voice to listen offline.',
      });
      return;
    }

    const rawText = typeof req.body?.text === 'string' ? req.body.text : '';
    const requestedVoice = typeof req.body?.voice === 'string' ? req.body.voice : 'Kore';
    const text = rawText.replace(/\s+/g, ' ').trim();

    if (!text) {
      res.status(400).json({ error: 'Text is required for narration.' });
      return;
    }
    if (text.length > 2200) {
      res.status(400).json({ error: 'Text chunk exceeds maximum length.' });
      return;
    }

    const voice = Object.prototype.hasOwnProperty.call(ALLOWED_VOICES, requestedVoice)
      ? requestedVoice
      : 'Kore';
    const style = ALLOWED_VOICES[voice];

    const interaction = await audioAi.interactions.create({
      model: 'gemini-3.8-flash-lite-tts',
      input: [
        {
          type: 'text',
          text,
          annotations: [
            {
              type: 'speech_metadata',
              style,
            },
          ],
        },
      ],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [
          {
            language: 'en-US',
            voice,
          },
        ],
      },
      store: false,
    });

    const audio = interaction.output_audio;
    if (!audio?.data) {
      res.status(502).json({ error: 'No audio returned from narrator service.' });
      return;
    }

    const wavBuffer = Buffer.from(audio.data, 'base64');
    res.setHeader('Content-Type', audio.mime_type || 'audio/wav');
    res.setHeader('Content-Length', String(wavBuffer.length));
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(wavBuffer);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unable to generate narration audio.';
    const status = message.includes('429') || message.toLowerCase().includes('quota') ? 429 : 502;
    console.error('[TTS]', message);
    res.status(status).json({
      error:
        status === 429
          ? 'Narration quota reached. Try again shortly or switch to a Device voice.'
          : 'Could not synthesize audio for this voice. You can retry or switch to a Device voice.',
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
    console.log(`Folio server running at http://localhost:${PORT}`);
  });
}

startServer();
