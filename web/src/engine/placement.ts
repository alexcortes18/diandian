// Level test ("placement", CONTRACTS §7 + §9, research `App Design/research/level-tests.md` §7): one adaptive test
// per CEFR skill (Listening, Reading, Writing, Speaking), each ~5 minutes, retestable alone or all together.
// The whole state is plain JSON (saved in IndexedDB meta after each answer), so a test pauses and resumes.
//
// Shared engine (research §7.0):
//  · Difficulty b on the TOCFL level scale (level index 0–6, i.e. research logits + 2.5): a sentence's level
//    (its hardest word) ± a length offset; a word's level ± how many of its characters are new at that level.
//  · Skill items: P(right) = c + (1 − c)·σ(θ − b), c = 1/4 for 4-option items, 0 for typed answers. Soft scores
//    (0–1: dictation, C-test, word order, repetition) enter as fractional Bernoulli answers, as in DET.
//  · θ by EAP on a grid, prior N(θ₀, 1.5²). θ₀ = this skill's last result, else a mix of this test's vocabulary
//    estimate and the can-do self-rating (weights 2 : 1), else 2.
//  · First 3 items at θ₀ − 1, θ₀, θ₀ + 1; then the item of the scheduled type whose b is nearest θ̂ (random among
//    the 5 nearest). Types rotate among those whose level range covers the target.
//  · Stop: ≥ 12 items and SE ≤ 0.5, or 5:00 of answering (the current item finishes), or 25 items.
//  · Band: level L is reached when θ̂ ≥ L + 0.7 (≈ 67% on that level's typed items); TOCFL → CEFR per the official
//    chart. Range = bands of θ̂ ± SE. Caps: writing and speaking B1 ("B1+"), reading/listening C1 ("C1+"),
//    listening above A2 "provisional" (no pack audio above TOCFL Level 2).
//  · Vocabulary (with Reading): the yes/no test with pseudowords from before (slope 1.7 word model, false-alarm
//    correction, meaning checks), shorter (25–40 items, ≤ 2.5 min). > 25% "yes" to pseudowords → invalid: no
//    seeding, retake. It still seeds known words with the existing rules (CONTRACTS §7).
import { State } from 'ts-fsrs';
import {
  CAN_DO,
  CEFR_OF_LEVEL,
  cefrAt,
  cefrIndex,
  cefrMidTheta,
  cefrOf,
  levelReached,
  LISTENING_RELIABLE,
  selfRatingTheta,
  SKILL_CAP,
  bandText,
} from './cefr';
import { tonelessPinyin, type ContentPack } from './content';
import { DAY_MS } from './day';
import { meaningText, pickDistractors } from './session';
import type { SrsState } from './srs';
import {
  LEVEL_NAMES,
  type AnswerEvent,
  type BandFlag,
  type CardId,
  type LevelIndex,
  type Placement,
  type PlacementAnswer,
  type PlacementBank,
  type PlacementId,
  type PlacementItem,
  type PlacementProgress,
  type PlacementResult,
  type PlacementSection,
  type Sentence,
  type Skill,
  type SkillBand,
  type Tone,
  type Word,
} from './types';

/* ───────────── constants ───────────── */

/** Word model (vocabulary yes/no and seeding): P(known) = σ(1.7·(θ − b)). */
export const SLOPE = 1.7;
/** Skill items (research §7.0): one logit per TOCFL level. */
export const SKILL_SLOPE = 1;
export const GRID_MIN = -2;
export const GRID_MAX = 8.5;
export const GRID_STEP = 0.05;
export const VOCAB_PRIOR = { mean: 1.5, sd: 2 };
export const VOCAB_MIN = 25;
export const VOCAB_MAX = 40;
export const VOCAB_SE_STOP = 0.3;
export const VOCAB_MAX_MS = 150_000;
/** One pseudoword in every block of this many yes/no items (25%). */
export const PSEUDO_BLOCK = 4;
export const CHECK_RATE = 0.2;
/** Pseudoword false-alarm prior: (yes + A) / (n + B) → prior mean 5%. */
const FA_PRIOR_A = 0.1;
const FA_PRIOR_B = 2;
/** More than this share of "yes" to pseudowords (raw) makes the vocabulary result invalid (research §7.5). */
export const FA_INVALID = 0.25;
export const FA_INVALID_MIN = 4;
export const GUESS = 0.25;
/** A skill is seeded only with at least this many answers in its section. */
export const MIN_SEED_ANSWERS = 5;

/** Stop rule per skill (research §7.0: [bw] minimum, [det]/[t-scr4] cap). */
export const SKILL_MIN_ITEMS = 12;
export const SKILL_SE_STOP = 0.5;
export const SKILL_MAX_ITEMS = 25;
export const SKILL_MAX_MS = 5 * 60_000;
export const SKILL_PRIOR_SD = 1.5;
export const DEFAULT_THETA = 2;
/** Speaking with the speech key: up to this many repeat items, then READ_ALOUD read-aloud items. */
export const REPEAT_MAX = 10;
export const REPEAT_MIN = 8;
export const READ_ALOUD = 2;
/** Dictation similarity at or above this counts as fully right (CONTRACTS §9). */
export const DICTATION_RIGHT = 0.9;
/** Items used in a test are not served again for this long (research §7.0). */
export const REUSE_DAYS = 30;

/** Seeding table (CONTRACTS §7, architecture §g). */
export const SEED_HIGH = { p: 0.9, stability: 30, difficulty: 4, spreadDays: 60 };
export const SEED_MID = { p: 0.6, stability: 7, difficulty: 5, spreadDays: 14 };
/** New words start at the lowest level with less than this share known. */
export const START_LEVEL_KNOWN = 0.8;

/** Time estimates per item kind (ms) for progress, durations and the simulations. */
export const ITEM_MS: Record<PlacementItem['kind'], number> = {
  yesno: 4_000,
  choice: 10_000,
  gap: 12_000,
  ctest: 35_000,
  listen: 12_000,
  transcript: 14_000,
  dictation: 28_000,
  pinyin: 15_000,
  order: 20_000,
  repeat: 15_000,
  speak: 20_000,
  selfrate: 15_000,
};

/** Kept for older callers: CEFR per TOCFL level (Novice levels are below A1). */
export const CEFR = CEFR_OF_LEVEL;

const HAN = /\p{Script=Han}/u;
const SENTENCE_OK = /^[\p{Script=Han}，。？！、：；「」『』（）《》〈〉…—～·．\s]+$/u;
const PUNCT = /^[^\p{Script=Han}]+$/u;
const TARGET_LEN = [6, 7, 8, 10, 12, 13, 14];

/** Item types of the skill tests, with the level range they serve, guessing rate and the real test they imitate. */
export type ItemType = 'meaning' | 'gap' | 'ctest' | 'listen' | 'transcript' | 'dictation' | 'pinyin' | 'order' | 'repeat';
export const TYPES: Record<Skill, { t: ItemType; lo: number; hi: number; c: number }[]> = {
  // TOCFL 單句理解 · 選詞填空 · C-test (research §7.2)
  reading: [
    { t: 'meaning', lo: 0, hi: 3.5, c: GUESS },
    { t: 'gap', lo: 2, hi: 6.5, c: GUESS },
    { t: 'ctest', lo: 4, hi: 7.5, c: 0 },
  ],
  // TOCFL listening · 聽音辨字 · DET dictation (research §7.1)
  listening: [
    { t: 'listen', lo: 0, hi: 3.5, c: GUESS },
    { t: 'transcript', lo: 1, hi: 4.5, c: GUESS },
    { t: 'dictation', lo: 3, hi: 7.5, c: 0 },
  ],
  // HSK 寫漢字 · 連詞成句 · dictation (research §7.4)
  writing: [
    { t: 'pinyin', lo: 0, hi: 4.5, c: 0 },
    { t: 'order', lo: 1.5, hi: 4.5, c: 0 },
    { t: 'dictation', lo: 3, hi: 7.5, c: 0 },
  ],
  // HSK 3.0 聽後重複 (research §7.3)
  speaking: [{ t: 'repeat', lo: -1, hi: 8, c: 0 }],
};

/* ───────────── math ───────────── */

export const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
export const pKnown = (theta: number, b: number) => sigmoid(SLOPE * (theta - b));
/** Skill-item success probability. */
export const pRight = (theta: number, b: number, c: number) => c + (1 - c) * sigmoid(SKILL_SLOPE * (theta - b));

const GRID: number[] = [];
for (let t = GRID_MIN; t <= GRID_MAX + 1e-9; t += GRID_STEP) GRID.push(Math.round(t * 1000) / 1000);

export interface Estimate {
  theta: number;
  se: number;
}

/** EAP over the grid: prior N(mean, sd²) × ∏ likelihoods. `logLik(θ)` returns the log-likelihood of all answers. */
export function eap(prior: { mean: number; sd: number }, logLik: (theta: number) => number): Estimate {
  const logs = GRID.map((t) => -((t - prior.mean) ** 2) / (2 * prior.sd ** 2) + logLik(t));
  const max = Math.max(...logs);
  let z = 0;
  let m1 = 0;
  let m2 = 0;
  for (let i = 0; i < GRID.length; i++) {
    const w = Math.exp(logs[i] - max);
    z += w;
    m1 += w * GRID[i];
    m2 += w * GRID[i] * GRID[i];
  }
  const theta = m1 / z;
  return { theta, se: Math.sqrt(Math.max(0, m2 / z - theta * theta)) };
}

