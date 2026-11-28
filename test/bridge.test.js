// Offline tests: a fake Yoob API and a fake Vapi client, both in-process.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket, WebSocketServer } = require('ws');
const { createServer, config, resolveKey } = require('../src/server');
const { Resampler, ChannelPicker } = require('../src/resample');

function sine(rate, hz, seconds, amp = 8000) {
  const n = Math.round(rate * seconds);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(amp * Math.sin((2 * Math.PI * hz * i) / rate)), i * 2);
  return b;
}

function rms(buf, skip = 0) {
  let s = 0;
  const n = buf.length / 2;
  for (let i = skip; i < n - skip; i++) s += buf.readInt16LE(i * 2) ** 2;
  return Math.sqrt(s / Math.max(1, n - 2 * skip));
}

async function fakeYoob() {
  const state = { audioBytes: 0, urls: [], auth: [], controls: [], speechBodies: [] };
  const server = http.createServer(async (req, res) => {
    state.auth.push(req.headers.authorization);
    const parts = [];
    for await (const c of req) parts.push(c);
    state.speechBodies.push(JSON.parse(Buffer.concat(parts).toString()));
    res.writeHead(200, { 'Content-Type': 'audio/pcm', 'X-Yoob-Sample-Rate': '48000' });
    const pcm = sine(48000, 440, 0.5);
    res.write(pcm.subarray(0, 1001)); // odd split on purpose
    res.end(pcm.subarray(1001));
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws, req) => {
    state.urls.push(req.url);
    state.auth.push(req.headers.authorization);
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        state.audioBytes += data.length;
        if (state.audioBytes >= 32000 && !state.sentPartial) {
          state.sentPartial = true;
          ws.send(JSON.stringify({ type: 'partial', text: 'hello' }));
          ws.send(JSON.stringify({ type: 'final', text: 'hello there' }));
        }
      } else {
        state.controls.push(JSON.parse(data.toString()).type);
      }
    });
  });
  server.listen(0);
  await once(server, 'listening');
  return { server, state, url: `http://127.0.0.1:${server.address().port}/v1` };
}

async function bridge(env) {
  const server = createServer(config({ PORT: '0', ...env }));
  server.listen(0);
  await once(server, 'listening');
  return { server, port: server.address().port };
}

test('resampler keeps a tone through 48k -> 16k -> 8k and across chunk splits', () => {
  const src = sine(48000, 440, 1);
  for (const target of [16000, 8000, 24000, 44100]) {
    const r = new Resampler(48000, target);
    const out = Buffer.concat([r.push(src.subarray(0, 12345)), r.push(src.subarray(12345)), r.flush()]);
    assert.ok(Math.abs(out.length / 2 - target) < target * 0.01, `length at ${target}`);
    const ratio = rms(out, 200) / rms(src, 600);
    assert.ok(ratio > 0.95 && ratio < 1.05, `level at ${target}: ${ratio}`);
  }
});

test('resampler removes content above the new Nyquist when downsampling', () => {
  const r = new Resampler(48000, 16000);
  const out = Buffer.concat([r.push(sine(48000, 12000, 0.5)), r.flush()]);
  assert.ok(rms(out, 200) < 400, `aliased energy ${rms(out, 200)}`);
});

test('channel picker takes channel 0 across odd chunk boundaries', () => {
  const p = new ChannelPicker(2, 0);
  const inter = Buffer.alloc(8);
  inter.writeInt16LE(1, 0);
  inter.writeInt16LE(-1, 2);
  inter.writeInt16LE(2, 4);
  inter.writeInt16LE(-2, 6);
  const out = Buffer.concat([p.push(inter.subarray(0, 3)), p.push(inter.subarray(3))]);
  assert.deepEqual([out.readInt16LE(0), out.readInt16LE(2)], [1, 2]);
});

