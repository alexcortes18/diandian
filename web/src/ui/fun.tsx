// Cards fun layer (CONTRACTS §10): combo chip, XP toasts, confetti, daily ring, swipe rule, soft sounds.
// CSS / Web Animations only; everything calm and off with reduced motion.
import { useEffect, useRef, useState } from 'react';
import { useMedia } from './media';
import { Icon } from './icons';

/* ───────────── motion ───────────── */

export const REDUCED = '(prefers-reduced-motion: reduce)';
export function useReducedMotion(): boolean { return useMedia(REDUCED); }
export function reducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.(REDUCED).matches;
}

/* ───────────── swipe (① flip card) ───────────── */

export type Swipe = 'left' | 'right' | 'up';
/** Distance (px) a drag must pass to count; a quick flick (≥ 0.6 px/ms over ≥ 40 px) counts too. */
export const SWIPE_PX = 96;
export const FLICK_PX_PER_MS = 0.6;

/** What a finished drag means: Forgot (left), Got it (right), too easy (up), or nothing (snap back). */
export function swipeDecision(dx: number, dy: number, ms = 1000): Swipe | null {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  const fast = (d: number) => d >= 40 && d / Math.max(ms, 1) >= FLICK_PX_PER_MS;
  if (dy < 0 && ay > ax * 1.2 && (ay >= SWIPE_PX || fast(ay))) return 'up';
  if (ax > ay && (ax >= SWIPE_PX || fast(ax))) return dx > 0 ? 'right' : 'left';
  return null;
}

/* ───────────── combo chip ───────────── */

/** "🔥 n" in the top bar. Pulses when it goes up; grey at 0. */
export function ComboChip({ n }: { n: number }) {
  const prev = useRef(n);
  const [pulse, setPulse] = useState(0);
  useEffect(() => {
    if (n > prev.current) setPulse((p) => p + 1);
    prev.current = n;
  }, [n]);
  return (
    <span key={pulse} className={`ck-chip${n ? '' : ' zero'}${pulse ? ' pulse' : ''}`} role="status"
      aria-label={n ? `Combo: ${n} right in a row` : 'Combo: 0'}>
      <span aria-hidden="true">🔥</span> <span className="num">{n}</span>
    </span>
  );
}

/* ───────────── XP toasts ───────────── */

export interface XpToast { id: number; text: string; tone?: 'good' | 'soft' }

/** Floating "+10" toasts under the top bar; each fades up and away by itself. */
export function useXpToasts(): [XpToast[], (text: string, tone?: XpToast['tone']) => void] {
  const [list, setList] = useState<XpToast[]>([]);
  const seq = useRef(0);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((t) => clearTimeout(t)), []);
  const push = (text: string, tone: XpToast['tone'] = 'good') => {
    const id = ++seq.current;
    setList((l) => [...l.slice(-2), { id, text, tone }]);
    timers.current.push(window.setTimeout(() => setList((l) => l.filter((x) => x.id !== id)), 1300));
  };
  return [list, push];
}

export function XpToasts({ list }: { list: XpToast[] }) {
  return (
    <div className="ck-toasts" aria-live="polite">
      {list.map((t) => <span key={t.id} className={`ck-toast ${t.tone ?? 'good'}`}>{t.text}</span>)}
    </div>
  );
}

/* ───────────── confetti ───────────── */

const CONFETTI_COLORS = ['var(--t1)', 'var(--t2)', 'var(--t3)', 'var(--t4)', 'var(--accent)'];

/** A one-off burst of CSS confetti (nothing with reduced motion). */
export function Confetti({ count = 28 }: { count?: number }) {
  const reduced = useReducedMotion();
  const pieces = useRef(Array.from({ length: count }, (_, i) => ({
    left: (i * 37 + 11) % 100,
    delay: ((i * 53) % 40) / 100,
    dur: 1.6 + ((i * 29) % 90) / 100,
    rot: (i * 67) % 360,
    drift: ((i * 41) % 60) - 30,
    color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
    w: i % 3 === 0 ? 8 : 6,
  }))).current;
  if (reduced) return null;
  return (
    <div className="ck-confetti" aria-hidden="true">
      {pieces.map((p, i) => (
        <i key={i} style={{
          left: `${p.left}%`, background: p.color, width: p.w, animationDelay: `${p.delay}s`, animationDuration: `${p.dur}s`,
          ['--rot' as string]: `${p.rot}deg`, ['--drift' as string]: `${p.drift}px`,
        }} />
      ))}
    </div>
  );
}

/* ───────────── daily ring ───────────── */

/** The daily goal (§12: cards answered today of `Settings.dailyCards`) as an indigo ring. Past the goal the ring stays
 *  full, turns green and gets a small check: "74 of 50 cards" is fine. */
export function DailyRing({ done, total, size = 96, unit = 'cards' }: { done: number; total: number; size?: number; unit?: string }) {
  const r = size / 2 - 7;
  const c = 2 * Math.PI * r;
  const f = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
  const met = total > 0 && done >= total;
  return (
    <div className={`ck-ring${met ? ' met' : ''}`} style={{ width: size, height: size }} role="img"
      aria-label={`${done} of ${total} ${unit} today${met ? ', goal reached' : ''}`}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--track)" strokeWidth="8" />
        <circle className="arc" cx={size / 2} cy={size / 2} r={r} fill="none" stroke={met ? 'var(--good)' : 'var(--accent)'} strokeWidth="8" strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - f)} transform={`rotate(-90 ${size / 2} ${size / 2})`} />
      </svg>
      <div className="in"><b className="num">{done}</b><small>of {total} {unit}</small></div>
      {met && <span className="ring-met" title="Goal reached" aria-hidden="true"><Icon name="check" size={13} stroke={3.2} /></span>}
    </div>
  );
}

/* ───────────── soft sounds (off by default, device-local) ───────────── */

const SOUNDS_KEY = 'diandian.sounds';
export function soundsOn(): boolean {
  try { return localStorage.getItem(SOUNDS_KEY) === '1'; } catch { return false; }
}
export function setSoundsOn(on: boolean) {
  try { localStorage.setItem(SOUNDS_KEY, on ? '1' : '0'); } catch { /* private mode */ }
}

let ctx: AudioContext | null = null;
type Beep = 'ok' | 'bad' | 'combo' | 'done' | 'tap';
const NOTES: Record<Beep, [number, number][]> = {
  ok: [[880, 0], [1320, 0.07]],
  bad: [[220, 0]],
  combo: [[880, 0], [1100, 0.06], [1320, 0.12]],
  done: [[660, 0], [880, 0.1], [1320, 0.2]],
  tap: [[1200, 0]],
};

/** A short, quiet WebAudio blip. Does nothing unless Sounds is on in Settings. */
export function beep(kind: Beep) {
  if (!soundsOn() || typeof window === 'undefined') return;
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    ctx ??= new AC();
    if (ctx.state === 'suspended') void ctx.resume();
    const t0 = ctx.currentTime;
    for (const [f, at] of NOTES[kind]) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0, t0 + at);
      g.gain.linearRampToValueAtTime(kind === 'bad' ? 0.05 : 0.06, t0 + at + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + (kind === 'bad' ? 0.22 : 0.14));
      o.connect(g).connect(ctx.destination);
      o.start(t0 + at);
      o.stop(t0 + at + 0.25);
    }
  } catch { /* no audio */ }
}
