// On-device tone checker. Wave 1: a typed stub that always returns null ("can't judge").
// Wave 2 replaces the body with pitch tracking (YIN/autocorrelation) and contour matching.
import type { Tone, ToneResult } from '../engine/types';

export function checkTones(_pcm: Float32Array, _sampleRate: number, _expected: Tone[]): ToneResult | null {
  return null;
}