/** Vocabulary answer kinds: yes · yes + passed meaning check · no (also skip, yes + failed check). */
export type VocabResponse = 'yes' | 'yesChecked' | 'no';

export interface VocabLogEntry {
  /** Word id. */
  w: string;
  b: number;
  r: VocabResponse;
}

/** Estimated false-alarm rate from the pseudoword answers (shrunk towards 5%). */
export function falseAlarmRate(pseudo: { yes: boolean }[]): number {
  const yes = pseudo.filter((p) => p.yes).length;
  return (yes + FA_PRIOR_A) / (pseudo.length + FA_PRIOR_B);
}

/** θ_vocab with the false-alarm correction. `fa` = F (0 → no correction). */
export function estimateVocab(log: readonly VocabLogEntry[], fa: number, prior = VOCAB_PRIOR): Estimate {
  return eap(prior, (t) => {
    let s = 0;
    for (const e of log) {
      const p = pKnown(t, e.b);
      if (e.r === 'yes') s += Math.log(p + (1 - p) * fa);
      else if (e.r === 'yesChecked') s += Math.log(p + (1 - p) * fa * GUESS);
      else s += Math.log(1 - p + 1e-12);
    }
    return s;
  });
}

export interface SkillLogEntry {
  t: ItemType;
  ref: string;
  b: number;
  c: number;
  /** Score 0–1 (soft for typed/partial items). */
  s: number;
}

/** θ for skill items: Σ s·log P + (1 − s)·log(1 − P), P = c + (1 − c)·σ(θ − b). */
export function estimateSkill(log: readonly Pick<SkillLogEntry, 'b' | 'c' | 's'>[], prior: { mean: number; sd: number }): Estimate {
  return eap(prior, (t) => {
    let sum = 0;
    for (const e of log) {
      const p = pRight(t, e.b, e.c);
      sum += e.s * Math.log(p + 1e-12) + (1 - e.s) * Math.log(1 - p + 1e-12);
    }
    return sum;
  });
}

/** Level reached at θ (CEFR cut rule, research §7.0). */
export function bandLevel(theta: number): LevelIndex {
  return levelReached(theta);
}

export function bandLabel(level: LevelIndex, measured = true): string {
  return `${cefrOf(level)} · ${LEVEL_NAMES[level]}${measured ? '' : ' · not tested'}`;
}

/** The skill band shown on the Level page: CEFR from θ, range from θ ± SE, caps and flags. */
export function skillBand(skill: Skill | 'vocab', est: Estimate, measured: string, extra: { selfRated?: boolean } = {}): SkillBand {
  const flags: BandFlag[] = [];
  let level = levelReached(est.theta);
  const cap = SKILL_CAP[skill];
  const capLevel = CEFR_OF_LEVEL.lastIndexOf(cap) as LevelIndex;
  let lo = cefrAt(est.theta - est.se);
  let hi = cefrAt(est.theta + est.se);
  if (extra.selfRated) flags.push('self-rated');
  else {
    if (level > capLevel || (cap === 'C1' && level === 6)) flags.push('capped');
    if (level > capLevel) level = capLevel;
    if (cefrIndex(hi) > cefrIndex(cap)) hi = cap;
    if (cefrIndex(lo) > cefrIndex(cap)) lo = cap;
    if (skill === 'listening' && cefrIndex(cefrOf(level)) > cefrIndex(LISTENING_RELIABLE)) flags.push('provisional');
  }
  const cefr = cefrOf(level);
  const band: SkillBand = { level, label: '', measured, cefr, theta: round2(est.theta) };
  if (!extra.selfRated) {
    band.se = round2(est.se);
    if (lo !== hi) band.range = [lo, hi];
  }
  if (flags.length) band.flags = flags;
  band.label = `${bandText(band)} · ${LEVEL_NAMES[level]}`;
  return band;
}

/* ───────────── text helpers (scoring) ───────────── */

/** Han characters of a typed or reference text (punctuation, spaces and Latin letters dropped). */
export function hanChars(text: string): string[] {
  return [...(text ?? '')].filter((c) => HAN.test(c));
}

/** Typed character `a` matches reference `r`: equal, or `a` is a Simplified form of `r` (bank.s2t, may list
 *  several Traditional characters, e.g. 发 → 發髮). */
export function sameChar(a: string, r: string, s2t?: Record<string, string>): boolean {
  if (a === r) return true;
  const t = s2t?.[a];
  return !!t && [...t].includes(r);
}

/** Levenshtein distance over characters with the Simplified-aware match. */
export function charDistance(typed: string[], ref: string[], s2t?: Record<string, string>): number {
  const n = typed.length;
  const m = ref.length;
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const cur = [i];
    for (let j = 1; j <= m; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (sameChar(typed[i - 1], ref[j - 1], s2t) ? 0 : 1));
    prev = cur;
  }
  return prev[m];
}

/** Dictation score: 1 − distance / reference length (Han characters only), ≥ 0.9 → 1. */
export function dictationScore(typed: string, ref: string, s2t?: Record<string, string>): number {
  const r = hanChars(ref);
  if (!r.length) return 0;
  const sim = Math.max(0, 1 - charDistance(hanChars(typed), r, s2t) / r.length);
  return sim >= DICTATION_RIGHT ? 1 : round2(sim);
}

/** Exact typed match against any accepted spelling (Simplified-aware). */
export function typedMatches(typed: string, accepted: readonly string[], s2t?: Record<string, string>): boolean {
  const t = hanChars(typed);
  return accepted.some((a) => {
    const r = hanChars(a);
    return r.length === t.length && r.length > 0 && r.every((c, i) => sameChar(t[i], c, s2t));
  });
}

/** Word order score: 1 when the tiles spell the reference (or another pack sentence with the same tiles);
 *  else half credit scaled by the longest run of tiles in the right relative order (CONTRACTS §9). */
export function orderScore(tiles: readonly string[], order: readonly number[], valid: readonly string[], ref: readonly string[]): number {
  const chosen = order.filter((i) => i >= 0 && i < tiles.length).map((i) => tiles[i]);
  if (chosen.length === tiles.length && valid.includes(chosen.join(''))) return 1;
  const n = ref.length;
  if (n < 2) return 0;
  let best = 1;
  for (let i = 0; i < chosen.length; i++)
    for (let j = 0; j < n; j++) {
      let k = 0;
      while (i + k < chosen.length && j + k < n && chosen[i + k] === ref[j + k]) k++;
      best = Math.max(best, k);
    }
  return round2((0.5 * (best - 1)) / (n - 1));
}

/* ───────────── item banks (derived from the pack once) ───────────── */

export interface VocabItemInfo {
  word: Word;
  b: number;
}
export interface SentItemInfo {
  s: Sentence;
  b: number;
  han: number;
}
interface PoolItem {
  ref: string;
  b: number;
}

interface Banks {
  vocab: VocabItemInfo[];
  /** Sentences usable in reading/listening, by level. */
  sentences: SentItemInfo[][];
  byWord: Map<string, VocabItemInfo>;
  bySentence: Map<string, SentItemInfo>;
  /** Lazily built pools per item type. */
  pools: Partial<Record<ItemType, PoolItem[]>>;
  /** Every sentence's text, for the gap-fill distractor check. */
  corpus?: string;
  /** toneless pinyin | length → words (near-homophones). */
  homophones?: Map<string, Word[]>;
  /** Word-order tiles per sentence and sorted-tile key → valid texts. */
  tiles?: Map<string, string[]>;
  tileTexts?: Map<string, string[]>;
  /** Writing 寫漢字: word id → sentence id with the word as a token. */
  pinyinSentence?: Map<string, string>;
}

const bankCache = new WeakMap<ContentPack, Banks>();

/**
 * Word difficulty b = level ± 0.4 by how many of its characters are new at that level (characters first
 * seen in lower-level words make a word easier). Novice 1 words all get b = 0.
 */
export function wordDifficulty(word: Word, charLevel: Map<string, number>): number {
  if (word.level === 0) return 0;
  const cps = [...word.hanzi].filter((c) => HAN.test(c));
  if (!cps.length) return word.level;
  const fresh = cps.filter((c) => (charLevel.get(c) ?? word.level) >= word.level).length / cps.length;
  return word.level - 0.4 + 0.8 * fresh;
}

/** Sentence difficulty b = level ± 0.3 by length against the usual length at that level. */
export function sentenceDifficulty(s: Sentence): number {
  const han = [...s.hanzi].filter((c) => HAN.test(c)).length;
  const off = Math.max(-0.3, Math.min(0.3, (han - TARGET_LEN[s.level]) * 0.05));
  return s.level + off;
}

