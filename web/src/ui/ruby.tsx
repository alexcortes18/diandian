// Fading Ruby + the shared word bubble (CONTRACTS §3, §8).
// Every Chinese text goes through <Ruby> (one token): per-character <ruby> with tone-colored pinyin (or zhuyin),
// support full/faint/none, reading mode Auto/拼/字, and the word bubble: Mac hover (≈ 250 ms; moving between
// words switches; leaving closes; click pins), iPhone tap (tap elsewhere closes; press-and-hold also opens),
// keyboard (focusable words, Enter opens, Esc closes). The bubble shows the token with its reading and meaning,
// one row per character (chars.json meanings), Know / Don't know marks and "Open word" for list words.
// Peek rule: a peek is recorded only when the word's pinyin was hidden/faint AND the bubble stayed open ≥ 600 ms
// or was clicked/tapped.
import {
  createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode,
} from 'react';
import type { Sentence, Support, Token, Tone, Word } from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { useEngine, useEngineVersion, useSettings } from './engine-context';
import { pinyinToZhuyin, toneOf } from './format';
import { navigate } from './router';

export const HOVER_OPEN_MS = 250;
/** Moving from one word to the next while a bubble is open. */
export const HOVER_SWITCH_MS = 60;
export const HOVER_CLOSE_MS = 140;
export const PEEK_AFTER_MS = 600;
export const HOLD_MS = 380;

/* ───────────── bubble state ───────────── */

export interface BubbleTarget {
  text: string;
  syl?: string[];
  tones?: Tone[];
  zhuyin?: string[];
  wordId?: string;
  /** Support as shown when it opened (decides whether opening counts as a peek). */
  shown: Support;
  context: string;
  /** Show Know / Don't know (false for the card's own word on intro screens). */
  marks: boolean;
}

type OpenHow = 'hover' | 'click' | 'tap' | 'key';

interface BubbleState {
  key: string;
  target: BubbleTarget;
  rect: DOMRect;
  pinned: boolean;
  /** Opened from the keyboard: focus moves into the bubble and back on close. */
  viaKey: boolean;
  el: HTMLElement;
}

interface BubbleApi {
  hoverStart(key: string, target: BubbleTarget, el: HTMLElement): void;
  hoverEnd(key: string): void;
  /** Click / tap / Enter: opens pinned, or closes when this word's pinned bubble is already open. */
  press(key: string, target: BubbleTarget, el: HTMLElement, how: Exclude<OpenHow, 'hover'>): void;
  close(): void;
  activeKey: string | null;
}

const BubbleCtx = createContext<BubbleApi | null>(null);

/** Narrows the bubble inside a card: `disable` turns it off for one word (Review front), `hideMarks` hides
 *  Know / Don't know for one word (intro screens, where the intro buttons decide). */
export interface BubbleScopeValue { disable?: string; hideMarks?: string; off?: boolean }
const ScopeCtx = createContext<BubbleScopeValue>({});
export function BubbleScope({ children, ...v }: BubbleScopeValue & { children: ReactNode }) {
  const value = useMemo(() => v, [v.disable, v.hideMarks, v.off]); // eslint-disable-line react-hooks/exhaustive-deps
  return <ScopeCtx.Provider value={value}>{children}</ScopeCtx.Provider>;
}

