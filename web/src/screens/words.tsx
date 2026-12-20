// My words (#/words, Cards tab): every word you've started, as small cards on a wall you can scroll through.
// Filters Known (default) · Learning · Red (marked Don't know) · All started; order by level, strongest or next
// review. Tap a tile and it flies forward from its exact spot into a big card (FLIP: measured tile rect → the
// centred card, a rounded box that grows while the tile's hanzi cross-fades into the card's content) with the
// reading, meanings, an example, the characters and the memory line. Swipe left/right or ←/→ moves along the wall;
// ×, the backdrop, Esc or a swipe down shrinks it back into its tile. Reduced motion: fades instead of flying.
// Also the Cards tab's "My words" entry box. Styles: words.css (the entry box: home.css).
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { Engine, LevelIndex, Word, WordState } from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { KeyHints, type KeyHint } from '../ui/components';
import { useEngine, useEngineVersion, useSettings } from '../ui/engine-context';
import { humanInterval, levelShort, shortInterval } from '../ui/format';
import { useReducedMotion } from '../ui/fun';
import { Icon } from '../ui/icons';
import { goBack, navigate, wordsHash, WORDS_FILTERS, type WordsFilter, type WordsSort } from '../ui/router';
import { HanziText, Pinyin, Reading, SentenceRuby } from '../ui/ruby';
import { play } from '../ui/voice';
import './home.css';
import './words.css';

/* ───────────── data ───────────── */

export type WallStatus = 'known' | 'learning' | 'new';
/** 3 = pinyin faded (strong) · 2 = faint · 1 = getting there, or learning · 0 = not started. */
export type Strength = 0 | 1 | 2 | 3;

/** One tile: a started (or red-marked) word, with what the wall needs to filter, sort and draw it. */
export interface WallItem {
  id: string;
  hanzi: string;
  pinyin: string;
  meaning: string;
  level: LevelIndex;
  /** Position in the whole list (level, then list order). */
  order: number;
  /** By the recog card, as the Cards tab counts (§11 DeckStats): Review = known; any card in (re)learning = learning. */
  status: WallStatus;
  /** Marked Don't know (§8). */
  red: boolean;
  strength: Strength;
  /** Recog stability in days (0 without a card). */
  stability: number;
  /** Recog due (ms); Infinity without a card. */
  due: number;
}

export interface Wall {
  /** Every started or red word, in list order. */
  items: WallItem[];
  counts: Record<WordsFilter, number>;
}

/**
 * One pass over the word list (~7,200 words: about 2–3 ms with the real engine). Same rules as the deck counts
 * (`deckOverview`): words without a meaning are left out; known = recog card in Review; learning = not known and
 * some card in learning steps; red = the latest mark is Don't know.
 */
export function buildWall(engine: Engine): Wall {
  const items: WallItem[] = [];
  const counts: Record<WordsFilter, number> = { known: 0, learning: 0, red: 0, started: 0 };
  let order = 0;
  for (let l = 0; l <= 6; l++) {
    for (const w of engine.words(l as LevelIndex)) {
      order++;
      if (!w.meanings?.length) continue;
      const red = engine.markOf(w.id) === 'unknown';
      const st = engine.wordState(w.id);
      const recog = st.cards.find((c) => c.type === 'recog');
      const status: WallStatus = recog?.state === 'review' ? 'known'
        : st.cards.some((c) => c.state === 'learning' || c.state === 'relearning') ? 'learning' : 'new';
      if (status === 'new' && !red) continue;
      const strength: Strength = status === 'known' ? (st.support === 'none' ? 3 : st.support === 'faint' ? 2 : 1)
        : status === 'learning' ? 1 : 0;
      if (status !== 'new') { counts[status]++; counts.started++; }
      if (red) counts.red++;
      items.push({
        id: w.id, hanzi: w.hanzi, pinyin: w.pinyin, meaning: w.meanings[0] ?? '', level: w.level, order,
        status, red, strength,
        stability: recog && recog.state !== 'new' ? recog.stability : 0,
        due: recog && recog.state !== 'new' ? recog.due : Infinity,
      });
    }
  }
  return { items, counts };
}

/** The tiles of one filter, in the chosen order. */
export function filterWall(items: WallItem[], filter: WordsFilter, sort: WordsSort = 'level'): WallItem[] {
  const keep: (i: WallItem) => boolean =
    filter === 'known' ? (i) => i.status === 'known'
      : filter === 'learning' ? (i) => i.status === 'learning'
        : filter === 'red' ? (i) => i.red
          : (i) => i.status !== 'new';
  const out = items.filter(keep);
  if (sort === 'strong') out.sort((a, b) => b.stability - a.stability || a.order - b.order);
  else if (sort === 'due') out.sort((a, b) => (a.due === b.due ? 0 : a.due < b.due ? -1 : 1) || a.order - b.order);
  return out;
}