export function banksFor(pack: ContentPack): Banks {
  const hit = bankCache.get(pack);
  if (hit) return hit;
  const charLevel = new Map<string, number>();
  for (const w of pack.wordList)
    for (const c of w.hanzi) if (HAN.test(c)) charLevel.set(c, Math.min(charLevel.get(c) ?? 9, w.level));
  const vocab: VocabItemInfo[] = [];
  const byWord = new Map<string, VocabItemInfo>();
  const seenHanzi = new Set<string>();
  for (const id of pack.frontierOrder) {
    const w = pack.word(id)!;
    if (w.proper || !w.meanings.length || ![...w.hanzi].every((c) => HAN.test(c))) continue;
    if (seenHanzi.has(w.hanzi)) continue; // homographs: one yes/no item per spelling
    seenHanzi.add(w.hanzi);
    const info = { word: w, b: wordDifficulty(w, charLevel) };
    vocab.push(info);
    byWord.set(w.id, info);
  }
  const sentences: SentItemInfo[][] = [[], [], [], [], [], [], []];
  const bySentence = new Map<string, SentItemInfo>();
  for (const s of pack.allSentences()) {
    if (!s.en || !SENTENCE_OK.test(s.hanzi)) continue;
    const han = [...s.hanzi].filter((c) => HAN.test(c)).length;
    if (han < 4 || han > 22 || s.level < 0 || s.level > 6) continue;
    const info = { s, b: sentenceDifficulty(s), han };
    sentences[s.level].push(info);
    bySentence.set(s.id, info);
  }
  const banks: Banks = { vocab, sentences, byWord, bySentence, pools: {} };
  bankCache.set(pack, banks);
  return banks;
}

function corpusOf(pack: ContentPack, banks: Banks): string {
  if (banks.corpus === undefined) banks.corpus = Array.from(pack.allSentences(), (s) => s.hanzi).join('\n');
  return banks.corpus;
}

function homophonesOf(pack: ContentPack, banks: Banks): Map<string, Word[]> {
  if (!banks.homophones) {
    const m = new Map<string, Word[]>();
    for (const w of pack.wordList) {
      if (w.proper || ![...w.hanzi].every((c) => HAN.test(c))) continue;
      const k = `${tonelessPinyin(w.pinyin)}|${[...w.hanzi].length}`;
      const arr = m.get(k);
      if (arr) {
        if (!arr.some((x) => x.hanzi === w.hanzi)) arr.push(w);
      } else m.set(k, [w]);
    }
    banks.homophones = m;
  }
  return banks.homophones;
}

/** Word-order tiles: one tile per word token, punctuation stuck to the tile before it, final punctuation dropped. */
export function tilesOf(s: Sentence): string[] {
  const out: string[] = [];
  let lead = '';
  for (const t of s.tokens) {
    if (PUNCT.test(t.t)) {
      if (out.length) out[out.length - 1] += t.t;
      else lead += t.t;
    } else {
      out.push(lead + t.t);
      lead = '';
    }
  }
  if (out.length) out[out.length - 1] = out[out.length - 1].replace(/[^\p{Script=Han}]+$/u, '');
  return out.filter(Boolean);
}

/** The pool of one item type: refs with difficulty b. */
function poolOf(pack: ContentPack, banks: Banks, t: ItemType): PoolItem[] {
  const hit = banks.pools[t];
  if (hit) return hit;
  const all = banks.sentences.flat();
  let pool: PoolItem[] = [];
  switch (t) {
    case 'meaning':
    case 'listen':
      pool = all.map((x) => ({ ref: x.s.id, b: x.b }));
      break;
    case 'gap':
      for (const x of all) {
        if (x.s.level < 1) continue;
        const tw = gapTarget(x.s, banks);
        if (tw) pool.push({ ref: x.s.id, b: Math.max(x.b, banks.byWord.get(tw.id)!.b) });
      }
      break;
    case 'ctest':
      for (const x of all) if (x.s.level >= 3 && ctestTokens(x.s).length >= 2) pool.push({ ref: x.s.id, b: x.b });
      break;
    case 'transcript': {
      const hom = homophonesOf(pack, banks);
      for (const x of all) {
        if (x.s.level > 5) continue;
        let variants = 0;
        for (const tok of x.s.tokens) {
          const w = tok.w ? pack.word(tok.w) : undefined;
          if (!w || w.proper) continue;
          const list = hom.get(`${tonelessPinyin(w.pinyin)}|${[...tok.t].length}`);
          if (list) variants += list.filter((h) => h.hanzi !== tok.t).length;
        }
        if (variants >= 3) pool.push({ ref: x.s.id, b: x.b });
      }
      break;
    }
    case 'dictation':
      for (const x of all) if (x.s.level >= 2 && x.han <= 16) pool.push({ ref: x.s.id, b: x.b });
      break;
    case 'repeat':
      for (const x of all) if (x.han >= 5 && x.han <= 20) pool.push({ ref: x.s.id, b: x.b });
      break;
    case 'order': {
      const tiles = new Map<string, string[]>();
      const texts = new Map<string, string[]>();
      for (const x of all) {
        if (x.s.level < 1) continue;
        const ts = tilesOf(x.s);
        if (ts.length < 4 || ts.length > 7 || new Set(ts).size < 3) continue;
        tiles.set(x.s.id, ts);
        const key = [...ts].sort().join('|');
        const arr = texts.get(key) ?? [];
        arr.push(ts.join(''));
        texts.set(key, arr);
        pool.push({ ref: x.s.id, b: x.b });
      }
      banks.tiles = tiles;
      banks.tileTexts = texts;
      break;
    }
    case 'pinyin': {
      const map = new Map<string, string>();
      for (const v of banks.vocab) {
        const n = [...v.word.hanzi].length;
        if (n > 4 || v.word.level > 5) continue;
        for (const sid of v.word.sentences) {
          const s = pack.sentence(sid);
          if (!s || !banks.bySentence.has(sid)) continue;
          if (!s.tokens.some((tok) => tok.w === v.word.id && tok.t === v.word.hanzi)) continue;
          map.set(v.word.id, sid);
          pool.push({ ref: v.word.id, b: v.b });
          break;
        }
      }
      banks.pinyinSentence = map;
      break;
    }
  }
  banks.pools[t] = pool;
  return pool;
}

/** The gap-fill target: the sentence's hardest list word that can be an item. */
function gapTarget(s: Sentence, banks: Banks): Word | null {
  let best: Word | null = null;
  for (const tok of s.tokens) {
    const info = tok.w ? banks.byWord.get(tok.w) : undefined;
    if (!info || info.word.hanzi !== tok.t) continue;
    if (!best || info.word.level > best.level) best = info.word;
  }
  return best && best.level >= Math.max(0, s.level - 1) ? best : null;
}

/** Token indices of multi-character Han tokens; every second one (from the second) becomes a C-test gap. */
function ctestTokens(s: Sentence): number[] {
  const multi: number[] = [];
  s.tokens.forEach((tok, i) => {
    const cps = [...tok.t];
    if (cps.length >= 2 && cps.every((c) => HAN.test(c))) multi.push(i);
  });
  return multi.filter((_, k) => k % 2 === 1);
}

/* ───────────── state (plain JSON, saved on pause and after each answer) ───────────── */

type Key =
  | { kind: 'index'; answer: number }
  | { kind: 'texts'; accepted: string[] }
  | { kind: 'dictation'; text: string }
  | { kind: 'gaps'; accepted: string[][] }
  | { kind: 'order'; valid: string[]; ref: string[] }
  | { kind: 'speech' }
  | { kind: 'read' };

type Pending =
  | { kind: 'yesno'; item: PlacementItem; at: number; w?: string; pseudo?: LevelIndex }
  | { kind: 'check'; item: PlacementItem; at: number; w: string; answer: number }
  | { kind: 'selfrate'; item: PlacementItem; at: number; skill: Skill; mode?: 'production' | 'interaction' }
  | { kind: 'skill'; item: PlacementItem; at: number; skill: Skill; t: ItemType | 'read'; ref: string; refs: string[]; b: number; c: number; key: Key };

export interface SkillState {
  /** Prior mean θ₀ (set when the section starts). */
  prior: number | null;
  log: SkillLogEntry[];
  /** Answering time in this section (ms, each item capped at 60 s). */
  ms: number;
  /** Item types with no item left. */
  dead: ItemType[];
  /** Read-aloud scores (speaking). */
  pron: number[];
  /** Can-do self-rating in the section (speaking without the key): θ per mode. */
  sa: { production?: number; interaction?: number };
  /** Speaking: measured with /api/speech or self-rated. */
  mode?: 'speech' | 'self';
}

export interface PlacementState {
  v: 2;
  id: string;
  started: number;
  skills: Skill[];
  sections: PlacementSection[];
  /** Index into `sections` of the current section (= sections.length when all are done). */
  sec: number;
  seq: number;
  /** Highest fraction shown so far (progress never goes backwards). */
  frac: number;
  /** Answer times per item kind (ms, capped at 60 s) for the minutes-left estimate. */
  times: Partial<Record<PlacementItem['kind'], { n: number; ms: number }>>;
  /** θ of each skill's previous result (any device), when there is one. */
  prev: Partial<Record<Skill | 'vocab', number>>;
  /** Can-do self-ratings from the 'self' section: θ per skill. */
  self: Partial<Record<Skill, number>>;
  /** Skills still to be self-rated in the 'self' section. */
  selfQueue: Skill[];
  vocab: {
    log: VocabLogEntry[];
    pseudo: { lv: LevelIndex; yes: boolean }[];
    asked: string[];
    usedPseudo: string[];
    /** Yes/no items answered (words + pseudowords). */
    n: number;
    /** Position of the pseudoword inside the current block of PSEUDO_BLOCK items. */
    pseudoAt: number;
    /** A word answered "yes" waiting for its meaning check. */
    check: string | null;
    ms: number;
  };
  sk: Partial<Record<Skill, SkillState>>;
  /** Sentence/word refs used in this test (never served twice). */
  used: string[];
  pending: Pending | null;
  result: PlacementResult | null;
}

