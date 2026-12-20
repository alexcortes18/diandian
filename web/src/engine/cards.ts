// Cards (CONTRACTS §10): the card ladder, the five Cards builders, decks, match round, fun numbers, topics.
import { State } from 'ts-fsrs';
import { tonelessPinyin, type ContentPack } from './content';
import { dayStartAfter, dayStartOf, studyDay } from './day';
import {
  buildCloze,
  buildFlip,
  buildIntro,
  buildListen,
  dueCards,
  dueTodayCount,
  interleave,
  isActive,
  isBuried,
  isLearning,
  isUnlocked,
  markedUnknown,
  meaningSet,
  meaningText,
  orderForReview,
  overlaps,
  pickDistractors,
  posFamily,
  recogStability,
  shuffle,
  spellings,
  studied,
  REVIEW_CAP,
  type Core,
} from './session';
import { buildRead, canReadInLadder, readDeck, readDeckPlan } from './read';
import type { CardRec, SrsState } from './srs';
import { splitCardId } from './srs';
import type { Card, CardType, Deck, DeckOverview, DeckStats, FunStats, MatchRound, Word } from './types';

/* ───────────── constants ───────────── */

/** FSRS card types a Cards session draws from (speak keeps its own step). */
export const CARDS_TYPES: readonly CardType[] = ['recog', 'listen', 'tone', 'recall', 'cloze'];
export const UNLOCK_TONE_S = 3;
export const UNLOCK_RECALL_S = 4;
/** ⑦ build alternates with ④ reverse once the recall card is this stable (days). */
export const BUILD_RECALL_S = 10;
/** Default number of due cards in one Cards session (new words come on top for the `today` deck). */
export const CARDS_SIZE = 20;
/** First cards of newly unlocked types (listen, tone, recall, cloze) per study day. */
export const UNLOCK_PER_DAY = 20;
/** `today` and `red` decks: one intro after this many other cards. */
export const INTRO_EVERY = 3;
/** Match round: words answered within this window. */
export const MATCH_WINDOW_MS = 30 * 60_000;

export type CardKind = Card['kind'];

const HAN = /\p{Script=Han}/u;

export function isHan(c: string): boolean {
  return HAN.test(c);
}

/** The word has at least one syllable with a real tone (1–4): the tone game makes sense. */
export function hasToneSyllable(w: Word): boolean {
  return (w.tones ?? []).some((t) => t >= 1 && t <= 4);
}

/** ⑦ build works for words of ≥ 2 characters, all Han. */
export function canBuild(w: Word): boolean {
  const cs = [...w.hanzi];
  return cs.length >= 2 && cs.every(isHan);
}

function stabilityOf(rec: CardRec | undefined): number {
  if (!rec || rec.fsrs.state === State.New) return 0;
  return rec.fsrs.stability;
}

/* ───────────── pack indices (built once per pack) ───────────── */

interface CharRow {
  c: string;
  /** Toneless readings. */
  sounds: string[];
  radical?: string;
  parts: string[];
  level: number;
}

interface PackIndex {
  byChar: Map<string, Word[]>;
  /** Toneless syllable → words containing it. */
  bySyl: Map<string, Word[]>;
  /** Toneless pinyin of the whole word → words. */
  byToneless: Map<string, Word[]>;
  /** `${level}|${length}` → words. */
  byLevelLen: Map<string, Word[]>;
  /** `${level}|${pos}` and `${level}|~${posFamily}` → words. */
  byLevelPos: Map<string, Word[]>;
  toneless: Map<string, string>;
  chars: Map<string, CharRow>;
  charsByRadical: Map<string, string[]>;
  charsByPart: Map<string, string[]>;
  charsBySound: Map<string, string[]>;
  charsByLevel: string[][];
}

const indices = new WeakMap<ContentPack, PackIndex>();

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const a = m.get(k);
  if (a) a.push(v);
  else m.set(k, [v]);
}