/** The wall, rebuilt after every engine change. */
export function useWall(): Wall {
  const engine = useEngine();
  const v = useEngineVersion();
  return useMemo(() => buildWall(engine), [engine, v]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** "Known · pinyin faded · next review in 5 days" (same wording as the Word page). */
export function memoryLine(st: WordState, now = Date.now()): { text: string; tone: 'new' | 'learning' | 'known' } {
  const recog = st.cards.find((c) => c.type === 'recog');
  if (!recog || recog.state === 'new') return { text: 'Not started yet', tone: 'new' };
  const next = recog.due > now ? `next review in ${humanInterval(shortInterval(recog.due - now))}` : 'due now';
  if (recog.state === 'learning' || recog.state === 'relearning') return { text: `Learning · ${next}`, tone: 'learning' };
  if (st.support === 'none') return { text: `Known · pinyin faded · ${next}`, tone: 'known' };
  if (st.support === 'faint') return { text: `Known · familiar · ${next}`, tone: 'known' };
  return { text: `Known · getting there · ${next}`, tone: 'known' };
}

const n = (x: number) => x.toLocaleString('en-US');
const STATUS_TEXT: Record<Strength, string> = { 3: 'pinyin faded', 2: 'familiar', 1: 'getting there', 0: 'not started' };
const FILTER_LABEL: Record<WordsFilter, string> = { known: 'Known', learning: 'Learning', red: 'Red', started: 'All started' };
const SORT_LABEL: Record<WordsSort, string> = { level: 'Level', strong: 'Strongest', due: 'Next review' };
const cpLen = (s: string) => [...s].length;
/** Characters per line for the tile's font size: one line up to 4, two lines from 5. */
const perLine = (len: number) => (len <= 4 ? len : Math.ceil(len / 2));

/* ───────────── tiles ───────────── */

function tileLabel(i: WallItem): string {
  const state = i.status === 'known' ? `known, ${STATUS_TEXT[i.strength]}` : i.status === 'learning' ? 'learning' : 'not started';
  return `${i.hanzi} ${i.pinyin}: ${i.meaning}. ${state}${i.red ? ', marked don’t know' : ''}`;
}

/** A tiny flash card: the hanzi and a 3-step strength meter (red dot for Don't know). Cheap: no hooks, memoized. */
const Tile = memo(function Tile({ item, index, away }: { item: WallItem; index: number; away: boolean }) {
  const len = cpLen(item.hanzi);
  return (
    <button type="button" className={`wt k-${item.status}${item.red ? ' red' : ''}${len > 4 ? ' two' : ''}${away ? ' away' : ''}`}
      data-i={index} data-wid={item.id} aria-label={tileLabel(item)} style={{ ['--n' as string]: perLine(len) } as CSSProperties}>
      <span className="wt-hz" lang="zh-Hant-TW">{item.hanzi}</span>
      <i className={`wt-m s${item.strength}`} aria-hidden="true"><b /><b /><b /></i>
      {item.red && <i className="wt-red" aria-hidden="true" />}
    </button>
  );
}, (a, b) => a.index === b.index && a.away === b.away && a.item.id === b.item.id && a.item.strength === b.item.strength
  && a.item.red === b.item.red && a.item.status === b.item.status);

/** First paint renders this many tiles; the rest follow in chunks so a wall of thousands never blocks. */
const FIRST = 320;
const CHUNK = 640;

type Cell = { k: 'h'; level: LevelIndex; count: number; first: number } | { k: 't'; item: WallItem; i: number };

function Grid({ list, sort, away, all, gridRef, onOpen }: {
  list: WallItem[]; sort: WordsSort; away: string | null; all: boolean;
  gridRef: React.RefObject<HTMLDivElement>; onOpen: (i: number, el: HTMLElement) => void;
}) {
  const [shown, setShown] = useState(() => (all ? list.length : Math.min(list.length, FIRST)));
  useEffect(() => {
    if (shown >= list.length) return;
    const t = setTimeout(() => setShown((s) => Math.min(list.length, s + CHUNK)), 16);
    return () => clearTimeout(t);
  }, [shown, list.length]);

  // By level: a small heading before each level's tiles.
  const cells = useMemo<Cell[]>(() => {
    const out: Cell[] = [];
    list.forEach((item, i) => {
      if (sort === 'level' && (i === 0 || list[i - 1].level !== item.level)) {
        let count = 0;
        for (let j = i; j < list.length && list[j].level === item.level; j++) count++;
        out.push({ k: 'h', level: item.level, count, first: i });
      }
      out.push({ k: 't', item, i });
    });
    return out;
  }, [list, sort]);

  return (
    <div className="wl-grid" ref={gridRef} onClick={(e) => {
      const b = (e.target as Element).closest<HTMLElement>('.wt[data-i]');
      if (b) onOpen(Number(b.dataset.i), b);
    }}>
      {cells.map((c) => {
        if (c.k === 'h') {
          if (c.first >= shown) return null;
          return (
            <h2 className="wl-lv" key={`h${c.level}`}>
              <span className="lv-badge">{levelShort(c.level)}</span>{LEVEL_NAMES[c.level]}<small className="num">{n(c.count)}</small>
            </h2>
          );
        }
        if (c.i >= shown) return null;
        return <Tile key={c.item.id} item={c.item} index={c.i} away={c.item.id === away} />;
      })}
    </div>
  );
}

function Empty({ filter }: { filter: WordsFilter }) {
  const text: Record<WordsFilter, [string, string]> = {
    known: ['No known words yet', 'A word moves here once it passes its first reviews in Cards.'],
    learning: ['Nothing in learning right now', 'New words you are still learning show up here.'],
    red: ['No red words', 'Tap a word while reading and choose Don’t know: it shows up here, in red.'],
    started: ['No words started yet', 'Learn your first words in Cards and they collect here.'],
  };
  const [t, sub] = text[filter];
  return (
    <div className="wl-empty">
      <div className="wl-empty-tiles" aria-hidden="true"><i /><i /><i /></div>
      <b>{t}</b>
      <span>{sub}</span>
      <button type="button" className="btn soft press" onClick={() => navigate('#/cards')}>Start cards</button>
    </div>
  );
}

/* ───────────── the screen ───────────── */

/** Set when "Open word" leaves the wall, so Back lands on the same tile. */
let returnTo: string | null = null;

interface Focus { list: WallItem[]; index: number; from: DOMRect; font: number }

export function WordsScreen({ filter = 'known', sort = 'level' }: { filter?: WordsFilter; sort?: WordsSort }) {
  const wall = useWall();
  const live = useMemo(() => filterWall(wall.items, filter, sort), [wall, filter, sort]);
  // While a card is open the wall holds still (marking or peeking inside the card must not reshuffle it).
  const [focus, setFocus] = useState<Focus | null>(null);
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const list = focus?.list ?? live;
  const gridRef = useRef<HTMLDivElement>(null);
  const [back] = useState(() => returnTo);
  useEffect(() => { returnTo = null; }, []);

  const tileOf = useCallback((id: string) => gridRef.current?.querySelector<HTMLElement>(`.wt[data-wid="${id}"]`) ?? null, []);

  const open = useCallback((index: number, el: HTMLElement) => {
    if (focusRef.current) return;
    const hz = el.querySelector('.wt-hz');
    const font = hz ? parseFloat(getComputedStyle(hz).fontSize) || 28 : 28;
    setFocus({ list: live, index, from: el.getBoundingClientRect(), font });
  }, [live]);

  // Back from "Open word": the same tile, centred and focused (after the shell's scroll-to-top).
  useEffect(() => {
    if (!back) return;
    const t = setTimeout(() => {
      const el = tileOf(back);
      el?.scrollIntoView?.({ block: 'center' });
      el?.focus({ preventScroll: true });
    }, 0);
    return () => clearTimeout(t);
  }, [back, tileOf]);

  const closed = useCallback(() => {
    const f = focusRef.current;
    const id = f ? f.list[f.index]?.id : null;
    setFocus(null);
    // The tile is visible again after this render: give it the focus back.
    if (id) requestAnimationFrame(() => tileOf(id)?.focus({ preventScroll: true }));
  }, [tileOf]);
  const setIndex = useCallback((index: number) => setFocus((f) => (f ? { ...f, index } : f)), []);

  // On a narrow phone the chip row scrolls sideways: keep the chosen one in sight.
  const chipsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = chipsRef.current;
    const on = row?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!row || !on || row.scrollWidth <= row.clientWidth) return;
    if (on.offsetLeft + on.offsetWidth > row.scrollLeft + row.clientWidth || on.offsetLeft < row.scrollLeft) {
      row.scrollLeft = Math.max(0, on.offsetLeft - 16);
    }
  }, [filter]);

  const c = wall.counts;
  return (
    <div className="page hm wl">
      <header className="wl-head">
        <button type="button" className="icon-btn press" aria-label="Back to Cards" onClick={() => goBack('#/decks')}>
          <Icon name="back" size={22} stroke={2} />
        </button>
        <div className="wl-title">
          <h1 className="h1">My words</h1>
          <div className="d">{n(c.known)} known · {n(c.learning)} learning{c.red ? ` · ${n(c.red)} red` : ''}</div>
        </div>
        <label className="wl-sort">
          <span className="sr-only">Sort</span>
          <select value={sort} aria-label="Sort words" onChange={(e) => navigate(wordsHash(filter, e.target.value as WordsSort), { replace: true })}>
            {(Object.keys(SORT_LABEL) as WordsSort[]).map((s) => <option key={s} value={s}>{SORT_LABEL[s]}</option>)}
          </select>
          <Icon name="chevron" size={14} stroke={2.4} className="wl-sort-ic" />
        </label>
      </header>

      <div className="wl-chips" role="group" aria-label="Show words" ref={chipsRef}>
        {WORDS_FILTERS.map((f) => (
          <button key={f} type="button" className={`wl-chip press f-${f}`} aria-pressed={f === filter}
            onClick={() => { if (f !== filter) navigate(wordsHash(f, sort), { replace: true }); }}>
            {f === 'red' && <i className="dot" aria-hidden="true" />}{FILTER_LABEL[f]}<span className="num">{n(c[f])}</span>
          </button>
        ))}
      </div>

      {list.length
        ? <Grid key={`${filter}.${sort}`} list={list} sort={sort} away={focus ? list[focus.index]?.id ?? null : null}
            all={!!back} gridRef={gridRef} onOpen={open} />
        : <Empty filter={filter} />}

      {focus && list[focus.index] && (
        <WordFocus list={focus.list} index={focus.index} from={focus.from} font={focus.font}
          onIndex={setIndex} tileOf={tileOf} onClosed={closed} />
      )}
    </div>
  );
}