test('resolveKey: pass-through bearer, or the bridge key behind a secret', () => {
  const open = config({});
  assert.equal(resolveKey(open, { authorization: 'Bearer yk_1' }), 'yk_1');
  assert.equal(resolveKey(open, {}), null);
  const locked = config({ YOOB_API_KEY: 'yk_server', BRIDGE_SECRET: 's3' });
  assert.equal(resolveKey(locked, { authorization: 'Bearer s3' }), 'yk_server');
  assert.equal(resolveKey(locked, { 'x-vapi-secret': 's3' }), 'yk_server');
  assert.equal(resolveKey(locked, { authorization: 'Bearer wrong' }), null);
});

test('transcriber: channel 0 at 16 kHz goes to Yoob; partials and finals come back', async () => {
  const yoob = await fakeYoob();
  const b = await bridge({ YOOB_BASE_URL: yoob.url, YOOB_LANGUAGE: 'en' });
  const vapi = new WebSocket(`ws://127.0.0.1:${b.port}/transcriber?model=yoob-asr-pro-v1`, {
    headers: { Authorization: 'Bearer yk_test' },
  });
  await once(vapi, 'open');
  const got = [];
  vapi.on('message', (m) => got.push(JSON.parse(m.toString())));
  vapi.send(JSON.stringify({ type: 'start', encoding: 'linear16', container: 'raw', sampleRate: 16000, channels: 2 }));
  const stereo = Buffer.alloc(16000 * 4); // 1 s of 16 kHz stereo
  for (let i = 0; i < 8; i++) vapi.send(stereo.subarray(i * 8000, (i + 1) * 8000));
  while (got.length < 2) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(got, [
    { type: 'transcriber-response', transcription: 'hello', channel: 'customer', transcriptType: 'partial' },
    { type: 'transcriber-response', transcription: 'hello there', channel: 'customer', transcriptType: 'final' },
  ]);
  assert.equal(yoob.state.urls[0], '/v1/audio/transcriptions/stream?model=yoob-asr-pro-v1&language=en');
  assert.equal(yoob.state.auth[0], 'Bearer yk_test');
  vapi.close();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(yoob.state.audioBytes, 32000); // mono half of the stereo input
  assert.ok(yoob.state.controls.includes('stop'));
  b.server.close();
  yoob.server.close();
});

test('transcriber rejects a call without a key', async () => {
  const b = await bridge({});
  const vapi = new WebSocket(`ws://127.0.0.1:${b.port}/transcriber`);
  const [code] = await once(vapi, 'close');
  assert.equal(code, 1008);
  b.server.close();
});

test('tts: voice-request returns raw PCM at the asked rate', async () => {
  const yoob = await fakeYoob();
  const b = await bridge({ YOOB_BASE_URL: yoob.url, YOOB_API_KEY: 'yk_server', BRIDGE_SECRET: 's3' });
  const res = await fetch(`http://127.0.0.1:${b.port}/tts?voice=w7`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-VAPI-SECRET': 's3' },
    body: JSON.stringify({ message: { type: 'voice-request', text: 'Hi there', sampleRate: 16000 } }),
  });
  assert.equal(res.status, 200);
  const pcm = Buffer.from(await res.arrayBuffer());
  assert.ok(Math.abs(pcm.length / 2 - 8000) < 100, `samples ${pcm.length / 2}`); // 0.5 s at 16 kHz
  assert.equal(yoob.state.auth[0], 'Bearer yk_server');
  assert.deepEqual(yoob.state.speechBodies[0], {
    model: 'yoob-tts-1',
    voice: 'w7',
    input: 'Hi there',
    response_format: 'pcm',
    quality: 'fast',
  });
  const bad = await fetch(`http://127.0.0.1:${b.port}/tts`, {
    method: 'POST',
    headers: { 'X-VAPI-SECRET': 's3' },
    body: JSON.stringify({ message: { type: 'voice-request', text: 'x', sampleRate: 12345 } }),
  });
  assert.equal(bad.status, 400);
  const denied = await fetch(`http://127.0.0.1:${b.port}/tts`, { method: 'POST', body: '{}' });
  assert.equal(denied.status, 401);
  b.server.close();
  yoob.server.close();
});