export function isPlacementState(x: unknown): x is PlacementState {
  const s = x as PlacementState;
  return (
    !!s &&
    s.v === 2 &&
    typeof s.id === 'string' &&
    Array.isArray(s.sections) &&
    Array.isArray(s.skills) &&
    typeof s.sec === 'number' &&
    !!s.vocab &&
    !!s.sk
  );
}

/* ───────────── deps (what the engine provides) ───────────── */

export interface PlacementDeps {
  readonly srs: SrsState;
  readonly pack: ContentPack;
  now(): number;
  random(): number;
  /** Cached /api/status says speech is configured. */
  speechConfigured(): boolean;
  /** Stores the state (null = forget it). */
  save(state: PlacementState | null): Promise<void>;
  /** Appends events (the engine assigns id and deviceId), persists them, replays, notifies. */
  appendMany(events: Omit<AnswerEvent, 'id' | 'deviceId'>[]): Promise<void>;
  /** Called once the test has finished (the engine forgets the in-progress test). */
  onFinished(result: PlacementResult): void;
  /** Latest band per skill (for θ₀). */
  previous?(): Partial<Record<Skill | 'vocab', SkillBand>>;
  /** Refs used by tests in the last REUSE_DAYS days (this device). */
  recent?(): Set<string>;
  /** Remembers the refs this test used. */
  remember?(refs: string[]): Promise<void>;
}

export const ALL_SKILLS: Skill[] = ['reading', 'listening', 'writing', 'speaking'];

export function newPlacementState(
  deps: Pick<PlacementDeps, 'now' | 'random' | 'speechConfigured' | 'previous'>,
  skills: Skill[] = ALL_SKILLS,
): PlacementState {
  const now = deps.now();
  const rnd = Math.floor(deps.random() * 36 ** 4)
    .toString(36)
    .padStart(4, '0');
  const want = new Set(skills.length ? skills : ALL_SKILLS);
  const list = ALL_SKILLS.filter((s) => want.has(s));
  const prevBands = deps.previous?.() ?? {};
  const prev: PlacementState['prev'] = {};
  for (const k of [...list, 'vocab'] as (Skill | 'vocab')[]) {
    const b = prevBands[k];
    if (!b || b.flags?.includes('invalid')) continue;
    // A self-rated speaking band is not a measurement: rate again.
    if (k === 'speaking' && b.flags?.includes('self-rated')) continue;
    prev[k] = typeof b.theta === 'number' ? b.theta : cefrMidTheta(b.cefr ?? cefrOf(b.level));
  }
  const speech = deps.speechConfigured();
  // Self-rate each skill that has no earlier result (it picks θ₀); speaking without the key is self-rated in its own section.
  const selfQueue = list.filter((s) => prev[s] === undefined && (s !== 'speaking' || speech));
  const sections: PlacementSection[] = [];
  if (selfQueue.length) sections.push('self');
  for (const s of list) {
    if (s === 'reading') sections.push('vocab', 'reading');
    else sections.push(s);
  }
  return {
    v: 2,
    id: `p${now.toString(36)}${rnd}`.slice(0, 32),
    started: now,
    skills: list,
    sections,
    sec: 0,
    seq: 0,
    frac: 0,
    times: {},
    prev,
    self: {},
    selfQueue,
    vocab: { log: [], pseudo: [], asked: [], usedPseudo: [], n: 0, pseudoAt: Math.floor(deps.random() * PSEUDO_BLOCK), check: null, ms: 0 },
    sk: {},
    used: [],
    pending: null,
    result: null,
  };
}

/* ───────────── the test ───────────── */

export class PlacementImpl implements Placement {
  private readonly st: PlacementState;
  private readonly deps: PlacementDeps;
  private finishing: Promise<PlacementResult> | null = null;
  private excludedCache: Set<string> | null = null;

  constructor(deps: PlacementDeps, state: PlacementState) {
    this.deps = deps;
    this.st = state;
  }

  get id(): string {
    return this.st.id;
  }

  get skills(): Skill[] {
    return this.st.skills;
  }

  /** The saved form (for tests and the engine). */
  get state(): PlacementState {
    return this.st;
  }

  private get banks(): Banks {
    return banksFor(this.deps.pack);
  }

  private get bank(): PlacementBank {
    return this.deps.pack.placementBank;
  }

  /** Sentences of words being learned (a memorised item measures memory) and items used in the last 30 days. */
  private get excluded(): Set<string> {
    if (!this.excludedCache) {
      const ex = new Set<string>(this.deps.recent?.() ?? []);
      for (const [wordId, m] of this.deps.srs.byWord) {
        let reviewed = false;
        for (const c of m.values()) if (c.reviewed) reviewed = true;
        if (!reviewed) continue;
        for (const sid of this.deps.pack.word(wordId)?.sentences ?? []) ex.add(sid);
      }
      this.excludedCache = ex;
    }
    return this.excludedCache;
  }

  /* ── estimates ── */

  falseAlarm(): number {
    return falseAlarmRate(this.st.vocab.pseudo);
  }

  /** Raw share of "yes" to pseudowords; > 25% (with ≥ 4 answered) makes the vocabulary result invalid. */
  vocabInvalid(): boolean {
    const p = this.st.vocab.pseudo;
    return p.length >= FA_INVALID_MIN && p.filter((x) => x.yes).length / p.length > FA_INVALID;
  }

  vocabEstimate(): Estimate {
    const st = this.st;
    const mean = st.prev.vocab ?? st.self.reading ?? VOCAB_PRIOR.mean;
    return estimateVocab(st.vocab.log, this.falseAlarm(), { mean, sd: VOCAB_PRIOR.sd });
  }

  private vocabMeasured(): boolean {
    return this.st.vocab.log.length + this.st.vocab.pseudo.length >= MIN_SEED_ANSWERS && !this.vocabInvalid();
  }

  /** θ₀ for a skill: last result, else vocabulary (this test) and self-rating mixed 2 : 1, else 2. */
  priorFor(skill: Skill): number {
    const st = this.st;
    const prev = st.prev[skill];
    if (prev !== undefined) return prev;
    const vocab = st.sections.includes('vocab') && this.vocabMeasured() ? this.vocabEstimate().theta : undefined;
    const self = st.self[skill];
    if (vocab !== undefined && self !== undefined) return (2 * vocab + self) / 3;
    return vocab ?? self ?? DEFAULT_THETA;
  }

  skillEstimate(skill: Skill): Estimate {
    const s = this.st.sk[skill];
    const mean = s?.prior ?? this.priorFor(skill);
    return estimateSkill(s?.log ?? [], { mean, sd: SKILL_PRIOR_SD });
  }

  /* ── progress ── */

  private itemMs(kind: PlacementItem['kind']): number {
    const t = this.st.times[kind];
    const est = ITEM_MS[kind];
    if (!t || t.n < 3) return est;
    return Math.max(est / 2, Math.min(est * 3, t.ms / t.n));
  }

  /** Expected ms of one skill section that has not started. */
  private sectionMs(sec: PlacementSection): number {
    switch (sec) {
      case 'self':
        return this.st.selfQueue.length * this.itemMs('selfrate');
      case 'vocab':
        return (VOCAB_MIN + 6) * (this.itemMs('yesno') + CHECK_RATE * 0.5 * this.itemMs('choice'));
      case 'speaking':
        return this.speakingMode() === 'self' ? 2 * this.itemMs('selfrate') : REPEAT_MIN * this.itemMs('repeat') + READ_ALOUD * this.itemMs('speak');
      default:
        return SKILL_MAX_MS;
    }
  }

  private speakingMode(): 'speech' | 'self' {
    return this.st.sk.speaking?.mode ?? (this.deps.speechConfigured() ? 'speech' : 'self');
  }

  /** ms left in the current section. */
  private currentLeft(sec: PlacementSection): { left: number; done: number } {
    const st = this.st;
    if (sec === 'self') return { left: st.selfQueue.length * this.itemMs('selfrate'), done: 0 };
    if (sec === 'vocab') {
      const n = st.vocab.n;
      let left = Math.max(0, VOCAB_MIN - n);
      if (n >= 3) {
        const se = this.vocabEstimate().se;
        const need = se > VOCAB_SE_STOP ? Math.ceil(n * ((se * se) / (VOCAB_SE_STOP * VOCAB_SE_STOP) - 1)) : 0;
        left = Math.max(left, Math.min(need, VOCAB_MAX - n));
      }
      const per = this.itemMs('yesno') + CHECK_RATE * 0.5 * this.itemMs('choice');
      return { left: Math.min(Math.max(1, left) * per, Math.max(per, VOCAB_MAX_MS - st.vocab.ms)), done: st.vocab.ms };
    }
    const skill = sec as Skill;
    const s = st.sk[skill];
    const done = s?.ms ?? 0;
    if (!s) return { left: this.sectionMs(sec), done };
    if (skill === 'speaking' && s.mode === 'self') return { left: (2 - Object.keys(s.sa).length) * this.itemMs('selfrate'), done };
    const n = s.log.length;
    const per = n ? done / n : SKILL_MAX_MS / 20;
    if (skill === 'speaking') {
      const reps = s.log.length;
      return { left: Math.max(0, REPEAT_MIN - reps) * per + Math.max(0, READ_ALOUD - s.pron.length) * this.itemMs('speak'), done };
    }
    const se = this.skillEstimate(skill).se;
    let itemsLeft = SKILL_MAX_ITEMS - n;
    if (se <= SKILL_SE_STOP) itemsLeft = Math.max(0, SKILL_MIN_ITEMS - n);
    return { left: Math.max(per, Math.min(SKILL_MAX_MS - done, itemsLeft * per)), done };
  }