/* ───────────── the big card ───────────── */

const FLY_MS = 360;
const FADE_MS = 170;
const R_TILE = 12;
const R_CARD = 24;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const easeOutCubic = (t: number) => 1 - (1 - t) ** 3;
/** A gentle overshoot (≈ 1 %) for the way out of the tile. */
const easeOutSoftBack = (t: number) => { const c1 = 0.6, c3 = c1 + 1, u = t - 1; return 1 + c3 * u ** 3 + c1 * u ** 2; };
const raf = (fn: () => void) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(fn) : window.setTimeout(fn, 16));
const caf = (id: number) => { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id); clearTimeout(id); };

const FOCUS_KEYS: readonly KeyHint[] = [[['←', '→'], 'previous / next'], ['P', 'play'], ['Esc', 'close']];

/** Each character of the word with its reading and meanings (chars.json). */
function charsOf(engine: Engine, word: Word) {
  const seen = new Set<string>();
  return [...word.hanzi].flatMap((c, i) => {
    if (seen.has(c) || !word.syl[i]) return [];
    seen.add(c);
    return [{ c, syl: word.syl[i], tone: word.tones[i], meanings: engine.char(c)?.meanings ?? [] }];
  });
}

/** Locks the page under the card; returns the undo. Keeps the width when a classic scrollbar disappears. */
function lockScroll(): () => void {
  const html = document.documentElement;
  const bar = window.innerWidth - html.clientWidth;
  const prev = { overflow: html.style.overflow, pad: html.style.paddingRight };
  html.style.overflow = 'hidden';
  if (bar > 0) html.style.paddingRight = `${bar}px`;
  return () => { html.style.overflow = prev.overflow; html.style.paddingRight = prev.pad; };
}