export function WordBubbleProvider({ children }: { children: ReactNode }) {
  const engine = useEngine();
  const [state, setState] = useState<BubbleState | null>(null);
  const ref = useRef<BubbleState | null>(null);
  ref.current = state;
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Bubble key that already recorded its peek (one per opening). */
  const peeked = useRef<string | null>(null);

  const clearT = (t: React.MutableRefObject<ReturnType<typeof setTimeout> | null>) => {
    if (t.current) { clearTimeout(t.current); t.current = null; }
  };

  const recordPeek = useCallback((s: BubbleState) => {
    const { wordId, shown, context } = s.target;
    if (!wordId || (shown !== 'none' && shown !== 'faint') || peeked.current === s.key) return;
    peeked.current = s.key;
    void engine.peek(wordId, context);
  }, [engine]);

  const show = useCallback((next: BubbleState) => {
    clearT(openTimer); clearT(closeTimer); clearT(peekTimer);
    const prev = ref.current;
    if (!prev || prev.key !== next.key) peeked.current = null;
    ref.current = next;
    setState(next);
    if (next.pinned) recordPeek(next);
    else peekTimer.current = setTimeout(() => {
      const cur = ref.current;
      if (cur && cur.key === next.key) recordPeek(cur);
    }, PEEK_AFTER_MS);
  }, [recordPeek]);

  const close = useCallback(() => {
    clearT(openTimer); clearT(closeTimer); clearT(peekTimer);
    const prev = ref.current;
    ref.current = null;
    setState(null);
    if (prev?.viaKey && prev.el.isConnected) prev.el.focus();
  }, []);

  const hoverStart = useCallback((key: string, target: BubbleTarget, el: HTMLElement) => {
    const cur = ref.current;
    if (cur?.key === key) { clearT(closeTimer); return; }
    if (cur?.pinned) return; // a pinned bubble stays until Esc / click outside
    clearT(openTimer);
    openTimer.current = setTimeout(() => {
      if (!el.isConnected) return;
      show({ key, target, rect: el.getBoundingClientRect(), pinned: false, viaKey: false, el });
    }, cur ? HOVER_SWITCH_MS : HOVER_OPEN_MS);
  }, [show]);

  const hoverEnd = useCallback((key: string) => {
    clearT(openTimer);
    const cur = ref.current;
    if (!cur || cur.key !== key || cur.pinned) return;
    clearT(closeTimer);
    closeTimer.current = setTimeout(() => { if (ref.current && !ref.current.pinned) close(); }, HOVER_CLOSE_MS);
  }, [close]);

  const press = useCallback((key: string, target: BubbleTarget, el: HTMLElement, how: Exclude<OpenHow, 'hover'>) => {
    const cur = ref.current;
    if (cur?.key === key && cur.pinned) { close(); return; }
    if (cur?.key === key) { // hover-opened → pin it (counts as a click for the peek rule)
      const next = { ...cur, pinned: true, viaKey: how === 'key' };
      ref.current = next;
      setState(next);
      clearT(peekTimer); clearT(closeTimer);
      recordPeek(next);
      return;
    }
    show({ key, target, rect: el.getBoundingClientRect(), pinned: true, viaKey: how === 'key', el });
  }, [close, show, recordPeek]);

  // Bubble hover keeps it open; leaving it closes an unpinned bubble.
  const bubbleEnter = useCallback(() => clearT(closeTimer), []);
  const bubbleLeave = useCallback(() => {
    const cur = ref.current;
    if (cur && !cur.pinned) hoverEnd(cur.key);
  }, [hoverEnd]);
  const pin = useCallback(() => {
    const cur = ref.current;
    if (!cur || cur.pinned) return;
    const next = { ...cur, pinned: true };
    ref.current = next;
    setState(next);
    clearT(peekTimer);
    recordPeek(next);
  }, [recordPeek]);

  useEffect(() => {
    if (!state) return;
    const onDown = (e: Event) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest?.('.word-bubble') || t?.closest?.('[data-bubble-key]')) return;
      close();
    };
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
    const onScroll = (e: Event) => {
      const t = e.target as HTMLElement | null;
      if (t && t instanceof Element && t.closest('.word-bubble')) return;
      close();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', close);
    window.addEventListener('hashchange', close);
    document.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('hashchange', close);
      document.removeEventListener('scroll', onScroll, true);
    };
  }, [state !== null, close]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => { clearT(openTimer); clearT(closeTimer); clearT(peekTimer); }, []);

  const api = useMemo<BubbleApi>(() => ({ hoverStart, hoverEnd, press, close, activeKey: state?.key ?? null }),
    [hoverStart, hoverEnd, press, close, state?.key]);
  return (
    <BubbleCtx.Provider value={api}>
      {children}
      {state && <WordBubble key={state.key} state={state} onClose={close} onEnter={bubbleEnter} onLeave={bubbleLeave} onPin={pin} />}
    </BubbleCtx.Provider>
  );
}

