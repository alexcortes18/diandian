// Keeps a running session alive while the learner peeks into Word detail and comes back,
// and hands the finished summary to 16 Summary.
import { useEffect, useRef } from 'react';
import type { Card, Deck, Engine, Session, SessionMode, SessionSummary } from '../engine/types';

interface Live { engine: Engine; session: Session; card: Card | null; at: number }
const live = new Map<string, Live>();
const STALE_MS = 30 * 60_000;

const keyOf = (mode: SessionMode, slot: string, deck?: Deck) => `${slot}:${mode}${deck ? `:${JSON.stringify(deck)}` : ''}`;

/** The running session for this slot/mode/deck, or a new one. `fresh` always starts a new one (Keep going · 5 more). */
export async function openSession(engine: Engine, mode: SessionMode, slot = 'main', opts: { deck?: Deck; size?: number; fresh?: boolean } = {}): Promise<Live> {
  const key = keyOf(mode, slot, opts.deck);
  const hit = live.get(key);
  if (!opts.fresh && hit && hit.engine === engine && Date.now() - hit.at < STALE_MS) { hit.at = Date.now(); return hit; }
  const session = opts.deck || opts.size ? await engine.session(mode, { deck: opts.deck, size: opts.size }) : await engine.session(mode);
  const entry: Live = { engine, session, card: null, at: Date.now() };
  live.set(key, entry);
  return entry;
}

export function closeSession(mode: SessionMode, slot = 'main', deck?: Deck) { live.delete(keyOf(mode, slot, deck)); }

let summary: SessionSummary | null = null;
export function setLastSummary(s: SessionSummary) { summary = s; }
export function lastSummary(): SessionSummary | null { return summary; }

/**
 * Keyboard shortcuts (Mac): ignores typing in fields and keys with ⌘/Ctrl/Alt.
 * `map` keys are KeyboardEvent.key values (" " for space).
 */
export function useKeys(map: Record<string, () => void>, enabled = true) {
  const ref = useRef(map);
  ref.current = map;
  useEffect(() => {
    if (!enabled) return;
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const t = e.target instanceof Element ? e.target : null;
      if (t && (t.closest('input, textarea, select, [contenteditable="true"]'))) return;
      if (t?.closest('.peek-bubble')) return;
      // A focused button/link already answers Space/Enter itself.
      if ((e.key === ' ' || e.key === 'Enter') && t?.closest('button, a, [role="button"], [role="switch"]')) return;
      const fn = ref.current[e.key];
      if (fn) { e.preventDefault(); fn(); }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [enabled]);
}
