// Fading Ruby: per-character <ruby> with tone-colored pinyin (or optional zhuyin), support full/faint/none,
// reading mode Auto/拼/字, tap/press-and-hold peek (bubble with pinyin + meaning → engine.peek()).
import {
  createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type PointerEvent, type ReactNode,
} from 'react';
import type { Sentence, Support, Token, Tone, Word } from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { useEngine, useSettings } from './engine-context';
import { pinyinToZhuyin, toneOf } from './format';
import { navigate } from './router';

/* ───────────── peek bubble ───────────── */

interface PeekState { key: string; wordId: string; rect: DOMRect }
interface PeekApi {
  open(key: string, wordId: string, el: HTMLElement): void;
  close(): void;
  activeKey: string | null;
}
const PeekCtx = createContext<PeekApi | null>(null);
// Where a peek happened ("review", "cloze", "talk"…) comes from the nearest [data-peek-context] attribute.

export function PeekProvider({ children }: { children: ReactNode }) {
  const engine = useEngine();
  const [peek, setPeek] = useState<PeekState | null>(null);
  const peekRef = useRef<PeekState | null>(null);
  peekRef.current = peek;

  const close = useCallback(() => setPeek(null), []);
  const open = useCallback((key: string, wordId: string, el: HTMLElement) => {
    if (peekRef.current?.key === key) { setPeek(null); return; }
    setPeek({ key, wordId, rect: el.getBoundingClientRect() });
    void engine.peek(wordId, el.closest<HTMLElement>('[data-peek-context]')?.dataset.peekContext ?? 'reading');
  }, [engine]);

  useEffect(() => {
    if (!peek) return;
    const onDown = (e: Event) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest('.peek-bubble') || t?.closest('[data-peek-key]')) return;
      setPeek(null);
    };
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') setPeek(null); };
    const onMove = () => setPeek(null);
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('resize', onMove);
    window.addEventListener('hashchange', onMove);
    document.addEventListener('scroll', onMove, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onMove);
      window.removeEventListener('hashchange', onMove);
      document.removeEventListener('scroll', onMove, true);
    };
  }, [peek]);

  const api = useMemo<PeekApi>(() => ({ open, close, activeKey: peek?.key ?? null }), [open, close, peek?.key]);
  return (
    <PeekCtx.Provider value={api}>
      {children}
      {peek && <PeekBubble wordId={peek.wordId} rect={peek.rect} onClose={close} />}
    </PeekCtx.Provider>
  );
}

function PeekBubble({ wordId, rect, onClose }: { wordId: string; rect: DOMRect; onClose: () => void }) {
  const engine = useEngine();
  const word = engine.word(wordId);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; ax: number; below: boolean } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth, h = el.offsetHeight, vw = window.innerWidth;
    const cx = rect.left + rect.width / 2;
    const left = Math.min(Math.max(8, cx - w / 2), vw - 8 - w);
    const below = rect.top - h - 12 < 8;
    const top = below ? rect.bottom + 12 : rect.top - h - 10;
    setPos({ left, top, ax: Math.min(Math.max(14, cx - left - 6), w - 26), below });
  }, [rect]);
  if (!word) return null;
  return (
    <div ref={ref} role="dialog" aria-label={`${word.hanzi} ${word.pinyin}`}
      className={`peek-bubble${pos?.below ? ' below' : ''}`}
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, ['--ax' as string]: `${pos?.ax ?? 30}px` }}>
      <div className="ph"><b>{word.hanzi}</b><span><Pinyin syl={word.syl} tones={word.tones} /></span></div>
      <div className="mean">
        {word.meanings.length ? word.meanings.slice(0, 3).join('; ') : 'No meaning yet'} · {LEVEL_NAMES[word.level]}
      </div>
      <button className="open" onClick={() => { onClose(); navigate(`#/word/${word.id}`); }}>
        Open word <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
      </button>
    </div>
  );
}

/* ───────────── readings ───────────── */

