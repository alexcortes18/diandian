// Pure audio helpers (no browser APIs): resampling and 16-bit PCM WAV encoding.

/**
 * Resamples mono float PCM with a windowed-sinc low-pass (Blackman window), so downsampling
 * from 44.1/48 kHz to 16 kHz doesn't fold hiss above 8 kHz back into the speech band.
 */
export function resample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input.slice();
  if (input.length === 0) return new Float32Array(0);
  const ratio = fromRate / toRate;
  const outLength = Math.round(input.length / ratio);
  const out = new Float32Array(outLength);
  // Cutoff as a fraction of the input Nyquist: 0.9 × the lower of the two Nyquists.
  const cutoff = 0.9 * Math.min(1, toRate / fromRate);
  const half = Math.ceil(12 / cutoff); // filter half-width in input samples
  for (let i = 0; i < outLength; i++) {
    const center = i * ratio;
    const start = Math.max(0, Math.ceil(center - half));
    const end = Math.min(input.length - 1, Math.floor(center + half));
    let acc = 0;
    let wsum = 0;
    for (let k = start; k <= end; k++) {
      const d = k - center;
      const x = Math.PI * cutoff * d;
      const sinc = d === 0 ? 1 : Math.sin(x) / x;
      const t = (d / half + 1) / 2; // 0…1 across the window
      const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * t) + 0.08 * Math.cos(4 * Math.PI * t);
      const h = sinc * w;
      acc += input[k] * h;
      wsum += h;
    }
    out[i] = wsum !== 0 ? acc / wsum : 0;
  }
  return out;
}

/** Float [-1, 1] → 16-bit PCM WAV bytes (mono). */
export function encodeWavBytes(pcm: Float32Array, sampleRate: number): Uint8Array<ArrayBuffer> {
  const dataBytes = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const ascii = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  v.setUint32(40, dataBytes, true);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, Number.isFinite(pcm[i]) ? pcm[i] : 0));
    v.setInt16(44 + i * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
  }
  return new Uint8Array(buf);
}

export function encodeWav(pcm: Float32Array, sampleRate: number): Blob {
  return new Blob([encodeWavBytes(pcm, sampleRate)], { type: 'audio/wav' });
}

/** Root-mean-square of a block, mapped to a 0–1 level that looks lively for speech. */
export function levelOf(block: Float32Array): number {
  if (block.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
  const rms = Math.sqrt(sum / block.length);
  return Math.min(1, Math.sqrt(rms) * 1.6);
}