  private elapsedMs(): number {
    let ms = 0;
    for (const t of Object.values(this.st.times)) ms += t?.ms ?? 0;
    return ms;
  }

  progress(): PlacementProgress {
    const st = this.st;
    const sections = st.sections.length;
    const done = st.sec >= sections || !!st.result;
    let remaining = 0;
    let secFrac = done ? 1 : 0;
    if (!done) {
      const cur = this.currentLeft(st.sections[st.sec]);
      remaining += cur.left;
      secFrac = cur.done / Math.max(1, cur.done + cur.left);
      for (let i = st.sec + 1; i < sections; i++) remaining += this.sectionMs(st.sections[i]);
    }
    const elapsed = this.elapsedMs();
    const raw = done ? 1 : elapsed / Math.max(1, elapsed + remaining);
    st.frac = Math.max(st.frac, Math.min(done ? 1 : 0.99, raw));
    const sec = Math.max(0, Math.min(st.sec, sections - 1));
    return {
      section: st.sections[sec] ?? 'self',
      sectionIndex: sec + 1,
      sections,
      fraction: Math.round(st.frac * 1000) / 1000,
      minutesLeft: done ? 0 : Math.max(1, Math.ceil(remaining / 60_000)),
      sectionFraction: Math.round(Math.min(1, secFrac) * 1000) / 1000,
    };
  }

  /* ── serving ── */

  async next(): Promise<PlacementItem | null> {
    const st = this.st;
    if (st.result) return null;
    if (st.pending) return st.pending.item;
    while (st.sec < st.sections.length) {
      const p = this.build(st.sections[st.sec]);
      if (p) {
        st.pending = p;
        return p.item;
      }
      st.sec++;
    }
    return null;
  }

  private nextId(): string {
    return `${this.st.id}-${++this.st.seq}`;
  }

  private build(sec: PlacementSection): Pending | null {
    switch (sec) {
      case 'self':
        return this.buildSelf();
      case 'vocab':
        return this.buildVocab();
      default:
        return this.buildSkill(sec);
    }
  }

  private buildSelf(): Pending | null {
    const skill = this.st.selfQueue[0];
    if (!skill) return null;
    return this.selfItem('self', skill);
  }

  private selfItem(section: 'self' | 'speaking', skill: Skill, mode?: 'production' | 'interaction'): Pending {
    const statements = CAN_DO[mode === 'interaction' ? 'interaction' : skill];
    return {
      kind: 'selfrate',
      skill,
      mode,
      at: this.deps.now(),
      item: { kind: 'selfrate', id: this.nextId(), section, skill, ...(mode ? { mode } : {}), statements },
    };
  }

  private buildVocab(): Pending | null {
    const v = this.st.vocab;
    const now = this.deps.now();
    if (v.check) {
      const w = this.deps.pack.word(v.check);
      v.check = null;
      const item = w ? this.meaningCheck(w) : null;
      if (item) return { ...item, at: now };
    }
    if (v.n >= VOCAB_MAX || v.ms >= VOCAB_MAX_MS) return null;
    const est = this.vocabEstimate();
    if (v.n >= VOCAB_MIN && est.se < VOCAB_SE_STOP) return null;
    const asked = new Set(v.asked);
    if (v.n % PSEUDO_BLOCK === v.pseudoAt) {
      const lv = bandAround(est.theta);
      const pseudo = this.pickPseudo(lv);
      if (pseudo) {
        v.usedPseudo.push(pseudo.text);
        return {
          kind: 'yesno',
          pseudo: pseudo.lv,
          at: now,
          item: { kind: 'yesno', id: this.nextId(), section: 'vocab', hanzi: pseudo.text },
        };
      }
    }
    const pick = nearest(this.banks.vocab, (x) => !asked.has(x.word.id), est.theta, 4, this.deps.random);
    if (!pick) return null;
    v.asked.push(pick.word.id);
    return {
      kind: 'yesno',
      w: pick.word.id,
      at: now,
      item: { kind: 'yesno', id: this.nextId(), section: 'vocab', hanzi: pick.word.hanzi },
    };
  }

  private pickPseudo(lv: LevelIndex): { text: string; lv: LevelIndex } | null {
    const used = new Set(this.st.vocab.usedPseudo);
    // nearest level that still has an unused pseudoword
    for (const d of [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6]) {
      const l = lv + d;
      if (l < 0 || l > 6) continue;
      const list = (this.bank.pseudo[l as LevelIndex] ?? []).filter((p) => !used.has(p));
      if (list.length) return { text: list[Math.floor(this.deps.random() * list.length)], lv: l as LevelIndex };
    }
    return null;
  }

  private meaningCheck(w: Word): Omit<Extract<Pending, { kind: 'check' }>, 'at'> | null {
    const right = meaningText(w);
    if (!right) return null;
    const core = { srs: this.deps.srs, pack: this.deps.pack, random: this.deps.random };
    const d = pickDistractors(core, w, 3).map(meaningText);
    const opts = distinctOptions(right, d);
    if (!opts) return null;
    const options = shuffle(opts, this.deps.random);
    return {
      kind: 'check',
      w: w.id,
      answer: options.indexOf(right),
      item: { kind: 'choice', id: this.nextId(), section: 'vocab', hanzi: w.hanzi, options },
    };
  }

  /** The skill section: start (θ₀), stop rule, type schedule, item. */
  private buildSkill(skill: Skill): Pending | null {
    const st = this.st;
    let s = st.sk[skill];
    if (!s) {
      s = { prior: null, log: [], ms: 0, dead: [], pron: [], sa: {} };
      if (skill === 'speaking') s.mode = this.deps.speechConfigured() ? 'speech' : 'self';
      s.prior = this.priorFor(skill);
      st.sk[skill] = s;
    }
    if (skill === 'speaking' && s.mode === 'self') {
      if (s.sa.production === undefined) return this.selfItem('speaking', 'speaking', 'production');
      if (s.sa.interaction === undefined) return this.selfItem('speaking', 'speaking', 'interaction');
      return null;
    }
    if (skill === 'speaking' && !this.deps.speechConfigured() && s.log.length === 0) {
      // Speech went away since the section started: self-rate instead.
      s.mode = 'self';
      return this.buildSkill(skill);
    }
    const n = s.log.length;
    const est = this.skillEstimate(skill);
    if (skill === 'speaking') {
      const repeatsDone = n >= REPEAT_MAX || (n >= REPEAT_MIN && est.se <= SKILL_SE_STOP) || s.ms >= SKILL_MAX_MS;
      if (!repeatsDone && !s.dead.includes('repeat')) {
        const p = this.buildTyped(skill, s, est);
        if (p) return p;
      }
      if (s.pron.length < READ_ALOUD && this.deps.speechConfigured()) return this.buildReadAloud(est.theta);
      return null;
    }
    if (n >= SKILL_MAX_ITEMS || s.ms >= SKILL_MAX_MS || (n >= SKILL_MIN_ITEMS && est.se <= SKILL_SE_STOP)) return null;
    return this.buildTyped(skill, s, est);
  }

  /** Picks the item type and item for the next skill item. */
  private buildTyped(skill: Skill, s: SkillState, est: Estimate): Pending | null {
    const n = s.log.length;
    const prior = s.prior ?? DEFAULT_THETA;
    const target = n < 3 ? prior + (n - 1) : est.theta;
    for (let guard = 0; guard < 4; guard++) {
      const types = TYPES[skill].filter((x) => !s.dead.includes(x.t));
      if (!types.length) return null;
      let eligible = types.filter((x) => target >= x.lo - 0.5 && target <= x.hi + 0.5);
      if (!eligible.length) {
        const dist = (x: (typeof types)[number]) => (target < x.lo ? x.lo - target : target - x.hi);
        const d = Math.min(...types.map(dist));
        eligible = types.filter((x) => dist(x) === d);
      }
      const count = (t: ItemType) => s.log.filter((e) => e.t === t).length;
      eligible.sort((a, b) => count(a.t) - count(b.t));
      const type = eligible[0];
      const p = this.buildItem(skill, type.t, type.c, target);
      if (p) return p;
      s.dead.push(type.t);
    }
    return null;
  }