interface Anim {
  p: number;
  raf: number;
  /** The card's resting rect (the stage). */
  F: { left: number; top: number; width: number; height: number };
  /** The tile's rect. */
  T: { left: number; top: number; width: number; height: number };
  /** Where a swipe down let go: the way back starts there. */
  off: { x: number; y: number };
  /** No tile to fly to/from (or reduced motion): fade instead. */
  fade: boolean;
  closing: boolean;
}

/**
 * Flip the word's mark from the big card (Alex 2026-12-20): a red word offers "Mark as known"; any other word offers
 * "Mark as don't know" (§8: due now, next grade capped at Hard, shows red).
 */
function MarkToggle({ wordId, red }: { wordId: string; red: boolean }) {
  const engine = useEngine();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => { setNote(null); }, [wordId]);
  const mark = async (known: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      await engine.mark(wordId, known, 'words');
      setNote(known ? 'Marked as known.' : 'Marked as don’t know: it comes back in today’s cards.');
    } finally { setBusy(false); }
  };
  return (
    <div className="wf-mark">
      {red ? (
        <button type="button" className="btn wf-mk know press" disabled={busy} onClick={() => void mark(true)}>
          <Icon name="check" size={17} stroke={2.6} />Mark as known
        </button>
      ) : (
        <button type="button" className="btn wf-mk dont press" disabled={busy} onClick={() => void mark(false)}>
          <Icon name="close" size={17} stroke={2.6} />Mark as don’t know
        </button>
      )}
      <div className="wf-mk-note" aria-live="polite">{note}</div>
    </div>
  );
}