/** Older name, kept for the app shell and tests. */
export const PeekProvider = WordBubbleProvider;

/* ───────────── the bubble ───────────── */

const HAN = /\p{Script=Han}/u;

function WordBubble({ state, onClose, onEnter, onLeave, onPin }: {
  state: BubbleState; onClose: () => void; onEnter: () => void; onLeave: () => void; onPin: () => void;
}) {
  const engine = useEngine();
  useEngineVersion();
  const { script } = useSettings();
  const { target, rect } = state;
  const word = target.wordId ? engine.word(target.wordId) : undefined;
  const mark = word ? engine.markOf(word.id) : null;
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; ax: number; below: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const cps = [...target.text];
  const rows = cps.flatMap((c, i) => {
    if (!HAN.test(c)) return [];
    const info = engine.char(c);
    const s = target.syl?.[i] || info?.syl[0] || '';
    return [{ c, s, t: (target.tones?.[i] || toneOf(s)) as Tone, z: target.zhuyin?.[i], meanings: info?.meanings ?? [] }];
  });
  // A one-character list word already says it all in the head line.
  const showRows = rows.length > 1 || !word;
  const here = typeof location !== 'undefined' && word && location.hash.replace(/\/say$/, '') === `#/word/${word.id}`;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth, h = el.offsetHeight;
    const vw = window.innerWidth || document.documentElement.clientWidth, vh = window.innerHeight || document.documentElement.clientHeight;
    const cx = rect.left + rect.width / 2;
    const left = Math.max(8, Math.min(cx - w / 2, vw - 8 - w));
    const roomAbove = rect.top - 12 - 8;
    const roomBelow = vh - rect.bottom - 12 - 8;
    const below = h > roomAbove && roomBelow >= roomAbove;
    let top = below ? rect.bottom + 12 : rect.top - h - 10;
    top = Math.max(8, Math.min(top, vh - 8 - h)); // never off-screen, even when neither side fits
    setPos({ left, top, ax: Math.min(Math.max(14, cx - left - 6), w - 26), below });
  }, [rect, mark, rows.length]);

  // Keyboard: focus moves into the bubble.
  useEffect(() => {
    if (!state.viaKey || !ref.current) return;
    (ref.current.querySelector<HTMLElement>('button') ?? ref.current).focus();
  }, [state.viaKey]);

  const setMark = async (known: boolean) => {
    if (!word || busy) return;
    setBusy(true);
    try { await engine.mark(word.id, known, target.context); } finally { setBusy(false); }
  };

  const reading = (syl: string[] | undefined, tones: Tone[] | undefined, zy: string[] | undefined) => {
    if (!syl) return null;
    if (script === 'zhuyin') {
      return syl.map((s, i) => s && <span key={i} className={`p${tones?.[i] || toneOf(s) || 5}`}>{zy?.[i] || pinyinToZhuyin(s, (tones?.[i] || toneOf(s)) as Tone)} </span>);
    }
    return <Pinyin syl={syl} tones={tones} />;
  };
  const label = `${target.text} ${(target.syl ?? []).join(' ')}`.trim();

  return (
    <div ref={ref} role="dialog" aria-label={label} tabIndex={-1}
      className={`word-bubble peek-bubble${pos?.below ? ' below' : ''}${state.pinned ? ' pinned' : ''}`}
      onPointerEnter={(e) => e.pointerType === 'mouse' && onEnter()}
      onPointerLeave={(e) => e.pointerType === 'mouse' && onLeave()}
      onPointerDown={onPin}
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, ['--ax' as string]: `${pos?.ax ?? 30}px` }}>
      <div className="ph">
        <b lang="zh-Hant-TW">{target.text}</b>
        <span className="rd">{reading(target.syl, target.tones, target.zhuyin)}</span>
      </div>
      {word && (
        <div className="mean">
          {word.meanings.length ? word.meanings.slice(0, 3).join('; ') : 'No meaning yet'}
          <span className="wlv"> · {LEVEL_NAMES[word.level]}</span>
        </div>
      )}
      {!word && rows.length === 1 && rows[0].meanings.length > 0 && <div className="mean">{rows[0].meanings.join('; ')}</div>}
      {!word && <div className="nl">Not in the word list</div>}
      {showRows && !(rows.length === 1 && !word) && rows.length > 0 && (
        <ul className="chars" aria-label="Characters">
          {rows.map((r, i) => (
            <li key={i}>
              <b lang="zh-Hant-TW">{r.c}</b>
              <span className="cp">{script === 'zhuyin'
                ? <span className={`p${r.t || 5}`}>{r.z || (r.s ? pinyinToZhuyin(r.s, r.t) : '')}</span>
                : r.s ? <span className={`p${r.t || 5}`}>{r.s}</span> : null}</span>
              <span className="cm">{r.meanings.length ? r.meanings.join('; ') : '—'}</span>
            </li>
          ))}
        </ul>
      )}
      {word && (
        <div className="acts">
          {target.marks && (
            <div className="marks" role="group" aria-label="Do you know this word?">
              <button type="button" className={`mk know${mark === 'known' ? ' on' : ''}`} aria-pressed={mark === 'known'}
                disabled={busy} onClick={() => void setMark(true)}>Know</button>
              <button type="button" className={`mk dont${mark === 'unknown' ? ' on' : ''}`} aria-pressed={mark === 'unknown'}
                disabled={busy} onClick={() => void setMark(false)}>Don't know</button>
            </div>
          )}
          {!here && (
            <button type="button" className="open" onClick={() => { onClose(); navigate(`#/word/${word.id}`); }}>
              Open word <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
            </button>
          )}
        </div>
      )}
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
  /** List word: enables per-word support, marks and "Open word". */
  wordId?: string;
  /** Overrides the engine's support (e.g. a headword that always shows pinyin). */
  support?: Support;
  /** Ignore the reading mode toggle (tests and placement use 'hanzi'). */
  forceMode?: 'auto' | 'pinyin' | 'hanzi';
  /** False: no bubble (plain reading). */
  peekable?: boolean;
  /** Characters only, no reading row at all (headwords, the level test). */
  bare?: boolean;
  className?: string;
}