export function packIndex(pack: ContentPack): PackIndex {
  let idx = indices.get(pack);
  if (idx) return idx;
  idx = {
    byChar: new Map(),
    bySyl: new Map(),
    byToneless: new Map(),
    byLevelLen: new Map(),
    byLevelPos: new Map(),
    toneless: new Map(),
    chars: new Map(),
    charsByRadical: new Map(),
    charsByPart: new Map(),
    charsBySound: new Map(),
    charsByLevel: [[], [], [], [], [], [], []],
  };
  for (const w of pack.wordList) {
    const cs = [...w.hanzi];
    for (const c of new Set(cs)) if (isHan(c)) push(idx.byChar, c, w);
    for (const s of new Set((w.syl ?? []).map(tonelessPinyin).filter(Boolean))) push(idx.bySyl, s, w);
    const tl = tonelessPinyin(w.pinyin ?? '');
    idx.toneless.set(w.id, tl);
    if (tl) push(idx.byToneless, tl, w);
    push(idx.byLevelLen, `${w.level}|${cs.length}`, w);
    push(idx.byLevelPos, `${w.level}|${w.pos}`, w);
    if (posFamily(w.pos) !== w.pos) push(idx.byLevelPos, `${w.level}|~${posFamily(w.pos)}`, w);
  }
  for (const ci of pack.allChars()) {
    if (!ci?.c || !isHan(ci.c)) continue;
    idx.chars.set(ci.c, {
      c: ci.c,
      sounds: [...new Set((ci.syl ?? []).map(tonelessPinyin).filter(Boolean))],
      radical: ci.radical,
      parts: ci.parts ?? [],
      level: ci.firstLevel ?? 6,
    });
  }
  // Characters missing from chars.json (or a pack without it): readings and level from the words.
  const derived = new Set<string>();
  for (const w of pack.wordList) {
    [...w.hanzi].forEach((c, i) => {
      if (!isHan(c)) return;
      const sound = tonelessPinyin(w.syl?.[i] ?? '');
      const row = idx!.chars.get(c);
      if (!row) {
        idx!.chars.set(c, { c, sounds: sound ? [sound] : [], parts: [], level: w.level });
        derived.add(c);
      } else if (derived.has(c)) {
        if (sound && !row.sounds.includes(sound)) row.sounds.push(sound);
        row.level = Math.min(row.level, w.level);
      }
    });
  }
  for (const row of idx.chars.values()) {
    if (row.radical) push(idx.charsByRadical, row.radical, row.c);
    for (const p of row.parts) push(idx.charsByPart, p, row.c);
    for (const s of row.sounds) push(idx.charsBySound, s, row.c);
    idx.charsByLevel[Math.max(0, Math.min(6, row.level))].push(row.c);
  }
  indices.set(pack, idx);
  return idx;
}

/* ───────────── unlocks (§10 ladder) ───────────── */

/** Unlock rules for the Cards types (tone, recall); the rest stay in session.ts. */
export function cardsUnlocked(s: number, w: Word, type: CardType): boolean | undefined {
  switch (type) {
    case 'tone':
      return s >= UNLOCK_TONE_S && hasToneSyllable(w);
    case 'recall':
      return s >= UNLOCK_RECALL_S && meaningText(w) !== '';
    default:
      return undefined;
  }
}

/* ───────────── the ladder: which kind a card is shown as ───────────── */

export interface KindChoice {
  kind: CardKind;
  weight: number;
}

/** Kinds a (word, type) card may be shown as now, with weights (CONTRACTS §10 card ladder). ⑫ read needs the pack
 *  (a sentence must fit); without one in `core` it is left out. */
export function ladderKinds(core: Pick<Core, 'srs'> & Partial<Pick<Core, 'pack'>>, w: Word, type: CardType, allowIntro: boolean): KindChoice[] {
  const rec = core.srs.card(w.id, type);
  const one = (kind: CardKind): KindChoice[] => [{ kind, weight: 1 }];
  if (rec?.seeded && !rec.verified && (type === 'recog' || type === 'listen' || type === 'cloze')) return one('verify');
  switch (type) {
    case 'recog': {
      if (!rec || rec.fsrs.state === State.New) return allowIntro ? one('intro') : [];
      const s = rec.fsrs.stability;
      if (!meaningText(w)) return one('flip');
      // Learning: the first step after "Learn it" is a flip; later steps mix in ③ meaning so day one isn't all flips.
      if (isLearning(rec) || s < 1)
        return rec.fsrs.reps >= 2
          ? [
              { kind: 'meaning', weight: 0.6 },
              { kind: 'flip', weight: 0.4 },
            ]
          : one('flip');
      // ⑫ read: S ≥ 3 d, ③ passed once, and a sentence made of known words
      const read = canReadInLadder(core, w, rec);
      if (s <= 7)
        return read
          ? [
              { kind: 'meaning', weight: 0.4 },
              { kind: 'flip', weight: 0.3 },
              { kind: 'read', weight: 0.3 },
            ]
          : [
              { kind: 'meaning', weight: 0.5 },
              { kind: 'flip', weight: 0.5 },
            ];
      return read
        ? [
            { kind: 'meaning', weight: 0.55 },
            { kind: 'read', weight: 0.3 },
            { kind: 'flip', weight: 0.15 },
          ]
        : [
            { kind: 'meaning', weight: 0.8 },
            { kind: 'flip', weight: 0.2 },
          ];
    }
    case 'listen':
      return [
        { kind: 'listenpick', weight: 0.6 },
        { kind: 'listen', weight: 0.4 },
      ];
    case 'tone':
      return one('tone');
    case 'recall':
      if (stabilityOf(rec) >= BUILD_RECALL_S && canBuild(w))
        return [
          { kind: 'reverse', weight: 0.5 },
          { kind: 'build', weight: 0.5 },
        ];
      return one('reverse');
    case 'cloze':
      return one('cloze');
    default:
      return [];
  }
}

