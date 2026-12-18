// Fading Ruby: per-word reading support from the recog card (CONTRACTS §3, first match wins).
import { State } from 'ts-fsrs';
import { DAY_MS } from './day';
import { retrievability, type SrsState } from './srs';
import type { ReadingMode, Support } from './types';

export const FULL_BELOW_S = 3; // days
export const NONE_FROM_S = 21; // days
export const NONE_MIN_R = 0.85;
export const PEEK_WINDOW_MS = 7 * DAY_MS;
export const PEEKS_FOR_DOWNGRADE = 2;

export function peeksInWindow(peeks: number[], now: number): number {
  let n = 0;
  for (let i = peeks.length - 1; i >= 0; i--) {
    const p = peeks[i];
    if (p > now) continue;
    if (now - p >= PEEK_WINDOW_MS) break;
    n++;
  }
  return n;
}

/** Table support (ignores the reading mode). */
export function supportFor(srs: SrsState, wordId: string, now: number): Support {
  const c = srs.card(wordId, 'recog');
  if (!c) return 'full';
  const f = c.fsrs;
  if (f.state === State.New || f.state === State.Learning || f.state === State.Relearning) return 'full';
  if (f.stability < FULL_BELOW_S) return 'full';
  const wouldBeNone =
    (f.state === State.Review && f.stability >= NONE_FROM_S && retrievability(f, now) >= NONE_MIN_R) ||
    (c.seeded && c.verified);
  if (wouldBeNone) {
    const peeks = srs.wordsRec.get(wordId)?.peeks ?? [];
    if (peeksInWindow(peeks, now) >= PEEKS_FOR_DOWNGRADE) return 'full';
    return 'none';
  }
  return 'faint';
}

/** Support as shown, after the reading mode toggle. */
export function displaySupport(mode: ReadingMode, table: Support): Support {
  if (mode === 'pinyin') return 'full';
  if (mode === 'hanzi') return 'none';
  return table;
}