export function Ruby({ text, syl, tones, zhuyin, wordId, support, forceMode, peekable = true, bare = false, className = '' }: RubyProps) {
  const engine = useEngine();
  const settings = useSettings();
  const bubble = useContext(BubbleCtx);
  const scope = useContext(ScopeCtx);
  const key = useId();
  const [bright, setBright] = useState(false);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const held = useRef(false);
  const lastPointer = useRef<string>('');

  const cps = [...text];
  const hasHan = cps.some((c) => HAN.test(c));
  const hasReading = !!syl && syl.some(Boolean);
  const mode = forceMode ?? settings.readingMode;
  const base: Support = support ?? (wordId ? engine.supportFor(wordId) : 'full');
  const shown: Support = bare ? 'none' : mode === 'pinyin' ? 'full' : mode === 'hanzi' ? 'none' : base;
  const canBubble = peekable && !!bubble && !scope.off && hasHan && !(wordId && scope.disable === wordId);
  const active = bubble?.activeKey === key;
  const mark = wordId && settings.wordColors ? engine.markOf(wordId) : null;

  // A faint word that was brightened stays bright until it changes.
  useEffect(() => { setBright(false); }, [shown, wordId]);

  const target = (el: HTMLElement): BubbleTarget => ({
    text, syl, tones, zhuyin, wordId, shown,
    context: el.closest<HTMLElement>('[data-peek-context]')?.dataset.peekContext ?? 'reading',
    marks: !!wordId && scope.hideMarks !== wordId,
  });
  const clearHold = () => { if (holdTimer.current) { clearTimeout(holdTimer.current); holdTimer.current = null; } };
  const press = (el: HTMLElement, how: 'click' | 'tap' | 'key') => {
    if (shown === 'faint') setBright(true);
    if (canBubble) bubble!.press(key, target(el), el, how);
  };

  const onPointerEnter = (e: PointerEvent<HTMLElement>) => {
    lastPointer.current = e.pointerType;
    if (e.pointerType === 'mouse' && canBubble) bubble!.hoverStart(key, target(e.currentTarget), e.currentTarget);
  };
  const onPointerLeave = (e: PointerEvent<HTMLElement>) => {
    clearHold();
    if (e.pointerType === 'mouse' && canBubble) bubble!.hoverEnd(key);
  };
  const onPointerDown = (e: PointerEvent<HTMLElement>) => {
    lastPointer.current = e.pointerType;
    if (e.pointerType === 'mouse' || e.button > 0) return;
    held.current = false;
    const el = e.currentTarget;
    clearHold();
    holdTimer.current = setTimeout(() => { holdTimer.current = null; held.current = true; press(el, 'tap'); }, HOLD_MS);
  };
  const onPointerUp = (e: PointerEvent<HTMLElement>) => {
    if (e.pointerType === 'mouse') return;
    if (!holdTimer.current) return; // the hold already opened it
    clearHold();
    press(e.currentTarget, 'tap');
  };
  const onClick = (e: MouseEvent<HTMLElement>) => {
    e.preventDefault();
    if (lastPointer.current === 'mouse') press(e.currentTarget, 'click');
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); press(e.currentTarget, 'key'); }
  };

  if (!hasHan || (!hasReading && !canBubble)) return <span className={`w plain ${className}`}>{text}</span>;

  const useZhuyin = settings.script === 'zhuyin';
  const cls = ['w', `s-${shown}`, bare && 'bare', bright && 'bright', active && 'peek', mark && `mk-${mark}`,
    !canBubble && shown !== 'faint' && 'plain', className].filter(Boolean).join(' ');
  const interactive = canBubble || shown === 'faint';
  const markNote = mark === 'known' ? ', marked known' : mark === 'unknown' ? ", marked don't know" : '';

  return (
    <span className={cls} data-bubble-key={canBubble ? key : undefined} data-support={shown} lang="zh-Hant-TW"
      {...(interactive ? {
        role: 'button', tabIndex: 0, 'aria-label': canBubble ? `${text}${markNote}, show reading and meaning` : text,
        'aria-expanded': canBubble ? active : undefined,
        onPointerEnter, onPointerLeave, onPointerDown, onPointerUp, onPointerCancel: clearHold, onClick, onKeyDown,
        onContextMenu: (e: { preventDefault(): void }) => e.preventDefault(),
      } : {})}>
      {bare || !hasReading ? text : cps.map((c, i) => {
        const s = syl![i] ?? '';
        if (!s) return <span key={i}>{c}</span>;
        const t = (tones?.[i] || toneOf(s)) as Tone;
        if (useZhuyin) {
          const z = zhuyin?.[i] || pinyinToZhuyin(s, t);
          const body = z.replace(/[ˊˇˋ˙]/g, '');
          const mk = (z.match(/[ˊˇˋ]/) ?? [''])[0];
          return (
            <span key={i} className={`zc t${t || 5}`}>
              <span className="h">{c}</span>
              <span className="zcol" aria-hidden={shown === 'none' && !active ? true : undefined}>
                {z.startsWith('˙') && <i className="nd">˙</i>}<span className="zs">{body}</span>
              </span>
              <span className="zm">{mk}</span>
            </span>
          );
        }
        return <ruby key={i} className={`r${t}`}>{c}<rt aria-hidden={shown === 'none' && !active ? true : undefined}>{s}</rt></ruby>;
      })}
    </span>
  );
}

