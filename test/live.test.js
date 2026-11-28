// Live round trip through the bridge against the real Yoob API. Skipped unless YOOB_API_KEY is set.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { WebSocket } = require('ws');
const { createServer, config } = require('../src/server');

const key = process.env.YOOB_API_KEY;

test('speak through /tts, then transcribe the audio through /transcriber', { skip: !key && 'YOOB_API_KEY not set', timeout: 60000 }, async () => {
  const server = createServer(config({}));
  server.listen(0);
  await once(server, 'listening');
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/tts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { type: 'voice-request', text: 'The quick brown fox jumps over the lazy dog.', sampleRate: 16000 } }),
  });
  assert.equal(res.status, 200);
  const mono = Buffer.from(await res.arrayBuffer());
  const stereo = Buffer.alloc(mono.length * 2);
  for (let i = 0; i < mono.length / 2; i++) stereo.writeInt16LE(mono.readInt16LE(i * 2), i * 4);

  const vapi = new WebSocket(`ws://127.0.0.1:${port}/transcriber?language=en`, { headers: { Authorization: `Bearer ${key}` } });
  await once(vapi, 'open');
  const finals = [];
  vapi.on('message', (m) => {
    const msg = JSON.parse(m.toString());
    if (msg.transcriptType === 'final') finals.push(msg.transcription);
  });
  vapi.send(JSON.stringify({ type: 'start', encoding: 'linear16', container: 'raw', sampleRate: 16000, channels: 2 }));
  for (let i = 0; i < stereo.length; i += 1280) {
    vapi.send(stereo.subarray(i, i + 1280));
    await new Promise((r) => setTimeout(r, 20)); // real time
  }
  const silence = Buffer.alloc(1280);
  for (let i = 0; i < 100 && !finals.length; i++) {
    vapi.send(silence);
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.match(finals.join(' ').toLowerCase(), /fox/);
  vapi.close();
  server.close();
});
