import { describe, expect, it } from 'vitest';
import { encodeWav, encodeWavBytes, levelOf, resample } from './wav';

const sine = (freq: number, rate: number, seconds: number, amp = 0.5) =>
  Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / rate));
const rms = (a: Float32Array, from = 0, to = a.length) => {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i] * a[i];
  return Math.sqrt(s / (to - from));
};

describe('encodeWavBytes', () => {
  it('writes a 44-byte PCM header for 16 kHz mono 16-bit', () => {
    const b = encodeWavBytes(new Float32Array(16000), 16000);
    const v = new DataView(b.buffer);
    const tag = (o: number) => String.fromCharCode(...b.slice(o, o + 4));
    expect(b.byteLength).toBe(44 + 32000);
    expect(tag(0)).toBe('RIFF');
    expect(v.getUint32(4, true)).toBe(36 + 32000);
    expect(tag(8)).toBe('WAVE');
    expect(tag(12)).toBe('fmt ');
    expect(v.getUint16(20, true)).toBe(1); // PCM
    expect(v.getUint16(22, true)).toBe(1); // mono
    expect(v.getUint32(24, true)).toBe(16000);
    expect(v.getUint32(28, true)).toBe(32000);
    expect(v.getUint16(32, true)).toBe(2);
    expect(v.getUint16(34, true)).toBe(16);
    expect(tag(36)).toBe('data');
    expect(v.getUint32(40, true)).toBe(32000);
  });
  it('maps and clips samples', () => {
    const b = encodeWavBytes(Float32Array.from([0, 1, -1, 2, -2, 0.5, NaN]), 16000);
    const v = new DataView(b.buffer);
    const s = (i: number) => v.getInt16(44 + 2 * i, true);
    expect([s(0), s(1), s(2), s(3), s(4), s(5), s(6)]).toEqual([0, 32767, -32768, 32767, -32768, 16384, 0]);
  });
  it('returns an audio/wav Blob', () => {
    const blob = encodeWav(new Float32Array(10), 16000);
    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBe(64);
  });
});

describe('resample', () => {
  it('has the right length for 48k and 44.1k → 16k', () => {
    expect(resample(new Float32Array(48000), 48000, 16000)).toHaveLength(16000);
    expect(resample(new Float32Array(44100), 44100, 16000)).toHaveLength(16000);
  });
  it('is a copy when the rates match', () => {
    const a = Float32Array.from([0.1, 0.2]);
    const b = resample(a, 16000, 16000);
    expect(Array.from(b)).toEqual(Array.from(a));
    expect(b).not.toBe(a);
  });
  it('keeps DC and a 1 kHz tone (speech band) intact', () => {
    const dc = resample(new Float32Array(4800).fill(0.25), 48000, 16000);
    expect(dc[800]).toBeCloseTo(0.25, 4);
    const out = resample(sine(1000, 44100, 0.5), 44100, 16000);
    const expected = rms(sine(1000, 16000, 0.5));
    expect(rms(out, 200, out.length - 200)).toBeCloseTo(expected, 2);
    // Phase check: the resampled tone lines up with a 1 kHz sine at 16 kHz.
    const ref = sine(1000, 16000, 0.5);
    let err = 0;
    for (let i = 200; i < out.length - 200; i++) err = Math.max(err, Math.abs(out[i] - ref[i]));
    expect(err).toBeLessThan(0.02);
  });
  it('removes a 12 kHz tone above the new Nyquist (no aliasing)', () => {
    const out = resample(sine(12000, 48000, 0.5), 48000, 16000);
    expect(rms(out, 200, out.length - 200)).toBeLessThan(0.01);
  });
});

it('levelOf: silence 0, loud speech near 1', () => {
  expect(levelOf(new Float32Array(128))).toBe(0);
  expect(levelOf(new Float32Array(128).fill(0.5))).toBeGreaterThan(0.9);
  expect(levelOf(new Float32Array(0))).toBe(0);
});