function WordFocus({ list, index, from, font, onIndex, tileOf, onClosed }: {
  list: WallItem[]; index: number; from: DOMRect; font: number;
  onIndex: (i: number) => void; tileOf: (id: string) => HTMLElement | null; onClosed: () => void;
}) {
  const engine = useEngine();
  useEngineVersion();
  const { audioRate } = useSettings();
  const reduced = useReducedMotion();
  const item = list[index];
  const word = engine.word(item.id);
  const state = engine.wordState(item.id);
  const red = engine.markOf(item.id) === 'unknown';
  const mem = memoryLine(state);
  const sentence = word?.sentences.map((id) => engine.sentence(id)).find((s) => !!s);
  const chars = useMemo(() => (word ? charsOf(engine, word) : []), [engine, word]);

  const stageRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const faceRef = useRef<HTMLDivElement>(null);
  const faceHz = useRef<HTMLSpanElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [dir, setDir] = useState<0 | 1 | -1>(0);
  const a = useRef<Anim>({
    p: 0, raf: 0, F: { left: 0, top: 0, width: 0, height: 0 },
    T: { left: from.left, top: from.top, width: from.width, height: from.height }, off: { x: 0, y: 0 }, fade: reduced, closing: false,
  });

  const measure = () => {
    const r = stageRef.current?.getBoundingClientRect();
    if (r) a.current.F = { left: r.left, top: r.top, width: r.width, height: r.height };
  };

  /** Draws the flight at progress p (0 = the tile, 1 = the card). */
  const paint = useCallback((p: number) => {
    const s = a.current;
    const card = cardRef.current, body = bodyRef.current, face = faceRef.current, scrim = scrimRef.current;
    if (!card || !body || !face || !scrim) return;
    scrim.style.opacity = String(clamp01(p));
    const { F, T, off } = s;
    if (s.fade || F.width < 1 || T.width < 1) {
      // Fade (reduced motion, or no tile to fly to): rise in a little; leave downwards from where a swipe let go.
      card.style.transform = `translate(${off.x}px, ${off.y + (1 - p) * 24}px) scale(${0.97 + 0.03 * clamp01(p)})`;
      card.style.opacity = String(clamp01(p));
      body.style.opacity = '';
      face.style.opacity = '0';
      return;
    }
    const x = T.left + (F.left + off.x - T.left) * p;
    const y = T.top + (F.top + off.y - T.top) * p;
    const w = T.width + (F.width - T.width) * p;
    const h = T.height + (F.height - T.height) * p;
    const sx = w / F.width, sy = h / F.height;
    const r = R_TILE + (R_CARD - R_TILE) * clamp01(p);
    card.style.opacity = '';
    card.style.transform = `translate(${x - F.left}px, ${y - F.top}px) scale(${sx}, ${sy})`;
    card.style.borderRadius = `${r / sx}px / ${r / sy}px`;
    // The content stays undistorted: a uniform scale (fit to width), pinned to the top, fading in late.
    body.style.transform = `scale(1, ${sx / sy})`;
    body.style.opacity = String(clamp01((p - 0.38) / 0.5));
    // The tile's hanzi grows with the card and fades out early.
    const k = w / T.width;
    face.style.transform = `scale(${k / sx}, ${k / sy})`;
    face.style.opacity = String(clamp01(1 - p / 0.5));
  }, []);

  /** At rest: hand everything back to CSS. */
  const settle = useCallback(() => {
    const card = cardRef.current, body = bodyRef.current, face = faceRef.current, scrim = scrimRef.current;
    if (!card || !body || !face || !scrim) return;
    for (const el of [card, body, face, scrim]) { el.style.transform = ''; el.style.opacity = ''; }
    card.style.borderRadius = '';
    face.style.opacity = '0';
    a.current.off = { x: 0, y: 0 };
  }, []);

  const run = useCallback((to: 0 | 1, done?: () => void) => {
    const s = a.current;
    caf(s.raf);
    const from0 = s.p;
    const dur = (s.fade ? FADE_MS : FLY_MS) * Math.max(0.35, Math.abs(to - from0));
    const ease = to === 1 && !s.fade ? easeOutSoftBack : easeOutCubic;
    const t0 = performance.now();
    const step = () => {
      const t = clamp01((performance.now() - t0) / dur); // (not the frame's timestamp: its clock differs in some engines)
      s.p = from0 + (to - from0) * ease(t);
      paint(s.p);
      if (t < 1) s.raf = raf(step);
      else { s.p = to; done?.(); }
    };
    s.raf = raf(step);
  }, [paint]);

  // Open: draw the card on top of the tile before the first paint, then fly.
  useLayoutEffect(() => {
    measure();
    paint(0);
    cardRef.current?.focus({ preventScroll: true });
    run(1, () => { settle(); setReady(true); });
    const unlock = lockScroll();
    const onResize = () => { if (!a.current.closing) measure(); };
    window.addEventListener('resize', onResize);
    return () => { caf(a.current.raf); unlock(); window.removeEventListener('resize', onResize); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const itemRef = useRef(item);
  itemRef.current = item;
  const close = useCallback(() => {
    const s = a.current;
    if (s.closing) return;
    s.closing = true;
    setReady(false);
    if (cardRef.current) cardRef.current.style.transition = '';
    const tile = tileOf(itemRef.current.id);
    if (tile) {
      // The tile may differ from the one that opened (←/→): fly back at its hanzi size.
      const hz = tile.querySelector('.wt-hz');
      const px = hz ? parseFloat(getComputedStyle(hz).fontSize) : NaN;
      if (faceHz.current && px > 0) faceHz.current.style.fontSize = `${px}px`;
      // Bring the tile into view first (the page is locked, but it can still be scrolled from code).
      const r0 = tile.getBoundingClientRect();
      const bottomBar = window.innerWidth < 760 ? 90 : 16;
      if (r0.top < 16 || r0.bottom > window.innerHeight - bottomBar) tile.scrollIntoView?.({ block: 'center' });
      const r = tile.getBoundingClientRect();
      s.T = { left: r.left, top: r.top, width: r.width, height: r.height };
    }
    s.fade = reduced || !tile;
    measure();
    if (s.p >= 1) paint(1);
    run(0, onClosed);
  }, [tileOf, onClosed, reduced, paint, run]);

  // The index as of the last ←/→ (several presses can land before the next render).
  const at = useRef(index);
  useEffect(() => { at.current = index; }, [index]);
  const go = useCallback((d: 1 | -1) => {
    const j = at.current + d;
    if (a.current.closing || j < 0 || j >= list.length) return;
    at.current = j;
    setDir(d);
    onIndex(j);
  }, [list.length, onIndex]);

  const say = useCallback(() => {
    if (word) void play(engine.audioUrl(word), { rate: audioRate, fallbackText: word.hanzi }).catch(() => undefined);
  }, [engine, word, audioRate]);

  // A new word: back to the top of its content; touch scrolling only when it doesn't fit.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = 0;
    el.dataset.over = el.scrollHeight > el.clientHeight + 1 ? '1' : '';
  }, [item.id]);

  // Keys: Esc closes, ←/→ move, P plays, Tab stays inside the card.
  const keys = useRef({ close, go, say });
  keys.current = { close, go, say };
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target instanceof Element ? e.target : null;
      if (e.key === 'Escape') { e.preventDefault(); keys.current.close(); return; } // an open word bubble eats Esc first
      if (e.key === 'Tab') { trapTab(e, cardRef.current); return; }
      if (t?.closest('input, textarea, select, .word-bubble') || document.querySelector('.word-bubble')) return;
      if (e.key === 'ArrowRight') { e.preventDefault(); keys.current.go(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); keys.current.go(-1); }
      else if ((e.key === 'p' || e.key === 'P') && !e.repeat) keys.current.say();
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  /* swipe: ← → move along the wall, ↓ closes */
  const drag = useRef<{ x: number; y: number; t: number; id: number; axis: 'x' | 'y' | null } | null>(null);
  const dragged = useRef(false);
  /** A word bubble was open when the backdrop was pressed: that tap only closes the bubble. */
  const scrimDown = useRef(false);
  const snapBack = () => {
    const card = cardRef.current, scrim = scrimRef.current;
    if (!card) return;
    card.style.transition = 'transform .24s cubic-bezier(.2, .9, .3, 1.15)';
    card.style.transform = '';
    if (scrim) scrim.style.opacity = '';
    window.setTimeout(() => { if (cardRef.current) cardRef.current.style.transition = ''; }, 260);
  };
  const onPointerDown = (e: React.PointerEvent) => {
    dragged.current = false;
    if (!ready || a.current.closing || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if ((e.target as Element).closest('button, a, select')) return;
    drag.current = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId, axis: null };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    const card = cardRef.current;
    if (!d || d.id !== e.pointerId || !card) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.axis) {
      if (Math.hypot(dx, dy) < 10) return;
      const top = (scrollRef.current?.scrollTop ?? 0) <= 0;
      if (Math.abs(dx) > Math.abs(dy)) d.axis = 'x';
      else if (dy > 0 && top) d.axis = 'y';
      else { drag.current = null; return; }
      dragged.current = true;
      try { card.setPointerCapture?.(e.pointerId); } catch { /* jsdom */ }
    }
    if (d.axis === 'x') {
      const edge = (dx > 0 && index === 0) || (dx < 0 && index === list.length - 1);
      const x = edge ? dx * 0.25 : dx;
      card.style.transform = `translate(${x}px, 0) rotate(${x / 36}deg)`;
    } else {
      const y = Math.max(0, dy);
      card.style.transform = `translate(0, ${y}px)`;
      if (scrimRef.current) scrimRef.current.style.opacity = String(1 - Math.min(0.7, y / 480));
    }
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.id !== e.pointerId || !d.axis) return;
    window.setTimeout(() => { dragged.current = false; }, 0); // only the click that ends this drag is swallowed
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    const ms = Math.max(1, performance.now() - d.t);
    if (d.axis === 'x') {
      const step: 1 | -1 = dx < 0 ? 1 : -1;
      const far = Math.abs(dx) > 80 || (Math.abs(dx) > 30 && Math.abs(dx) / ms > 0.5);
      snapBack();
      if (far) go(step);
    } else if (dy > 110 || (dy > 40 && dy / ms > 0.5)) {
      a.current.off = { x: 0, y: Math.max(0, dy) };
      close();
    } else snapBack();
  };

  if (!word) return null;
  const len = cpLen(word.hanzi);

  const ui = (
    <div className={`wf${reduced ? ' calm' : ''}`}>
      <div className="wf-scrim" ref={scrimRef}
        onPointerDown={() => { scrimDown.current = !!document.querySelector('.word-bubble'); }}
        onClick={() => { if (!scrimDown.current) close(); }} />
      <div className="wf-stage" ref={stageRef}>
        <div className="wf-card" ref={cardRef} role="dialog" aria-modal="true" tabIndex={-1}
          aria-label={`${word.hanzi} ${word.pinyin}: ${word.meanings[0] ?? ''}`} data-peek-context="words"
          onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
          onPointerCancel={() => { if (drag.current?.axis) snapBack(); drag.current = null; }}
          onClickCapture={(e) => { if (dragged.current) { dragged.current = false; e.stopPropagation(); e.preventDefault(); } }}>
          <div className="wf-face" ref={faceRef} aria-hidden="true">
            <span lang="zh-Hant-TW" ref={faceHz} style={{ fontSize: `${font}px` }}>{list[index].hanzi}</span>
          </div>
          <div className="wf-body" ref={bodyRef}>
            <div className="wf-top">
              <span className="wf-tag">{LEVEL_NAMES[word.level]}{word.pos ? ` · ${word.pos}` : ''}</span>
              {red && <span className="wf-tag red"><i />Don’t know</span>}
              <button type="button" className="wf-x press" aria-label="Close" onClick={close}><Icon name="close" size={20} stroke={2.2} /></button>
            </div>
            <div className="wf-scroll" ref={scrollRef}>
              <div key={word.id} className={`wf-content${dir > 0 ? ' in-r' : dir < 0 ? ' in-l' : ''}`}>
                <div className="ck-hz wf-hz" style={{ ['--n' as string]: Math.max(1, len) } as CSSProperties}>
                  <HanziText text={word.hanzi} word={word} />
                </div>
                <div className="ck-py-row">
                  <span className="ck-py"><Reading word={word} /></span>
                  <button type="button" className="ck-audio press" aria-label="Play the word (P)" onClick={say}><Icon name="sound" size={16} /></button>
                </div>
                <div className="ck-mean wf-mean">{word.meanings.slice(0, 4).join('; ') || 'No meaning yet'}</div>
                {(word.senseNote || word.mainland) && (
                  <div className="in-note">
                    {word.senseNote}{word.senseNote && word.mainland ? ' · ' : ''}
                    {word.mainland && <>Mainland: <span className="zh">{word.mainland}</span></>}
                  </div>
                )}
                <div className={`wf-mem t-${mem.tone}`}><i aria-hidden="true" />{mem.text}</div>
                <MarkToggle wordId={word.id} red={red} />
                {sentence && (
                  <div className="ck-ex wf-ex">
                    <div className="s"><SentenceRuby sentence={sentence} highlight={word.id} /></div>
                    <div className="tr">{sentence.en}</div>
                  </div>
                )}
                {chars.length > 1 && (
                  <div className="wf-chars" aria-label="Characters">
                    {chars.map((ch) => (
                      <div className="wf-ch" key={ch.c}>
                        <span className="c"><HanziText text={ch.c} /></span>
                        <span className="t">
                          <Pinyin syl={[ch.syl]} tones={[ch.tone]} />
                          <small>{ch.meanings.slice(0, 3).join('; ') || '—'}</small>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <div className="wf-foot">
              <div className="wf-nav">
                <button type="button" className="wf-arrow press" aria-label="Previous word" disabled={index === 0} onClick={() => go(-1)}>
                  <Icon name="back" size={18} stroke={2.2} />
                </button>
                <span className="num" aria-live="polite">{n(index + 1)} / {n(list.length)}</span>
                <button type="button" className="wf-arrow press" aria-label="Next word" disabled={index === list.length - 1} onClick={() => go(1)}>
                  <Icon name="chevron" size={18} stroke={2.2} />
                </button>
              </div>
              <a href={`#/word/${word.id}`} className="wf-open press" onClick={(e) => {
                if (e.metaKey || e.ctrlKey) return;
                e.preventDefault();
                returnTo = word.id;
                navigate(`#/word/${word.id}`);
              }}>Open word<Icon name="chevron" size={16} stroke={2.2} /></a>
            </div>
          </div>
        </div>
        {ready && (
          <>
            <button type="button" className="wf-side prev press" aria-label="Previous word" tabIndex={-1} disabled={index === 0} onClick={() => go(-1)}>
              <Icon name="back" size={22} stroke={2.2} />
            </button>
            <button type="button" className="wf-side next press" aria-label="Next word" tabIndex={-1} disabled={index === list.length - 1} onClick={() => go(1)}>
              <Icon name="chevron" size={22} stroke={2.2} />
            </button>
          </>
        )}
      </div>
      <div className={`wf-keys${ready ? ' on' : ''}`} aria-hidden="true"><KeyHints hints={FOCUS_KEYS} /></div>
    </div>
  );
  return createPortal(ui, document.body);
}

/** Keeps Tab inside the card (a word bubble opened from the keyboard may hold the focus outside it). */
function trapTab(e: KeyboardEvent, card: HTMLElement | null) {
  if (!card) return;
  const active = document.activeElement;
  if (active instanceof Element && active.closest('.word-bubble')) return;
  const items = [...card.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]')];
  if (!items.length) { e.preventDefault(); card.focus(); return; }
  const first = items[0], last = items[items.length - 1];
  const inside = active instanceof Node && card.contains(active);
  if (!inside || (e.shiftKey && (active === first || active === card))) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
  else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
}

/* ───────────── the Cards tab entry ───────────── */

/** "My words" on the Cards tab: a strip of your strongest words as tiny cards, the counts, → #/words. */
export function MyWordsBox() {
  const wall = useWall();
  const c = wall.counts;
  const strip = useMemo(() => {
    const known = wall.items.filter((i) => i.status === 'known').sort((x, y) => y.stability - x.stability || x.order - y.order);
    const rest = wall.items.filter((i) => i.status === 'learning');
    return [...known, ...rest].slice(0, 16);
  }, [wall]);
  return (
    <a href="#/words" className="box mw press" aria-label={`My words: ${n(c.known)} known, ${n(c.learning)} learning${c.red ? `, ${n(c.red)} red` : ''}. See them all`}
      onClick={(e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); navigate('#/words'); }}>
      <header className="bx-h">
        <div>
          <h2>My words</h2>
          <p className="bx-sub">{c.started ? 'Every word you’ve started, as cards' : 'Words you learn collect here, as cards'}</p>
        </div>
        <span className="bx-link">See all<Icon name="chevron" size={16} stroke={2.2} /></span>
      </header>
      {strip.length > 0 && (
        <div className="mw-strip" aria-hidden="true">
          {strip.map((i) => {
            const len = cpLen(i.hanzi);
            return (
              <span key={i.id} className={`mw-t s${i.strength} k-${i.status}`} style={{ ['--n' as string]: Math.min(4, len) } as CSSProperties}>
                <span lang="zh-Hant-TW">{len > 4 ? `${[...i.hanzi].slice(0, 3).join('')}…` : i.hanzi}</span>
              </span>
            );
          })}
        </div>
      )}
      <div className="mw-leg">
        <span><i className="k" /><b className="num">{n(c.known)}</b> known</span>
        <span><i className="l" /><b className="num">{n(c.learning)}</b> learning</span>
        {c.red > 0 && <span><i className="rd" /><b className="num">{n(c.red)}</b> red</span>}
      </div>
    </a>
  );
}