/** Tone-colored pinyin, one span per syllable: <span class="p2">xí</span><span class="p4">guàn</span>. */
export function Pinyin({ syl, tones, sep = '' }: { syl: string[]; tones?: Tone[]; sep?: string }) {
  return (
    <>
      {syl.map((s, i) => s && (
        <span key={i} className={`p${tones?.[i] || toneOf(s)}`}>{s}{sep && i < syl.length - 1 ? sep : ''}</span>
      ))}
    </>
  );
}

/** The reading line under a headword: pinyin, or zhuyin when that script is chosen. */
export function Reading({ word }: { word: Word }) {
  const { script } = useSettings();
  if (script === 'zhuyin' && word.zhuyin.some(Boolean)) {
    return <span className="zh">{word.zhuyin.map((z, i) => z && <span key={i} className={`p${word.tones[i] || 5}`}>{z} </span>)}</span>;
  }
  return <Pinyin syl={word.syl} tones={word.tones} />;
}

/* ───────────── Ruby ───────────── */

export interface RubyProps {
  text: string;
  syl?: string[];
  tones?: Tone[];
  zhuyin?: string[];
  /** List word: enables per-word support and peeking. */
  wordId?: string;
  /** Overrides the engine's support (e.g. a headword that always shows pinyin). */
  support?: Support;
  /** Ignore the reading mode toggle (tests and placement use 'hanzi'). */
  forceMode?: 'auto' | 'pinyin' | 'hanzi';
  peekable?: boolean;
  className?: string;
}

export function Ruby({ text, syl, tones, zhuyin, wordId, support, forceMode, peekable = true, className = '' }: RubyProps) {
  const engine = useEngine();
  const settings = useSettings();
  const peek = useContext(PeekCtx);
  const key = useId();
  const [bright, setBright] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const held = useRef(false);

  const cps = [...text];
  const mode = forceMode ?? settings.readingMode;
  const base: Support = support ?? (wordId ? engine.supportFor(wordId) : 'full');
  const shown: Support = mode === 'pinyin' ? 'full' : mode === 'hanzi' ? 'none' : base;
  const canPeek = peekable && !!wordId && !!peek;
  const active = peek?.activeKey === key;

  // A faint word that was brightened stays bright until it changes.
  useEffect(() => { setBright(false); }, [shown, wordId]);

  const clear = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null; } };
  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    if (!canPeek || e.button > 0) return;
    held.current = false;
    const el = e.currentTarget;
    clear();
    timer.current = setTimeout(() => { held.current = true; timer.current = null; peek!.open(key, wordId!, el); }, 380);
  };
  const onPointerUp = (e: PointerEvent<HTMLElement>) => {
    if (!timer.current) return; // long press already opened the bubble
    clear();
    tap(e.currentTarget);
  };
  const tap = (el: HTMLElement) => {
    if (shown === 'faint' && !bright) { setBright(true); return; }
    if (canPeek) peek!.open(key, wordId!, el);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); tap(e.currentTarget); }
  };

  if (!syl || !syl.some(Boolean)) return <span className={`w plain ${className}`}>{text}</span>;

  const useZhuyin = settings.script === 'zhuyin';
  const cls = ['w', `s-${shown}`, bright && 'bright', active && 'peek', !canPeek && shown !== 'faint' && 'plain', className].filter(Boolean).join(' ');
  const interactive = canPeek || shown === 'faint';

  return (
    <span className={cls} data-peek-key={key} data-support={shown}
      {...(interactive ? {
        role: 'button', tabIndex: 0, 'aria-label': canPeek ? `${text}, show reading` : text,
        onPointerDown, onPointerUp, onPointerLeave: clear, onPointerCancel: clear, onKeyDown,
        onClick: (e: { preventDefault(): void }) => e.preventDefault(),
        onContextMenu: (e: { preventDefault(): void }) => e.preventDefault(),
      } : {})}>
      {cps.map((c, i) => {
        const s = syl[i] ?? '';
        if (!s) return <span key={i}>{c}</span>;
        const t = (tones?.[i] || toneOf(s)) as Tone;
        if (useZhuyin) {
          const z = zhuyin?.[i] || pinyinToZhuyin(s, t);
          const body = z.replace(/[ˊˇˋ˙]/g, '');
          const mark = (z.match(/[ˊˇˋ]/) ?? [''])[0];
          return (
            <span key={i} className={`zc t${t || 5}`}>
              <span className="h">{c}</span>
              <span className="zcol" aria-hidden={shown === 'none' && !active ? true : undefined}>
                {z.startsWith('˙') && <i className="nd">˙</i>}<span className="zs">{body}</span>
              </span>
              <span className="zm">{mark}</span>
            </span>
          );
        }
        return <ruby key={i} className={`r${t}`}>{c}<rt aria-hidden={shown === 'none' && !active ? true : undefined}>{s}</rt></ruby>;
      })}
    </span>
  );
}