export function WordRuby({ word, support, className, peekable, bare }: { word: Word; support?: Support; className?: string; peekable?: boolean; bare?: boolean }) {
  return <Ruby text={word.hanzi} syl={word.syl} tones={word.tones} zhuyin={word.zhuyin} wordId={word.id}
    support={support} className={className} peekable={peekable} bare={bare} />;
}

/** Zhuyin of a token from its list word, when the token is spelled like the word. */
function tokenZhuyin(engine: ReturnType<typeof useEngine>, tk: Token): string[] | undefined {
  const w = tk.w ? engine.word(tk.w) : undefined;
  return w && w.hanzi === tk.t ? w.zhuyin : undefined;
}

/** Tokens → Ruby per token (punctuation plain). `emphasis`: word id marked with the `em` class (its reading still
 *  follows the normal support, unlike `highlight`, which forces full pinyin). */
export function TokensRuby({ tokens, blank, renderBlank, highlight, emphasis, bare, forceMode }: {
  tokens: Token[]; blank?: number; renderBlank?: () => ReactNode; highlight?: string; emphasis?: string; bare?: boolean; forceMode?: RubyProps['forceMode'];
}) {
  const engine = useEngine();
  return (
    <>
      {tokens.map((tk, i) => {
        if (i === blank && renderBlank) return <span key={i}>{renderBlank()}</span>;
        if (!tk.syl && !(bare && HAN.test(tk.t))) return <span key={i}>{tk.t}</span>;
        return <Ruby key={i} text={tk.t} syl={tk.syl} tones={tk.tones} zhuyin={tokenZhuyin(engine, tk)} wordId={tk.w}
          support={highlight && tk.w === highlight ? 'full' : undefined} bare={bare} forceMode={forceMode}
          className={emphasis && tk.w === emphasis ? 'em' : undefined} />;
      })}
    </>
  );
}

