'use strict';

// Streaming resampler for 16-bit little-endian mono PCM (windowed-sinc, low-passed when downsampling).
// Keeps a short history between chunks, so chunk boundaries are seamless.

const HALF_TAPS = 16;

function blackman(x, n) {
  // x in [-n, n]
  const t = (x + n) / (2 * n);
  return 0.42 - 0.5 * Math.cos(2 * Math.PI * t) + 0.08 * Math.cos(4 * Math.PI * t);
}

class Resampler {
  constructor(inRate, outRate) {
    this.inRate = inRate;
    this.outRate = outRate;
    this.step = inRate / outRate; // input samples per output sample
    this.cutoff = Math.min(1, outRate / inRate) * 0.95;
    this.halfWidth = Math.ceil(HALF_TAPS / Math.min(1, outRate / inRate));
    this.history = new Float32Array(0); // input samples kept from earlier chunks
    this.pos = 0; // position of the next output sample, relative to history[0]
    this.leftover = null; // odd trailing byte from the last chunk
  }

  get passthrough() {
    return this.inRate === this.outRate;
  }

  push(chunk) {
    if (this.leftover) {
      chunk = Buffer.concat([this.leftover, chunk]);
      this.leftover = null;
    }
    if (chunk.length % 2) {
      this.leftover = chunk.subarray(chunk.length - 1);
      chunk = chunk.subarray(0, chunk.length - 1);
    }
    if (this.passthrough) return Buffer.from(chunk);

    const n = chunk.length / 2;
    const input = new Float32Array(this.history.length + n);
    input.set(this.history, 0);
    for (let i = 0; i < n; i++) input[this.history.length + i] = chunk.readInt16LE(i * 2);

    const out = [];
    const w = this.halfWidth;
    // Only produce output whose kernel window is fully inside the buffered input.
    while (this.pos + w < input.length) {
      const center = this.pos;
      const base = Math.floor(center);
      let acc = 0;
      let norm = 0;
      for (let k = base - w + 1; k <= base + w; k++) {
        if (k < 0) continue;
        const x = center - k;
        const arg = Math.PI * x * this.cutoff;
        const sinc = x === 0 ? 1 : Math.sin(arg) / arg;
        const coef = sinc * blackman(x, w);
        acc += input[k] * coef;
        norm += coef;
      }
      out.push(norm ? acc / norm : 0);
      this.pos += this.step;
    }

    // Keep enough history for the next kernel windows.
    const keepFrom = Math.max(0, Math.floor(this.pos) - w);
    this.history = input.slice(keepFrom);
    this.pos -= keepFrom;

    const buf = Buffer.alloc(out.length * 2);
    for (let i = 0; i < out.length; i++) {
      buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(out[i]))), i * 2);
    }
    return buf;
  }

  // Drains the samples still held for the kernel window (pads with silence).
  flush() {
    if (this.passthrough) return Buffer.alloc(0);
    return this.push(Buffer.alloc((this.halfWidth + 2) * 2));
  }
}

// Picks one channel out of interleaved 16-bit PCM, across chunk boundaries.
class ChannelPicker {
  constructor(channels, index) {
    this.channels = Math.max(1, channels | 0);
    this.index = index;
    this.leftover = Buffer.alloc(0);
  }

  push(chunk) {
    if (this.leftover.length) chunk = Buffer.concat([this.leftover, chunk]);
    const frame = 2 * this.channels;
    const frames = Math.floor(chunk.length / frame);
    this.leftover = Buffer.from(chunk.subarray(frames * frame));
    if (this.channels === 1) return Buffer.from(chunk.subarray(0, frames * frame));
    const out = Buffer.alloc(frames * 2);
    for (let f = 0; f < frames; f++) out.writeInt16LE(chunk.readInt16LE(f * frame + this.index * 2), f * 2);
    return out;
  }
}

module.exports = { Resampler, ChannelPicker };