  private buildItem(skill: Skill, t: ItemType, c: number, target: number): Pending | null {
    const pool = poolOf(this.deps.pack, this.banks, t);
    const used = new Set(this.st.used);
    const bad = new Set<string>();
    const ex = this.excluded;
    for (let tries = 0; tries < 8; tries++) {
      let pick = nearest(pool, (x) => !used.has(x.ref) && !bad.has(x.ref) && !ex.has(x.ref), target, 5, this.deps.random);
      // Everything near was excluded (learned or recently used): allow recently used items rather than stop.
      if (!pick && tries === 0) pick = nearest(pool, (x) => !used.has(x.ref) && !bad.has(x.ref), target, 5, this.deps.random);
      if (!pick) return null;
      const made = this.make(skill, t, pick);
      if (!made) {
        bad.add(pick.ref);
        continue;
      }
      return { kind: 'skill', skill, t, c, b: pick.b, ref: pick.ref, at: this.deps.now(), ...made };
    }
    return null;
  }

  private make(skill: Skill, t: ItemType, pick: PoolItem): { item: PlacementItem; key: Key; refs: string[]; b?: number } | null {
    const pack = this.deps.pack;
    const id = () => this.nextId();
    const sentence = t === 'pinyin' ? null : pack.sentence(pick.ref);
    if (t !== 'pinyin' && !sentence) return null;
    const s = sentence!;
    const plays: 1 | 2 = s && s.level <= 3 ? 2 : 1;
    switch (t) {
      case 'meaning': {
        const options = this.sentenceOptions(s);
        if (!options) return null;
        return { refs: [s.id], key: { kind: 'index', answer: options.indexOf(s.en) }, item: { kind: 'choice', id: id(), section: 'reading', hanzi: s.hanzi, options } };
      }
      case 'listen': {
        const options = this.sentenceOptions(s);
        if (!options) return null;
        return {
          refs: [s.id],
          key: { kind: 'index', answer: options.indexOf(s.en) },
          item: { kind: 'listen', id: id(), section: 'listening', audioUrl: pack.audioUrl(s), text: s.hanzi, options, plays },
        };
      }
      case 'gap':
        return this.makeGap(s, id);
      case 'ctest':
        return this.makeCtest(s, id);
      case 'transcript':
        return this.makeTranscript(s, plays, id);
      case 'dictation': {
        const len = hanChars(s.hanzi).length;
        return {
          refs: [s.id],
          key: { kind: 'dictation', text: s.hanzi },
          item: {
            kind: 'dictation',
            id: id(),
            section: skill === 'listening' ? 'listening' : 'writing',
            audioUrl: pack.audioUrl(s),
            text: s.hanzi,
            length: len,
            plays: skill === 'listening' ? plays : 2,
          },
        };
      }
      case 'order': {
        const tiles = this.banks.tiles?.get(s.id);
        if (!tiles) return null;
        let order = shuffle(
          tiles.map((_, i) => i),
          this.deps.random,
        );
        for (let k = 0; k < 5 && order.every((x, i) => tiles[x] === tiles[i]); k++) order = shuffle(order, this.deps.random);
        if (order.every((x, i) => tiles[x] === tiles[i])) return null;
        const valid = this.banks.tileTexts?.get([...tiles].sort().join('|')) ?? [tiles.join('')];
        return {
          refs: [s.id],
          key: { kind: 'order', valid, ref: tiles },
          item: { kind: 'order', id: id(), section: 'writing', tiles: order.map((i) => tiles[i]), en: s.en },
        };
      }
      case 'pinyin': {
        const w = pack.word(pick.ref);
        const sid = w ? this.banks.pinyinSentence?.get(w.id) : undefined;
        const ps = sid ? pack.sentence(sid) : undefined;
        if (!w || !ps) return null;
        const i = ps.tokens.findIndex((tok) => tok.w === w.id && tok.t === w.hanzi);
        if (i < 0) return null;
        const before = ps.tokens.slice(0, i).map((x) => x.t).join('');
        const after = ps.tokens.slice(i + 1).map((x) => x.t).join('');
        return {
          refs: [w.id, ps.id],
          key: { kind: 'texts', accepted: [w.hanzi, ...(w.forms ?? [])] },
          item: { kind: 'pinyin', id: id(), section: 'writing', before, after, pinyin: w.pinyin, syl: w.syl.filter(Boolean), tones: w.tones.filter((_, k) => !!w.syl[k]) as Tone[], en: meaningText(w), length: hanChars(w.hanzi).length },
        };
      }
      case 'repeat': {
        const { syl, tones } = sylOf(s);
        return {
          refs: [s.id],
          key: { kind: 'speech' },
          item: { kind: 'repeat', id: id(), section: 'speaking', audioUrl: pack.audioUrl(s), text: s.hanzi, syl, tones },
        };
      }
    }
  }

  /** 選詞填空: the hardest list word blanked; 3 distractors of the same level, part of speech and length that
   *  never form a string found in the corpus with the neighbouring characters (so only one option fits). */
  private makeGap(s: Sentence, id: () => string): { item: PlacementItem; key: Key; refs: string[] } | null {
    const target = gapTarget(s, this.banks);
    if (!target) return null;
    const i = s.tokens.findIndex((tok) => tok.w === target.id && tok.t === target.hanzi);
    if (i < 0) return null;
    const before = s.tokens.slice(0, i).map((x) => x.t).join('');
    const after = s.tokens.slice(i + 1).map((x) => x.t).join('');
    const prev = [...before].filter((c) => HAN.test(c)).slice(-1).join('');
    const next = [...after].filter((c) => HAN.test(c)).slice(0, 1).join('');
    const corpus = corpusOf(this.deps.pack, this.banks);
    const core = { srs: this.deps.srs, pack: this.deps.pack, random: this.deps.random };
    const len = [...target.hanzi].length;
    const spell = new Set([target.hanzi, ...(target.forms ?? [])]);
    const picks: string[] = [];
    if (hanChars(s.hanzi).length < 5) return null;
    for (const d of pickDistractors(core, target, 16)) {
      if (picks.length >= 3) break;
      if (spell.has(d.hanzi) || picks.includes(d.hanzi) || [...d.hanzi].length !== len) continue;
      if (![...d.hanzi].every((c) => HAN.test(c))) continue;
      // research §7.2: an option that forms a string found in the corpus with a neighbour might also fit
      if ((prev && corpus.includes(prev + d.hanzi)) || (next && corpus.includes(d.hanzi + next))) continue;
      if (before.includes(d.hanzi) || after.includes(d.hanzi)) continue;
      picks.push(d.hanzi);
    }
    if (picks.length < 3) return null;
    const options = shuffle([target.hanzi, ...picks], this.deps.random);
    return {
      refs: [s.id, target.id],
      key: { kind: 'index', answer: options.indexOf(target.hanzi) },
      item: { kind: 'gap', id: id(), section: 'reading', before, after, options },
    };
  }

  /** C-test: every second multi-character word keeps its first half; ≥ 3 gaps (a second same-level sentence is
   *  added when one has too few). */
  private makeCtest(s: Sentence, id: () => string): { item: PlacementItem; key: Key; refs: string[] } | null {
    const sents = [s];
    let gaps = ctestTokens(s).length;
    if (gaps < 3) {
      const used = new Set([...this.st.used, s.id]);
      const ex = this.excluded;
      const pool = poolOf(this.deps.pack, this.banks, 'ctest');
      const b = this.banks.bySentence.get(s.id)?.b ?? s.level;
      for (let k = 0; k < 2 && gaps < 3; k++) {
        const more = nearest(pool, (x) => !used.has(x.ref) && !ex.has(x.ref), b, 5, this.deps.random);
        const ms = more ? this.deps.pack.sentence(more.ref) : undefined;
        if (!ms) break;
        used.add(ms.id);
        sents.push(ms);
        gaps += ctestTokens(ms).length;
      }
    }
    if (gaps < 3) return null;
    const parts: ({ text: string } | { shown: string; missing: number })[] = [];
    const accepted: string[][] = [];
    const pushText = (t: string) => {
      const last = parts[parts.length - 1];
      if (last && 'text' in last) last.text += t;
      else parts.push({ text: t });
    };
    for (const x of sents) {
      const gapIdx = new Set(ctestTokens(x));
      x.tokens.forEach((tok, i) => {
        if (!gapIdx.has(i)) return pushText(tok.t);
        const cps = [...tok.t];
        const shown = cps.slice(0, Math.floor(cps.length / 2)).join('');
        const rest = cps.slice(Math.floor(cps.length / 2)).join('');
        const alts = new Set([rest]);
        const w = tok.w ? this.deps.pack.word(tok.w) : undefined;
        for (const f of [w?.hanzi, ...(w?.forms ?? [])]) if (f && f.startsWith(shown) && f.length > shown.length) alts.add(f.slice(shown.length));
        parts.push({ shown, missing: [...rest].length });
        accepted.push([...alts]);
      });
    }
    return { refs: sents.map((x) => x.id), key: { kind: 'gaps', accepted }, item: { kind: 'ctest', id: id(), section: 'reading', parts } };
  }

