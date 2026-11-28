'use strict';

// Vapi <-> Yoob bridge.
//   WS   /transcriber  Vapi "custom-transcriber": call audio in, transcripts out (Yoob speech-to-text).
//   POST /tts          Vapi "custom-voice": text in, raw PCM out (Yoob text-to-speech).
//   GET  /health

const http = require('node:http');
const { URL } = require('node:url');
const { WebSocket, WebSocketServer } = require('ws');
const { Resampler, ChannelPicker } = require('./resample');

const YOOB_STT_RATE = 16000;
const VAPI_TTS_RATES = new Set([8000, 16000, 22050, 24000, 44100]);

function config(env = process.env) {
  return {
    port: Number(env.PORT || 8080),
    baseUrl: (env.YOOB_BASE_URL || 'https://tts-api.yoob.com/v1').replace(/\/+$/, ''),
    apiKey: env.YOOB_API_KEY || '',
    bridgeSecret: env.BRIDGE_SECRET || '',
    model: env.YOOB_STT_MODEL || 'yoob-asr-turbo-v1',
    language: env.YOOB_LANGUAGE || '',
    voice: env.YOOB_VOICE || 'w1243',
    ttsQuality: env.YOOB_TTS_QUALITY || 'fast',
  };
}

// Which Yoob key a Vapi request uses.
// - With YOOB_API_KEY set, the bridge uses it, and Vapi must present BRIDGE_SECRET (if set) as a
//   bearer token or X-VAPI-SECRET.
// - Without it, the bearer token Vapi sends (your Vapi custom credential) is the Yoob key.
function resolveKey(cfg, headers) {
  const auth = String(headers.authorization || '');
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const secret = String(headers['x-vapi-secret'] || '');
  if (cfg.apiKey) {
    if (cfg.bridgeSecret && bearer !== cfg.bridgeSecret && secret !== cfg.bridgeSecret) return null;
    return cfg.apiKey;
  }
  return bearer || secret || null;
}

function wsBase(baseUrl) {
  return baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
}

// ---- custom-transcriber ------------------------------------------------------------------------

function handleTranscriber(cfg, vapi, req, log) {
  const url = new URL(req.url, 'http://bridge');
  const key = resolveKey(cfg, req.headers);
  if (!key) {
    vapi.close(1008, 'unauthorized');
    return;
  }
  const model = url.searchParams.get('model') || cfg.model;
  const language = url.searchParams.get('language') || cfg.language;

  let yoob = null;
  let picker = null;
  let resampler = null;
  const pending = []; // audio that arrived before the Yoob stream opened
  let closed = false;

  function send(obj) {
    if (vapi.readyState === WebSocket.OPEN) vapi.send(JSON.stringify(obj));
  }

  function openYoob() {
    const q = new URLSearchParams({ model });
    if (language) q.set('language', language);
    yoob = new WebSocket(`${wsBase(cfg.baseUrl)}/audio/transcriptions/stream?${q}`, {
      headers: { Authorization: `Bearer ${key}`, 'User-Agent': 'vapi-yoob' },
    });
    yoob.on('open', () => {
      for (const chunk of pending.splice(0)) yoob.send(chunk);
    });
    yoob.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if ((msg.type === 'partial' || msg.type === 'final') && msg.text) {
        // Partials matter: Vapi uses them for barge-in.
        send({
          type: 'transcriber-response',
          transcription: msg.text,
          channel: 'customer',
          transcriptType: msg.type,
        });
      } else if (msg.type === 'error') {
        if (msg.code === 'idle_timeout') return; // reopened on the next audio
        log('yoob stream error', msg.code || 'error');
        send({ type: 'error', error: `yoob: ${msg.code || 'error'}` });
      }
    });
    yoob.on('close', () => {
      yoob = null;
    });
    yoob.on('unexpected-response', (_req, upstreamRes) => {
      // Bad key, bad model or language: tell Vapi and stop, rather than retrying on every chunk.
      log('yoob stream refused', upstreamRes.statusCode);
      send({ type: 'error', error: `yoob: HTTP ${upstreamRes.statusCode}` });
      closed = true;
      pending.length = 0;
      vapi.close(1011, 'yoob refused the stream');
    });
    yoob.on('error', (err) => log('yoob socket error', err.message));
  }

  function forward(pcm16k) {
    if (!pcm16k.length || closed) return;
    if (!yoob) openYoob();
    if (yoob.readyState === WebSocket.OPEN) yoob.send(pcm16k);
    else pending.push(pcm16k);
  }

  vapi.on('message', (data, isBinary) => {
    if (!isBinary) {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.type === 'start') {
        const channels = Number(msg.channels || 1);
        const rate = Number(msg.sampleRate || YOOB_STT_RATE);
        if (msg.encoding && msg.encoding !== 'linear16') {
          send({ type: 'error', error: `unsupported encoding ${msg.encoding}` });
          vapi.close(1003, 'unsupported encoding');
          return;
        }
        // Channel 0 is the caller; channel 1 is the assistant and is not transcribed.
        picker = new ChannelPicker(channels, 0);
        resampler = new Resampler(rate, YOOB_STT_RATE);
        openYoob();
      }
      return;
    }
    if (!picker) {
      picker = new ChannelPicker(2, 0);
      resampler = new Resampler(YOOB_STT_RATE, YOOB_STT_RATE);
    }
    forward(resampler.push(picker.push(Buffer.from(data))));
  });

  vapi.on('close', () => {
    closed = true;
    if (yoob && yoob.readyState === WebSocket.OPEN) {
      yoob.send(JSON.stringify({ type: 'stop' }));
      setTimeout(() => yoob && yoob.close(), 2000).unref();
    } else if (yoob) {
      yoob.terminate();
    }
  });
}