/** A tokenized sentence with per-word support. `renderBlank` replaces token `blank` (cloze). */
export function SentenceRuby({ sentence, tokens, blank, renderBlank, highlight, emphasis, forceMode, className = '' }: {
  sentence?: Sentence; tokens?: Token[]; blank?: number; renderBlank?: () => ReactNode;
  /** Word id to always show with full pinyin (the word being studied). */
  highlight?: string;
  /** Word id to mark (class `em`) without changing its reading (⑫ read: the target word). */
  emphasis?: string;
  /** Ignore the per-word support and the reading mode ('pinyin': every word with its reading). */
  forceMode?: RubyProps['forceMode'];
  className?: string;
}) {
  return (
    <span className={`sent ${className}`}>
      <TokensRuby tokens={tokens ?? sentence?.tokens ?? []} blank={blank} renderBlank={renderBlank} highlight={highlight}
        emphasis={emphasis} forceMode={forceMode} />
    </span>
  );
}

/**
 * Free Chinese text with the bubble but no reading row (headwords, the level test, Summary rows):
 * tokenized by the engine; a list word given as `word` is used as one token when the text is that word.
 */
export function HanziText({ text, word, className = '' }: { text: string; word?: Word; className?: string }) {
  const tokenize = useTokenizer();
  const tokens = useMemo<Token[]>(() => (word && word.hanzi === text
    ? [{ t: word.hanzi, w: word.id, syl: word.syl, tones: word.tones }]
    : tokenize(text)), [text, word, tokenize]);
  return <span className={`htext ${className}`} lang="zh-Hant-TW"><TokensRuby tokens={tokens} bare /></span>;
}

/**
 * Greedy longest-match tokenizer over the pack's words, for text that arrives without tokens (Talk replies).
 * Uses the engine's tokenizer (which knows character readings) when it gives readings; the local fallback is
 * for engines without it.
 */
export function useTokenizer(): (text: string) => Token[] {
  const engine = useEngine();
  return useMemo(() => {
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