  /** 聽音辨字: the sentence and 3 versions with one word swapped for a near-homophone (same syllables, any tones). */
  private makeTranscript(s: Sentence, plays: 1 | 2, id: () => string): { item: PlacementItem; key: Key; refs: string[] } | null {
    const hom = homophonesOf(this.deps.pack, this.banks);
    const variants = new Set<string>();
    s.tokens.forEach((tok, i) => {
      const w = tok.w ? this.deps.pack.word(tok.w) : undefined;
      if (!w || w.proper) return;
      for (const h of hom.get(`${tonelessPinyin(w.pinyin)}|${[...tok.t].length}`) ?? []) {
        if (h.hanzi === tok.t) continue;
        const v = s.tokens.map((x, k) => (k === i ? h.hanzi : x.t)).join('');
        if (v !== s.hanzi) variants.add(v);
      }
    });
    const list = shuffle([...variants], this.deps.random).slice(0, 3);
    if (list.length < 3) return null;
    const options = shuffle([s.hanzi, ...list], this.deps.random);
    return {
      refs: [s.id],
      key: { kind: 'index', answer: options.indexOf(s.hanzi) },
      item: { kind: 'transcript', id: id(), section: 'listening', audioUrl: this.deps.pack.audioUrl(s), text: s.hanzi, options, plays },
    };
  }

  /** Read-aloud (pronunciation sub-score): a short sentence a little below θ̂. */
  private buildReadAloud(theta: number): Pending | null {
    const used = new Set(this.st.used);
    const ex = this.excluded;
    const pool = poolOf(this.deps.pack, this.banks, 'repeat').filter((x) => (this.banks.bySentence.get(x.ref)?.han ?? 99) <= 14);
    const pick = nearest(pool, (x) => !used.has(x.ref) && !ex.has(x.ref), theta - 0.5, 5, this.deps.random);
    const s = pick ? this.deps.pack.sentence(pick.ref) : undefined;
    if (!pick || !s) return null;
    const { syl, tones } = sylOf(s);
    return {
      kind: 'skill',
      skill: 'speaking',
      t: 'read',
      c: 0,
      b: pick.b,
      ref: s.id,
      refs: [s.id],
      key: { kind: 'read' },
      at: this.deps.now(),
      item: { kind: 'speak', id: this.nextId(), section: 'speaking', target: s.hanzi, syl, tones },
    };
  }

  /** 4 English options: the sentence's and 3 from other sentences of a similar level (never two identical). */
  private sentenceOptions(target: Sentence): string[] | null {
    const key = normEn(target.en);
    const seen = new Set([key]);
    const cands: { en: string; s: number }[] = [];
    const tLen = target.en.length;
    for (let lv = Math.max(0, target.level - 1); lv <= Math.min(6, target.level + 1); lv++)
      for (const x of this.banks.sentences[lv]) {
        if (x.s.id === target.id || x.s.hanzi === target.hanzi) continue;
        const k = normEn(x.s.en);
        if (seen.has(k)) continue;
        seen.add(k);
        cands.push({ en: x.s.en, s: -Math.abs(x.s.en.length - tLen) / Math.max(10, tLen) + this.deps.random() * 0.6 });
      }
    cands.sort((a, b) => b.s - a.s);
    const opts = distinctOptions(
      target.en,
      cands.slice(0, 3).map((c) => c.en),
    );
    return opts ? shuffle(opts, this.deps.random) : null;
  }

  /* ── answers ── */

  /** Score 0–1 of an answer to a skill item (exported for tests through `scoreOf`). */
  scoreOf(p: Extract<Pending, { kind: 'skill' }>, a: PlacementAnswer): number {
    if (a.kind === 'skip') return 0;
    const s2t = this.bank.s2t;
    const k = p.key;
    switch (k.kind) {
      case 'index':
        if (a.kind !== 'choice') return 0;
        if (p.item.kind === 'listen' || p.item.kind === 'transcript') {
          if ((a.replays ?? 0) >= (p.item.plays ?? 2)) return 0; // more plays than allowed
        }
        return a.index === k.answer ? 1 : 0;
      case 'texts':
        return a.kind === 'typed' && typedMatches(a.text, k.accepted, s2t) ? 1 : 0;
      case 'dictation':
        return a.kind === 'typed' ? dictationScore(a.text, k.text, s2t) : 0;
      case 'gaps': {
        if (a.kind !== 'gaps' || !k.accepted.length) return 0;
        let right = 0;
        k.accepted.forEach((acc, i) => {
          if (typedMatches(a.texts[i] ?? '', acc, s2t)) right++;
        });
        return round2(right / k.accepted.length);
      }
      case 'order':
        return a.kind === 'order' && p.item.kind === 'order' ? orderScore(p.item.tiles, a.order, k.valid, k.ref) : 0;
      case 'speech':
      case 'read': {
        if (a.kind !== 'speak') return 0;
        if (k.kind === 'read') return clamp(a.score, 0, 100) / 100;
        if (Number.isFinite(a.completeness) && Number.isFinite(a.accuracy))
          return round2((clamp(a.completeness!, 0, 100) / 100) * (clamp(a.accuracy!, 0, 100) / 100));
        return round2(clamp(a.score, 0, 100) / 100);
      }
    }
  }

  async answer(item: PlacementItem, a: PlacementAnswer): Promise<void> {
    const st = this.st;
    const p = st.pending;
    if (st.result || !p || p.item.id !== item.id) return; // stale or repeated answer
    const now = this.deps.now();
    const measured = Math.min(60_000, Math.max(0, now - p.at));
    const given = a.kind !== 'skip' ? (a as { ms?: number }).ms : undefined;
    const ms = given !== undefined && Number.isFinite(given) ? Math.min(60_000, Math.max(0, given)) : measured;
    const skip = a.kind === 'skip';
    st.pending = null;
    this.time(p.item.kind, ms);
    switch (p.kind) {
      case 'yesno': {
        const yes = !skip && a.kind === 'yesno' && a.yes;
        const v = st.vocab;
        v.n++;
        v.ms += ms;
        if (v.n % PSEUDO_BLOCK === 0) v.pseudoAt = Math.floor(this.deps.random() * PSEUDO_BLOCK);
        if (p.pseudo !== undefined) v.pseudo.push({ lv: p.pseudo, yes });
        else if (p.w) {
          const info = this.banks.byWord.get(p.w);
          const b = info?.b ?? this.deps.pack.word(p.w)?.level ?? 0;
          v.log.push({ w: p.w, b, r: yes ? 'yes' : 'no' });
          if (yes && this.deps.random() < CHECK_RATE) v.check = p.w;
        }
        break;
      }
      case 'check': {
        st.vocab.ms += ms;
        const ok = !skip && a.kind === 'choice' && a.index === p.answer;
        const e = [...st.vocab.log].reverse().find((x) => x.w === p.w);
        if (e) e.r = ok ? 'yesChecked' : 'no';
        break;
      }
      case 'selfrate': {
        const item = p.item as Extract<PlacementItem, { kind: 'selfrate' }>;
        const can = a.kind === 'selfrate' ? a.can : [];
        const theta = selfRatingTheta(can, item.statements);
        if (item.section === 'self') {
          st.self[p.skill] = theta;
          st.selfQueue = st.selfQueue.filter((x) => x !== p.skill);
        } else {
          const s = st.sk.speaking;
          if (s) {
            s.sa[p.mode ?? 'production'] = theta;
            s.ms += ms;
          }
        }
        break;
      }
      case 'skill': {
        const s = st.sk[p.skill];
        const score = this.scoreOf(p, a);
        st.used.push(...p.refs.filter((r) => !st.used.includes(r)));
        if (s) {
          s.ms += ms;
          if (p.t === 'read') s.pron.push(Math.round(score * 100));
          else s.log.push({ t: p.t, ref: p.ref, b: round2(p.b), c: p.c, s: score });
        }
        break;
      }
    }
    await this.deps.save(st);
  }

  private time(kind: PlacementItem['kind'], ms: number): void {
    const t = (this.st.times[kind] ??= { n: 0, ms: 0 });
    t.n++;
    t.ms += ms;
  }

  skipSection(): void {
    const st = this.st;
    if (st.result || st.sec >= st.sections.length) return;
    if (st.sections[st.sec] === 'self') st.selfQueue = [];
    st.pending = null;
    st.vocab.check = null;
    st.sec++;
  }

  async pause(): Promise<void> {
    if (this.st.result) return;
    await this.deps.save(this.st);
  }

  /* ── finish ── */

  finish(): Promise<PlacementResult> {
    if (this.st.result) return Promise.resolve(this.st.result);
    if (!this.finishing) {
      this.finishing = this.doFinish().catch((e) => {
        this.finishing = null;
        throw e;
      });
    }
    return this.finishing;
  }

  /** Skill estimates (also used by tests and the simulation). */
  estimates() {
    const st = this.st;
    const out: Partial<Record<Skill, Estimate & { n: number; selfRated?: boolean }>> = {};
    for (const skill of st.skills) {
      const s = st.sk[skill];
      if (!s) continue;
      if (skill === 'speaking' && s.mode === 'self') {
        const v = [s.sa.production, s.sa.interaction].filter((x): x is number => x !== undefined);
        if (v.length) out.speaking = { theta: v.reduce((a, b) => a + b, 0) / v.length, se: 1, n: v.length, selfRated: true };
        continue;
      }
      if (!s.log.length) continue;
      out[skill] = { ...this.skillEstimate(skill), n: s.log.length };
    }
    return {
      vocab: this.vocabEstimate(),
      skills: out,
      falseAlarm: this.falseAlarm(),
      invalid: this.vocabInvalid(),
      counts: { vocab: st.vocab.log.length + st.vocab.pseudo.length },
    };
  }