// ---- custom-voice ------------------------------------------------------------------------------

function readJson(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const parts = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
      } else parts.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString() || '{}'));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

async function handleTts(cfg, req, res, log, fetchImpl = fetch) {
  const key = resolveKey(cfg, req.headers);
  if (!key) {
    res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
    return;
  }
  let body;
  try {
    body = await readJson(req);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"invalid JSON"}');
    return;
  }
  const message = body.message || {};
  const text = typeof message.text === 'string' ? message.text : '';
  const rate = Number(message.sampleRate);
  if (message.type !== 'voice-request' || !text.trim()) {
    res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"expected a voice-request with text"}');
    return;
  }
  if (!VAPI_TTS_RATES.has(rate)) {
    res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"unsupported sampleRate"}');
    return;
  }

  const url = new URL(req.url, 'http://bridge');
  const voice = url.searchParams.get('voice') || cfg.voice;
  const upstream = await fetchImpl(`${cfg.baseUrl}/audio/speech`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'User-Agent': 'vapi-yoob' },
    body: JSON.stringify({
      model: 'yoob-tts-1',
      voice,
      input: text,
      response_format: 'pcm',
      quality: url.searchParams.get('quality') || cfg.ttsQuality,
    }),
  });
  if (!upstream.ok || !upstream.body) {
    log('yoob speech error', upstream.status);
    res.writeHead(502, { 'Content-Type': 'application/json' }).end(`{"error":"yoob speech ${upstream.status}"}`);
    return;
  }
  const sourceRate = Number(upstream.headers.get('x-yoob-sample-rate') || 48000);
  const resampler = new Resampler(sourceRate, rate);
  res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
  for await (const chunk of upstream.body) {
    const out = resampler.push(Buffer.from(chunk));
    if (out.length) res.write(out);
  }
  const tail = resampler.flush();
  if (tail.length) res.write(tail);
  res.end();
}

// ---- server ------------------------------------------------------------------------------------

function createServer(cfg = config(), { log = () => {}, fetchImpl } = {}) {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://bridge').pathname;
    if (req.method === 'GET' && path === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    } else if (req.method === 'POST' && path === '/tts') {
      handleTts(cfg, req, res, log, fetchImpl).catch((err) => {
        log('tts failed', err.message);
        if (!res.headersSent) res.writeHead(500).end();
        else res.destroy();
      });
    } else {
      res.writeHead(404).end();
    }
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://bridge').pathname !== '/transcriber') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => handleTranscriber(cfg, ws, req, log));
  });
  return server;
}

if (require.main === module) {
  const cfg = config();
  createServer(cfg, { log: (...a) => console.log(new Date().toISOString(), ...a) }).listen(cfg.port, () =>
    console.log(`vapi-yoob listening on :${cfg.port}`),
  );
}

module.exports = { createServer, config, resolveKey };