export function WordRuby({ word, support, className, peekable }: { word: Word; support?: Support; className?: string; peekable?: boolean }) {
  return <Ruby text={word.hanzi} syl={word.syl} tones={word.tones} zhuyin={word.zhuyin} wordId={word.id}
    support={support} className={className} peekable={peekable} />;
}

/** A tokenized sentence with per-word support. `renderBlank` replaces token `blank` (cloze). */
export function SentenceRuby({ sentence, tokens, blank, renderBlank, highlight, className = '' }: {
  sentence?: Sentence; tokens?: Token[]; blank?: number; renderBlank?: () => ReactNode;
  /** Word id to always show with full pinyin (the word being studied). */
  highlight?: string; className?: string;
}) {
  const engine = useEngine();
  const list = tokens ?? sentence?.tokens ?? [];
  return (
    <span className={`sent ${className}`}>
      {list.map((tk, i) => {
        if (i === blank && renderBlank) return <span key={i}>{renderBlank()}</span>;
        if (!tk.syl) return <span key={i}>{tk.t}</span>;
        const w = tk.w ? engine.word(tk.w) : undefined;
        const zy = w && [...w.hanzi].length === [...tk.t].length ? w.zhuyin : undefined;
        return <Ruby key={i} text={tk.t} syl={tk.syl} tones={tk.tones} zhuyin={zy} wordId={tk.w}
          support={highlight && tk.w === highlight ? 'full' : undefined} />;
      })}
    </span>
  );
}

/**
 * Greedy longest-match tokenizer over the pack's words, for text that arrives without tokens (Talk replies).
 * Han text that isn't a list word gets no reading (the Engine API doesn't expose character readings).
 */
export function useTokenizer(): (text: string) => Token[] {
  const engine = useEngine();
  return useMemo(() => {
    // The engine knows readings for characters outside the list too; the local fallback is for engines without it.
    const viaEngine = (text: string) => engine.tokenize(text);
    if (engine.tokenize(' ').length && engine.tokenize('你').some((t) => t.syl)) return viaEngine;
    const dict = new Map<string, Word>();
    let maxLen = 1;
    for (let l = 0; l <= 6; l++) {
      for (const w of engine.words(l as 0)) {
        for (const f of [w.hanzi, ...w.forms]) {
          if (!dict.has(f)) dict.set(f, w);
          maxLen = Math.max(maxLen, [...f].length);
        }
      }
    }
    maxLen = Math.min(maxLen, 8);
    return (text: string) => {
      const cps = [...text];
      const out: Token[] = [];
      let plain = '';
      const flush = () => { if (plain) { out.push({ t: plain }); plain = ''; } };
      for (let i = 0; i < cps.length;) {
        let hit: Word | undefined, len = 0;
        for (let n = Math.min(maxLen, cps.length - i); n >= 1; n--) {
          const w = dict.get(cps.slice(i, i + n).join(''));
          if (w) { hit = w; len = n; break; }
        }
        if (hit) {
          flush();
          const t = cps.slice(i, i + len).join('');
          const same = [...hit.hanzi].length === len;
          out.push({ t, w: hit.id, syl: same ? hit.syl : undefined, tones: same ? hit.tones : undefined });
          i += len;
        } else { plain += cps[i]; i += 1; }
      }
      flush();
      return out;
    };
  }, [engine, engine.manifest?.version]);
}