  private async doFinish(): Promise<PlacementResult> {
    const st = this.st;
    const deps = this.deps;
    const now = deps.now();
    const iso = new Date(now).toISOString();
    const est = this.estimates();
    const skills: PlacementResult['skills'] = {};
    const vocabAsked = st.sections.includes('vocab') && est.counts.vocab >= MIN_SEED_ANSWERS;
    const vocabMeasured = vocabAsked && !est.invalid;
    const banks = this.banks;
    if (vocabAsked) {
      const vb = skillBand('vocab', est.vocab, iso);
      if (est.invalid) vb.flags = [...(vb.flags ?? []), 'invalid'];
      let words = 0;
      for (const v of banks.vocab) words += pKnown(est.vocab.theta, v.b);
      vb.words = Math.round(words / 10) * 10;
      skills.vocab = vb;
    }
    for (const skill of ALL_SKILLS) {
      const e = est.skills[skill];
      if (!e) continue;
      const band = skillBand(skill, e, iso, { selfRated: e.selfRated });
      if (skill === 'speaking') {
        const pron = st.sk.speaking?.pron ?? [];
        if (pron.length) band.pron = Math.round(pron.reduce((a, b) => a + b, 0) / pron.length);
      }
      skills[skill] = band;
    }

    // Seeds (recog from θ_vocab with direct answers overriding; listen from θ_listening).
    const fa = est.falseAlarm;
    const direct = new Map<string, number>();
    for (const e of st.vocab.log) {
      if (e.r === 'yesChecked') direct.set(e.w, 0.99);
      else if (e.r === 'no') direct.set(e.w, 0);
      else {
        const p = pKnown(est.vocab.theta, e.b);
        direct.set(e.w, p / (p + (1 - p) * fa));
      }
    }
    // Homographs share one yes/no item per spelling: the answer also counts for a same-level twin.
    const directByHanzi = new Map<string, { level: number; p: number }>();
    for (const [id, p] of direct) {
      const w = deps.pack.word(id);
      if (w) directByHanzi.set(w.hanzi, { level: w.level, p });
    }
    const pRecog = (w: Word): number => {
      const d = direct.get(w.id);
      if (d !== undefined) return d;
      const twin = directByHanzi.get(w.hanzi);
      if (twin && twin.level === w.level) return twin.p;
      return pKnown(est.vocab.theta, banks.byWord.get(w.id)?.b ?? w.level);
    };
    const listening = est.skills.listening;
    const listenMeasured = !!listening && listening.n >= MIN_SEED_ANSWERS;
    const pListen = (w: Word): number => pKnown(listening?.theta ?? 0, banks.byWord.get(w.id)?.b ?? w.level);

    const events: Omit<AnswerEvent, 'id' | 'deviceId'>[] = [];
    let seededWords = 0;
    for (const [type, measured, pOf] of [
      ['recog', vocabMeasured, pRecog],
      ['listen', listenMeasured, pListen],
    ] as const) {
      if (!measured) continue;
      const plan = planSeeds(deps.srs, deps.pack, type, pOf);
      seededWords += type === 'recog' ? plan.keep + plan.high.length + plan.mid.length : 0;
      const spread = (ids: string[], tier: typeof SEED_HIGH) =>
        ids.forEach((wordId, i) =>
          events.push({
            ts: now,
            cardId: `${wordId}:${type}` as CardId,
            kind: 'seed',
            ex: 'placement',
            data: {
              stability: tier.stability,
              difficulty: tier.difficulty,
              due: Math.round(now + ((i + 0.5) / ids.length) * tier.spreadDays * DAY_MS),
            },
          }),
        );
      spread(plan.high, SEED_HIGH);
      spread(plan.mid, SEED_MID);
      for (const wordId of plan.unseed) events.push({ ts: now, cardId: `${wordId}:${type}` as CardId, kind: 'reset', ex: 'placement' });
    }
    if (events.length) await deps.appendMany(events);

    // Known words and the start level, after seeding.
    let knownWords = 0;
    let startLevel: LevelIndex = 6;
    let startFound = false;
    for (let lv = 0; lv <= 6; lv++) {
      let total = 0;
      let known = 0;
      for (const w of deps.pack.words(lv as LevelIndex)) {
        const c = deps.srs.card(w.id, 'recog');
        const isKnown = !!c && c.fsrs.state === State.Review && !c.suspended;
        if (isKnown) knownWords++;
        if (!w.meanings.length) continue;
        total++;
        if (isKnown) known++;
      }
      if (!startFound && total > 0 && known / total < START_LEVEL_KNOWN) {
        startLevel = lv as LevelIndex;
        startFound = true;
      }
    }

    const result: PlacementResult = {
      id: st.id,
      finished: iso,
      skills,
      seeded: seededWords,
      knownWords,
      startLevel,
    };
    await deps.appendMany([
      {
        ts: now,
        cardId: `${st.id}:placement` as PlacementId,
        kind: 'placement',
        ex: 'placement',
        data: result as unknown as Record<string, unknown>,
      },
    ]);
    st.result = result;
    st.pending = null;
    await deps.remember?.(st.used.filter((r) => /^s\d/.test(r)));
    await deps.save(null);
    deps.onFinished(result);
    return result;
  }
}

/* ───────────── seeding ───────────── */

export interface SeedPlan {
  high: string[];
  mid: string[];
  /** Unverified seeds from an earlier test that now fall below 0.60: back to the frontier. */
  unseed: string[];
  /** Unverified seeds already in the right tier (no new event). */
  keep: number;
}

/**
 * Which words get a seed of `type`, in frontier order. Never touches a card with answer history
 * (any review or verify); an unverified seed is re-seeded only when its tier changes.
 */
export function planSeeds(
  srs: SrsState,
  pack: ContentPack,
  type: 'recog' | 'listen',
  pOf: (w: Word) => number,
): SeedPlan {
  const plan: SeedPlan = { high: [], mid: [], unseed: [], keep: 0 };
  for (const id of pack.frontierOrder) {
    const w = pack.word(id);
    if (!w) continue;
    const c = srs.card(id, type);
    if (hasHistory(srs, id)) continue;
    // A card without history that is not an active seed was put back to New (reset): treat it as no card.
    const p = pOf(w);
    const tier = p >= SEED_HIGH.p ? 'high' : p >= SEED_MID.p ? 'mid' : null;
    if (c && c.seeded && c.fsrs.state === State.Review) {
      const cur = c.fsrs.stability >= (SEED_HIGH.stability + SEED_MID.stability) / 2 ? 'high' : 'mid';
      if (tier === cur) {
        plan.keep++;
        continue;
      }
      if (!tier) {
        plan.unseed.push(id);
        continue;
      }
    }
    if (tier === 'high') plan.high.push(id);
    else if (tier === 'mid') plan.mid.push(id);
  }
  return plan;
}

/** The word has real answers on any card type (it is being learned: placement leaves it alone). */
function hasHistory(srs: SrsState, wordId: string): boolean {
  const m = srs.byWord.get(wordId);
  if (!m) return false;
  for (const c of m.values()) if (c.reviewed) return true;
  return false;
}

/* ───────────── helpers ───────────── */

function sylOf(s: Sentence): { syl: string[]; tones: Tone[] } {
  const syl: string[] = [];
  const tones: Tone[] = [];
  for (const t of s.tokens) {
    [...t.t].forEach((_, i) => {
      syl.push(t.syl?.[i] ?? '');
      tones.push((t.tones?.[i] ?? 0) as Tone);
    });
  }
  return { syl, tones };
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function clamp(x: number, lo: number, hi: number): number {
  return Number.isFinite(x) ? Math.max(lo, Math.min(hi, x)) : lo;
}

function bandAround(theta: number): LevelIndex {
  return Math.max(0, Math.min(6, Math.round(theta))) as LevelIndex;
}

function normEn(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[\s.!?。！？"'“”‘’]+/g, ' ')
    .trim();
}

/** [right, ...distractors] when there are 3 distractors and no two options read the same. */
function distinctOptions(right: string, distractors: string[]): string[] | null {
  const seen = new Set([normEn(right)]);
  const out = [right];
  for (const d of distractors) {
    const k = normEn(d);
    if (!d || seen.has(k)) continue;
    seen.add(k);
    out.push(d);
  }
  return out.length === 4 ? out : null;
}

function shuffle<T>(arr: T[], rnd: () => number): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** A random one of the `k` unasked items whose b is nearest θ. */
function nearest<T extends { b: number }>(
  list: readonly T[],
  ok: (x: T) => boolean,
  theta: number,
  k: number,
  rnd: () => number,
): T | null {
  const best: { x: T; d: number }[] = [];
  for (const x of list) {
    const d = Math.abs(x.b - theta);
    if (best.length >= k && d >= best[best.length - 1].d) continue;
    if (!ok(x)) continue;
    best.push({ x, d });
    best.sort((a, b) => a.d - b.d);
    if (best.length > k) best.pop();
  }
  if (!best.length) return null;
  return best[Math.floor(rnd() * best.length)].x;
}