/** Weighted pick that avoids `avoid` whenever another kind is possible. */
export function pickKind(choices: KindChoice[], avoid: CardKind | null, rnd: () => number): CardKind | null {
  if (!choices.length) return null;
  const pool = choices.length > 1 && avoid ? choices.filter((c) => c.kind !== avoid) : choices;
  const list = pool.length ? pool : choices;
  const total = list.reduce((a, c) => a + c.weight, 0);
  let x = rnd() * total;
  for (const c of list) {
    x -= c.weight;
    if (x < 0) return c.kind;
  }
  return list[list.length - 1].kind;
}

/** Fallbacks when a builder can't make its card (too few distractors…). */
const FALLBACK: Partial<Record<CardKind, CardKind[]>> = {
  meaning: ['flip'],
  read: ['meaning', 'flip'],
  listenpick: ['listen'],
  listen: ['listenpick'],
  reverse: ['build'],
  build: ['reverse'],
};

/** Builds the Cards-session card for (word, type): ladder kind (varied against `avoid`), with fallbacks. */
export function buildCardsCard(core: Core, wordId: string, type: CardType, allowIntro: boolean, avoid: CardKind | null): Card | null {
  const w = core.pack.word(wordId);
  if (!w) return null;
  const choices = ladderKinds(core, w, type, allowIntro);
  const first = pickKind(choices, avoid, core.random);
  if (!first) return null;
  const tried = new Set<CardKind>();
  // fallbacks: the kind shown last goes last (variety)
  const order = [first, ...(FALLBACK[first] ?? []).slice().sort((a, b) => Number(a === avoid) - Number(b === avoid))];
  for (const kind of order) {
    if (tried.has(kind)) continue;
    tried.add(kind);
    if (kind === 'build' && !(stabilityOf(core.srs.card(wordId, 'recall')) >= BUILD_RECALL_S && canBuild(w))) continue;
    const card = buildKind(core, w, type, kind);
    if (card) return card;
  }
  return null;
}

function buildKind(core: Core, w: Word, type: CardType, kind: CardKind): Card | null {
  const rec = core.srs.card(w.id, type);
  switch (kind) {
    case 'intro':
      return buildIntro(core, w);
    case 'verify':
      return rec ? { kind: 'verify', cardId: rec.id, word: w } : null;
    case 'flip':
      return type === 'recog' ? buildFlip(core, w, rec, core.now()) : null;
    case 'meaning':
      return buildMeaning(core, w);
    case 'listen':
      return buildListen(core, w, rec);
    case 'listenpick':
      return buildListenPick(core, w);
    case 'tone':
      return buildTone(w);
    case 'reverse':
      return buildReverse(core, w);
    case 'build':
      return buildBuild(core, w);
    case 'cloze':
      return buildCloze(core, w, rec);
    case 'read':
      return type === 'recog' ? buildRead(core, w) : null;
    default:
      return null;
  }
}

/* ───────────── builders ───────────── */

/** Candidates per level bucket when a pool is sampled (keeps card building fast on the 7.5k-word list). */
const POOL_PER_BUCKET = 120;

/** A random contiguous window of at most `n` items (the whole list when it is short). */
function window<T>(list: readonly T[], n: number, rnd: () => number): readonly T[] {
  if (list.length <= n) return list;
  const start = Math.floor(rnd() * list.length);
  const end = start + n;
  return end <= list.length ? list.slice(start, end) : [...list.slice(start), ...list.slice(0, end - list.length)];
}

/** Distractor pool for English options (③, listen, cloze): samples of the word's level ±1 plus a sample of
 *  words already met, so building a card doesn't scan the whole list. */
export function distractorPool(core: Pick<Core, 'srs' | 'pack' | 'random'>, w: Word): Word[] {
  const idx = packIndex(core.pack);
  const pool = new Set<Word>();
  const fam = posFamily(w.pos);
  for (let lv = Math.max(0, w.level - 1); lv <= Math.min(6, w.level + 1); lv++) {
    for (const x of window(idx.byLevelPos.get(`${lv}|${w.pos}`) ?? [], POOL_PER_BUCKET, core.random)) pool.add(x);
    if (fam !== w.pos) for (const x of window(idx.byLevelPos.get(`${lv}|~${fam}`) ?? [], POOL_PER_BUCKET / 2, core.random)) pool.add(x);
    for (const x of window(core.pack.words(lv as Word['level']), POOL_PER_BUCKET / 2, core.random)) pool.add(x);
  }
  const met = [...window([...core.srs.byWord.keys()], POOL_PER_BUCKET, core.random)];
  for (const wid of met) {
    const x = core.pack.word(wid);
    if (x) pool.add(x);
  }
  // list order, so scoring sees candidates in the same order as a whole-list scan
  const li = core.pack.listIndex;
  return [...pool].sort((a, b) => (li.get(a.id) ?? 0) - (li.get(b.id) ?? 0));
}

/** ③ hanzi → pick the English meaning: the word's meaning + 3 distractors (level ±1, same POS when possible). */
export function buildMeaning(core: Core, w: Word): Card | null {
  const text = meaningText(w);
  if (!text) return null;
  let d = pickDistractors(core, w, 3, undefined, { pool: distractorPool(core, w) }).map(meaningText);
  if (d.length < 3) d = pickDistractors(core, w, 3).map(meaningText);
  if (d.length < 3) return null;
  const options = shuffle([text, ...d], core.random);
  return { kind: 'meaning', cardId: `${w.id}:recog`, word: w, options, answer: options.indexOf(text) };
}

function isMet(srs: SrsState, id: string): boolean {
  const c = srs.card(id, 'recog');
  return !!c && c.fsrs.state !== State.New;
}

function levelLenCands(idx: PackIndex, w: Word, len: number, into: Map<string, Word>, rnd: () => number): void {
  for (let lv = w.level - 1; lv <= w.level + 1; lv++)
    for (const x of window(idx.byLevelLen.get(`${lv}|${len}`) ?? [], POOL_PER_BUCKET, rnd)) into.set(x.id, x);
}

/** Top `n` candidates by score that pass `ok` (checked lazily, best first). */
function topPicks(cands: Iterable<Word>, score: (w: Word) => number, ok: (w: Word, picked: Word[]) => boolean, n: number): Word[] {
  const scored: { w: Word; s: number }[] = [];
  for (const w of cands) scored.push({ w, s: score(w) });
  scored.sort((a, b) => b.s - a.s);
  const picked: Word[] = [];
  for (const { w } of scored) {
    if (picked.length >= n) break;
    if (ok(w, picked)) picked.push(w);
  }
  return picked;
}

/**
 * ④ English → pick the hanzi: 3 look-alike words (share a character, or same length/level/POS), never two
 * options with the same hanzi, never a word that could also be the answer (shared meaning).
 */
export function buildReverse(core: Core, w: Word): Card | null {
  if (!meaningText(w)) return null;
  const idx = packIndex(core.pack);
  const tChars = new Set([...w.hanzi].filter(isHan));
  const len = [...w.hanzi].length;
  const tSp = new Set(spellings(w));
  const tMean = meaningSet(w);
  const tText = meaningText(w).toLowerCase();
  const tFam = posFamily(w.pos);
  const cands = new Map<string, Word>();
  for (const c of tChars) for (const x of window(idx.byChar.get(c) ?? [], 2 * POOL_PER_BUCKET, core.random)) cands.set(x.id, x);
  levelLenCands(idx, w, len, cands, core.random);
  const score = (x: Word): number => {
    let s = 0;
    for (const c of new Set(x.hanzi)) if (tChars.has(c)) s += 3;
    if ([...x.hanzi].length === len) s += 1;
    if (x.pos === w.pos) s += 1.5;
    else if (posFamily(x.pos) === tFam) s += 1;
    if (isMet(core.srs, x.id)) s += 0.5;
    s -= Math.abs(x.level - w.level) * 0.5;
    return s + core.random();
  };
  const ok = (x: Word, picked: Word[]): boolean =>
    x.id !== w.id &&
    !x.proper &&
    !spellings(x).some((sp) => tSp.has(sp)) &&
    !picked.some((p) => p.hanzi === x.hanzi) &&
    meaningText(x).toLowerCase() !== tText &&
    !overlaps(meaningSet(x), tMean);
  let picked = topPicks(cands.values(), score, ok, 3);
  if (picked.length < 3) {
    const wide = new Map<string, Word>();
    for (const x of core.pack.wordList) if (!picked.includes(x)) wide.set(x.id, x);
    picked = [...picked, ...topPicks(wide.values(), score, (x, p) => ok(x, [...picked, ...p]), 3 - picked.length)];
  }
  if (picked.length < 3) return null;
  return { kind: 'reverse', cardId: `${w.id}:recall`, word: w, options: shuffle([w, ...picked], core.random) };
}

function exactSound(w: Word): string {
  return (w.syl ?? []).join(' ');
}

/**
 * ⑤ hear the word → pick the hanzi: 3 words that sound alike when possible (same toneless pinyin, then a shared
 * syllable), else same length/level. Exact homophones (same syllables and tones) are never options: they can't
 * be told apart by ear.
 */
export function buildListenPick(core: Core, w: Word): Card | null {
  const idx = packIndex(core.pack);
  const tl = idx.toneless.get(w.id) ?? tonelessPinyin(w.pinyin ?? '');
  const syls = (w.syl ?? []).map(tonelessPinyin);
  const sylSet = new Set(syls.filter(Boolean));
  const len = [...w.hanzi].length;
  const sound = exactSound(w);
  const tSp = new Set(spellings(w));
  const cands = new Map<string, Word>();
  if (tl) for (const x of window(idx.byToneless.get(tl) ?? [], 2 * POOL_PER_BUCKET, core.random)) cands.set(x.id, x);
  for (const s of sylSet) for (const x of window(idx.bySyl.get(s) ?? [], 2 * POOL_PER_BUCKET, core.random)) cands.set(x.id, x);
  levelLenCands(idx, w, len, cands, core.random);
  const score = (x: Word): number => {
    let s = 0;
    if (tl && idx.toneless.get(x.id) === tl) s += 4;
    const xs = (x.syl ?? []).map(tonelessPinyin);
    xs.forEach((v, i) => {
      if (!v) return;
      if (syls[i] === v) s += 1.5;
      else if (sylSet.has(v)) s += 0.5;
    });
    if (xs.length === len) s += 1;
    if (posFamily(x.pos) === posFamily(w.pos)) s += 0.3;
    if (isMet(core.srs, x.id)) s += 0.5;
    s -= Math.abs(x.level - w.level) * 0.4;
    return s + core.random();
  };
  const ok = (x: Word, picked: Word[]): boolean =>
    x.id !== w.id &&
    !x.proper &&
    !spellings(x).some((sp) => tSp.has(sp)) &&
    exactSound(x) !== sound &&
    !picked.some((p) => p.hanzi === x.hanzi);
  let picked = topPicks(cands.values(), score, ok, 3);
  if (picked.length < 3) {
    const wide = core.pack.wordList.filter((x) => !picked.includes(x) && !cands.has(x.id));
    picked = [...picked, ...topPicks(wide, score, (x, p) => ok(x, [...picked, ...p]), 3 - picked.length)];
  }
  if (picked.length < 3) return null;
  return {
    kind: 'listenpick',
    cardId: `${w.id}:listen`,
    word: w,
    audioUrl: core.pack.audioUrl(w),
    options: shuffle([w, ...picked], core.random),
  };
}

/** ⑥ tone game: no extra data (the answer is `word.tones`). */
export function buildTone(w: Word): Card | null {
  if (!hasToneSyllable(w)) return null;
  return { kind: 'tone', cardId: `${w.id}:tone`, word: w };
}

/** Number of distractor tiles for a word of `len` characters: 2–4, about 6 tiles in all. */
export function buildDistractorCount(len: number): number {
  return Math.max(2, Math.min(4, 6 - len));
}

/**
 * ⑦ build the word: its characters + 2–4 distractor characters, preferring look-alikes (same radical, shared
 * component) and same-sound characters, near the word's level; never one of the word's own characters.
 */
export function buildBuild(core: Core, w: Word): Card | null {
  if (!canBuild(w)) return null;
  const idx = packIndex(core.pack);
  const chars = [...w.hanzi];
  const own = new Set(chars);
  const n = buildDistractorCount(chars.length);
  const bonus = new Map<string, number>();
  const add = (c: string, v: number) => {
    if (own.has(c) || !isHan(c)) return;
    bonus.set(c, (bonus.get(c) ?? 0) + v);
  };
  chars.forEach((c, i) => {
    const row = idx.chars.get(c);
    if (row?.radical) for (const x of idx.charsByRadical.get(row.radical) ?? []) add(x, 2);
    for (const p of row?.parts ?? []) for (const x of idx.charsByPart.get(p) ?? []) add(x, 2);
    const sound = tonelessPinyin(w.syl?.[i] ?? '');
    if (sound) for (const x of idx.charsBySound.get(sound) ?? []) add(x, 2);
  });
  for (let lv = Math.max(0, w.level - 1); lv <= Math.min(6, w.level + 1); lv++) for (const x of idx.charsByLevel[lv]) add(x, 0);
  const scored = [...bonus.entries()].map(([c, b]) => {
    const lv = idx.chars.get(c)?.level ?? 6;
    return { c, s: b - Math.abs(lv - w.level) * 0.3 + core.random() };
  });
  scored.sort((a, b) => b.s - a.s);
  const dis = scored.slice(0, n).map((x) => x.c);
  if (dis.length < 2) {
    // tiny packs: any other characters
    for (const c of idx.chars.keys()) {
      if (dis.length >= n) break;
      if (!own.has(c) && !dis.includes(c)) dis.push(c);
    }
  }
  if (dis.length < 2) return null;
  return { kind: 'build', cardId: `${w.id}:recall`, word: w, tiles: shuffle([...chars, ...dis], core.random) };
}

/* ───────────── decks ───────────── */

export interface DeckPlan {
  /** Planned (word, type) items, in order. `practice`: ⑫ extra reading (no schedule change). */
  queue: { wordId: string; type: CardType; practice?: boolean }[];
  /** New words for intros (lazy: called with how many and which words were already introduced). */
  fresh: (n: number, skip: Set<string>) => Word[];
  /** At most this many intros in the session (on top of the newPerDay budget). */
  freshMax: number;
  /** One intro after this many other cards; 0 = only when nothing else is left. */
  introEvery: number;
  /** Every card is shown as this kind (⑫ Read sentences deck). */
  only?: 'read';
}

/** First cards of newly unlocked types still allowed today. */
export function unlocksLeft(core: Pick<Core, 'srs'>, now: number): number {
  const start = dayStartOf(now);
  let n = 0;
  for (const c of core.srs.cards.values()) if (c.type !== 'recog' && !c.seeded && c.firstTs >= start && c.firstTs <= now) n++;
  return Math.max(0, UNLOCK_PER_DAY - n);
}

/** Words whose newly unlocked card types have no card yet (in list order), as (word, type) items. */
export function newlyUnlocked(
  core: Pick<Core, 'srs' | 'pack'>,
  now: number,
  limit: number,
  filter?: (w: Word) => boolean,
  /** Words that already have a card in the session (their siblings would be buried). */
  exclude?: Set<string>,
): { wordId: string; type: CardType }[] {
  const out: { wordId: string; type: CardType; i: number }[] = [];
  if (limit <= 0) return [];
  for (const [wordId, m] of core.srs.byWord) {
    const recog = m.get('recog');
    if (exclude?.has(wordId)) continue;
    if (!recog || !isActive(recog) || (recog.seeded && !recog.verified)) continue;
    const w = core.pack.word(wordId);
    if (!w || (filter && !filter(w))) continue;
    for (const type of CARDS_TYPES) {
      if (type === 'recog' || m.has(type)) continue;
      if (!isUnlocked(core, w, type) || isBuried(core.srs, wordId, type, now)) continue;
      out.push({ wordId, type, i: core.pack.listIndex.get(wordId) ?? 0 });
    }
  }
  out.sort((a, b) => a.i - b.i || CARDS_TYPES.indexOf(a.type) - CARDS_TYPES.indexOf(b.type));
  // one new type per word per session (siblings would be buried after the first anyway)
  const seen = new Set<string>();
  const res: { wordId: string; type: CardType }[] = [];
  for (const x of out) {
    if (seen.has(x.wordId)) continue;
    seen.add(x.wordId);
    res.push({ wordId: x.wordId, type: x.type });
    if (res.length >= limit) break;
  }
  return res;
}

/** Plan's Review count for the Cards session: due cards of all Cards types + today's newly unlocked cards. */
export function cardsDueCount(core: Pick<Core, 'srs' | 'pack'>, now: number): number {
  const words = new Set(dueTodayCards(core, now).map((c) => c.wordId));
  return dueTodayCount(core, now, CARDS_TYPES) + newlyUnlocked(core, now, unlocksLeft(core, now), undefined, words).length;
}

/** Cards of the Cards types due at any time today (unlocked, not buried, not suspended). */
function dueTodayCards(core: Pick<Core, 'srs' | 'pack'>, now: number): CardRec[] {
  const end = dayStartAfter(now, 1);
  const out: CardRec[] = [];
  for (const c of core.srs.cards.values()) {
    if (!CARDS_TYPES.includes(c.type) || !isActive(c) || c.fsrs.due.getTime() >= end) continue;
    const w = core.pack.word(c.wordId);
    if (!w || !isUnlocked(core, w, c.type) || isBuried(core.srs, c.wordId, c.type, now)) continue;
    out.push(c);
  }
  return out;
}

function wordNotStarted(srs: SrsState, id: string): boolean {
  const c = srs.card(id, 'recog');
  return !c || (c.fsrs.state === State.New && !c.suspended);
}

/** New words matching `pred`: Don't-know marks first (latest first), then frontier order. */
function freshWhere(core: Core, pred: (w: Word) => boolean, marksOnly = false) {
  return (n: number, skip: Set<string>): Word[] => {
    const out: Word[] = [];
    if (n <= 0) return out;
    const seen = new Set<string>();
    const take = (id: string): boolean => {
      if (seen.has(id) || skip.has(id)) return false;
      seen.add(id);
      if (!wordNotStarted(core.srs, id)) return false;
      const w = core.pack.word(id);
      if (!w || !pred(w) || !meaningText(w)) return false;
      out.push(w);
      return out.length >= n;
    };
    for (const id of markedUnknown(core.srs)) if (take(id)) return out;
    if (!marksOnly) for (const id of core.pack.frontierOrder) if (take(id)) return out;
    return out;
  };
}

/** Builds the plan of a Cards session for a deck (CONTRACTS §10). */
export function deckPlan(core: Core, deck: Deck, size: number): DeckPlan {
  const now = core.now();
  const items = (cards: CardRec[]) => cards.map((c) => ({ wordId: c.wordId, type: c.type }));
  const reviewsDone = core.srs.days.get(studyDay(now))?.reviews ?? 0;
  // REVIEW_CAP per day; after the cap, another round on request (like the review mode)
  const cap = Math.min(size, Math.max(REVIEW_CAP - reviewsDone, 0) || size);
  switch (deck.kind) {
    case 'today': {
      const due = items(orderForReview(dueCards(core, now, CARDS_TYPES), now));
      const unl = newlyUnlocked(core, now, Math.min(unlocksLeft(core, now), cap), undefined, new Set(due.map((d) => d.wordId)));
      return {
        queue: interleave([...due, ...unl].slice(0, cap)),
        fresh: freshWhere(core, () => true),
        freshMax: Number.POSITIVE_INFINITY,
        introEvery: INTRO_EVERY,
      };
    }
    case 'red': {
      const queue: { wordId: string; type: CardType }[] = [];
      for (const id of markedUnknown(core.srs)) {
        const rec = core.srs.card(id, 'recog');
        if (!rec || !isActive(rec)) continue;
        if (isBuried(core.srs, id, 'recog', now) || !core.pack.word(id)) continue;
        queue.push({ wordId: id, type: 'recog' });
        if (queue.length >= size) break;
      }
      return { queue, fresh: freshWhere(core, () => true, true), freshMax: Math.max(0, size - queue.length), introEvery: INTRO_EVERY };
    }
    case 'level':
    case 'topic': {
      const pred =
        deck.kind === 'level' ? (w: Word) => w.level === deck.level : (w: Word) => w.topic === deck.topic;
      const due = items(
        orderForReview(
          dueCards(core, now, CARDS_TYPES).filter((c) => {
            const w = core.pack.word(c.wordId);
            return !!w && pred(w);
          }),
          now,
        ),
      ).slice(0, cap);
      return { queue: due, fresh: freshWhere(core, pred), freshMax: Math.max(0, size - due.length), introEvery: 0 };
    }
    case 'read':
      return { queue: readDeckPlan(core, size), fresh: () => [], freshMax: 0, introEvery: 0, only: 'read' };
  }
}

/* ───────────── match round, fun, topics ───────────── */

/** ⑧ Match pairs from words answered in the last ~30 minutes (newest first), topped up with recent learning words. */
export function matchRound(core: Pick<Core, 'srs' | 'pack' | 'now' | 'random'>, n = 5): MatchRound | null {
  const now = core.now();
  const want = Math.max(1, Math.floor(n));
  const ids: string[] = [];
  const seen = new Set<string>();
  const events = core.srs.allEvents();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.ts > now) continue;
    if (e.ts < now - MATCH_WINDOW_MS) break;
    if (e.kind !== 'review' && e.kind !== 'verify' && e.kind !== 'practice') continue;
    const p = splitCardId(e.cardId);
    if (p && !seen.has(p.wordId)) {
      seen.add(p.wordId);
      ids.push(p.wordId);
    }
  }
  const learning = [...core.srs.cards.values()]
    .filter((c) => c.type === 'recog' && !c.suspended && isLearning(c) && !seen.has(c.wordId))
    .sort((a, b) => b.lastReviewTs - a.lastReviewTs || (a.wordId < b.wordId ? -1 : 1));
  for (const c of learning) ids.push(c.wordId);

  const pairs: MatchRound['pairs'] = [];
  const hanzi = new Set<string>();
  const meanings = new Set<string>();
  for (const id of ids) {
    if (pairs.length >= want) break;
    const w = core.pack.word(id);
    const meaning = w?.meanings?.[0]?.trim();
    if (!w || !meaning) continue;
    const key = meaning.toLowerCase();
    if (hanzi.has(w.hanzi) || meanings.has(key)) continue;
    hanzi.add(w.hanzi);
    meanings.add(key);
    pairs.push({ wordId: w.id, hanzi: w.hanzi, meaning });
  }
  if (pairs.length < Math.min(want, 3) || pairs.length < 2) return null;
  return { pairs: shuffle(pairs, core.random) };
}

/** XP, streak and today's best combo, all from the replayed log. */
export function funStats(core: Pick<Core, 'srs' | 'now'>): FunStats {
  const now = core.now();
  const today = core.srs.days.get(studyDay(now));
  let streak = 0;
  const startAt = studied(today) ? 0 : 1;
  for (let i = startAt; i <= core.srs.days.size + 1; i++) {
    if (studied(core.srs.days.get(studyDay(dayStartAfter(now, -i))))) streak++;
    else break;
  }
  return {
    xpToday: today?.xp ?? 0,
    xpTotal: core.srs.xpTotal,
    streakDays: streak,
    bestComboToday: today?.bestCombo ?? 0,
    // §12 The daily goal counts answers (the plan's day stat); minutes as in plan.minutesDone.
    cardsToday: today?.answers ?? 0,
    minutesToday: Math.round((today?.ms ?? 0) / 60_000),
  };
}

/** Topics with their word counts, in list order of first appearance. */
export function topicsOf(pack: ContentPack): { topic: string; words: number }[] {
  const m = new Map<string, number>();
  for (const w of pack.wordList) if (w.topic && (w.meanings?.length ?? 0) > 0) m.set(w.topic, (m.get(w.topic) ?? 0) + 1);
  return [...m.entries()].map(([topic, words]) => ({ topic, words }));
}

/* ───────────── deck overview (§11) ───────────── */

/** English names of the TOCFL 任務領域 topics (Novice 1 – Level 2). */
export const TOPIC_EN: Record<string, string> = {
  個人資料: 'About me',
  教育: 'School',
  旅行: 'Travel',
  '房屋與家庭、環境': 'Home & family',
  購物: 'Shopping',
  其他: 'Everyday extras',
  飲食: 'Food & drink',
  '閒暇時間、娛樂': 'Free time',
  與他人的關係: 'People',
  健康及身體照護: 'Health & body',
  工作: 'Work',
  日常生活: 'Daily life',
};

const NEXT_N = 3;

/** Anki-style counts for every deck in one pass over the word list (Home, Cards tab). */
export function deckOverview(core: Pick<Core, 'srs' | 'pack' | 'now'>, today: { due: number; newLeft: number }): DeckOverview {
  const now = core.now();
  const { pack, srs } = core;
  const mk = (): DeckStats => ({ words: 0, fresh: 0, learning: 0, known: 0, due: 0, next: [] });
  const levels = Array.from({ length: 7 }, mk);
  const topicList = topicsOf(pack);
  const topics = new Map(topicList.map((t) => [t.topic, mk()]));
  const all = mk();
  const red = mk();
  const redIds = new Set(markedUnknown(srs));
  const decksOf = (w: Word): DeckStats[] => {
    const out = [levels[w.level]];
    if (w.topic) { const t = topics.get(w.topic); if (t) out.push(t); }
    if (redIds.has(w.id)) out.push(red);
    return out;
  };
  const push = (d: DeckStats, hanzi: string) => { if (d.next.length < NEXT_N && !d.next.includes(hanzi)) d.next.push(hanzi); };

  // word states (by the recog card, like progress())
  for (const w of pack.wordList) {
    if (!meaningText(w)) continue;
    const m = srs.byWord.get(w.id);
    const r = m?.get('recog');
    let st: 'fresh' | 'learning' | 'known' | null = null;
    if (r && r.fsrs.state === State.Review) st = 'known';
    else if (m && [...m.values()].some((c) => c.fsrs.state === State.Learning || c.fsrs.state === State.Relearning)) st = 'learning';
    else if (!r || (r.fsrs.state === State.New && !r.suspended)) st = 'fresh';
    for (const d of [all, ...decksOf(w)]) {
      d.words++;
      if (st) d[st]++;
    }
  }
  // due cards, most urgent first
  for (const c of orderForReview(dueCards(core, now, CARDS_TYPES), now)) {
    const w = pack.word(c.wordId);
    if (!w) continue;
    for (const d of [all, ...decksOf(w)]) { d.due++; push(d, w.hanzi); }
  }
  // then the next new words, in frontier order (red: its marked words)
  for (const id of pack.frontierOrder) {
    if (!wordNotStarted(srs, id)) continue;
    const w = pack.word(id);
    if (!w || !meaningText(w)) continue;
    for (const d of [all, ...decksOf(w)]) push(d, w.hanzi);
  }
  return {
    today: { ...all, due: today.due, fresh: today.newLeft },
    red,
    levels,
    topics: topicList.map((t) => ({ ...topics.get(t.topic)!, topic: t.topic, en: TOPIC_EN[t.topic] ?? t.topic })),
    read: readDeck(core).stats,
  };
}

/** Empty overview (before the content pack loads). */
export function emptyOverview(): DeckOverview {
  const mk = (): DeckStats => ({ words: 0, fresh: 0, learning: 0, known: 0, due: 0, next: [] });
  return { today: mk(), red: mk(), levels: Array.from({ length: 7 }, mk), topics: [], read: { ...mk(), sentences: 0 } };
}

export { recogStability };
