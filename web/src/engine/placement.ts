// Level test ("placement", CONTRACTS §7, architecture §g): a Rasch-lite adaptive test in up to four
// sections, pausable (the whole state is plain JSON saved in IndexedDB meta), and a finish() that turns the
// estimates into skill bands, `seed` events and one `placement` event.
//
// Model: an item of difficulty b (TOCFL level index 0–6 ± a within-level offset) is known with
// P = σ(1.7·(θ − b)). θ is estimated by EAP on a grid −1…7.
//  · Vocabulary: yes/no on words and ~25% pseudowords. A "yes" to an unknown item happens at the
//    false-alarm rate F (estimated from the pseudowords), so P(yes) = P + (1 − P)·F — the likelihood form of
//    the correction P(known) = (H − F)/(1 − F). ~20% of "yes" answers on real words get a 4-option meaning
//    check; yes + failed check = no.
//  · Reading: sentence → English meaning (4 options): P(right) = ¼ + ¾·P. Prior centred on θ_vocab.
//  · Listening: the same item model, items chosen by a 2-down-1-up staircase over levels; θ by EAP over all
//    listening answers (the reversal mean is kept for diagnostics).
//  · Speaking: 6 read-aloud sentences around the reading level; band = highest level with composite ≥ 70.
import { State } from 'ts-fsrs';
import type { ContentPack } from './content';
import { DAY_MS } from './day';
import { meaningText, pickDistractors } from './session';
import type { SrsState } from './srs';
import {
  LEVEL_NAMES,
  type AnswerEvent,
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
  type SkillBand,
  type Tone,
  type Word,
} from './types';

/* ───────────── constants ───────────── */

export const SLOPE = 1.7;
export const GRID_MIN = -1;
export const GRID_MAX = 7;
export const GRID_STEP = 0.05;
export const VOCAB_PRIOR = { mean: 1.5, sd: 2 };
export const VOCAB_MIN = 25;
export const VOCAB_MAX = 60;
export const VOCAB_SE_STOP = 0.3;
/** One pseudoword in every block of this many yes/no items (25%). */
export const PSEUDO_BLOCK = 4;
export const CHECK_RATE = 0.2;
/** Pseudoword false-alarm prior: (yes + A) / (n + B) → prior mean 5%. */
const FA_PRIOR_A = 0.1;
const FA_PRIOR_B = 2;
export const READING_MIN = 12;
export const READING_MAX = 16;
export const READING_SE_STOP = 0.4;
export const READING_PRIOR_SD = 1.2;
export const LISTEN_MAX = 30;
export const LISTEN_REVERSALS = 8;
export const LISTEN_PRIOR_SD = 1.5;
export const SPEAK_ITEMS = 6;
export const SPEAK_PASS = 70;
export const GUESS = 0.25;
/** A skill is seeded only with at least this many answers in its section. */
export const MIN_SEED_ANSWERS = 5;

/** Seeding table (CONTRACTS §7, architecture §g). */
export const SEED_HIGH = { p: 0.9, stability: 30, difficulty: 4, spreadDays: 60 };
export const SEED_MID = { p: 0.6, stability: 7, difficulty: 5, spreadDays: 14 };
/** New words start at the lowest level with less than this share known. */
export const START_LEVEL_KNOWN = 0.8;

/** Time estimates per item (ms) for progress and the test length. */
export const ITEM_MS = { yesno: 4_000, choice: 10_000, listen: 12_000, speak: 20_000 } as const;
type ItemKind = keyof typeof ITEM_MS;

/** CEFR-ish note per TOCFL level (TOCFL Level 1 = A1 … Level 5 = C1; Novice levels are below A1). */
export const CEFR = ['pre-A1', 'pre-A1', 'A1', 'A2', 'B1', 'B2', 'C1'] as const;

const HAN = /\p{Script=Han}/u;
const SENTENCE_OK = /^[\p{Script=Han}，。？！、：；「」『』（）《》〈〉…—～·．\s]+$/u;
const TARGET_LEN = [6, 7, 8, 10, 12, 13, 14];

/* ───────────── math ───────────── */

export const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
export const pKnown = (theta: number, b: number) => sigmoid(SLOPE * (theta - b));

const GRID: number[] = [];
for (let t = GRID_MIN; t <= GRID_MAX + 1e-9; t += GRID_STEP) GRID.push(Math.round(t * 1000) / 1000);

export interface Estimate {
  theta: number;
  se: number;
}

/** EAP over the grid: prior N(mean, sd²) × ∏ likelihoods. `lik(θ)` returns the log-likelihood of all answers. */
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

/** θ for 4-option items (reading, listening): P(right) = ¼ + ¾·P; wrong or skip ∝ 1 − P. */
export function estimateChoice(log: readonly { b: number; ok: boolean }[], prior: { mean: number; sd: number }): Estimate {
  return eap(prior, (t) => {
    let s = 0;
    for (const e of log) {
      const p = pKnown(t, e.b);
      s += e.ok ? Math.log(GUESS + (1 - GUESS) * p) : Math.log(1 - p + 1e-12);
    }
    return s;
  });
}

/** Band from θ: the level whose words you know at least half of (floor θ), 0–6. */
export function bandLevel(theta: number): LevelIndex {
  return Math.max(0, Math.min(6, Math.floor(theta + 1e-9))) as LevelIndex;
}

export function bandLabel(level: LevelIndex, measured = true): string {
  return `${LEVEL_NAMES[level]} · ${CEFR[level]}${measured ? '' : ' · not tested'}`;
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

interface Banks {
  vocab: VocabItemInfo[];
  /** Sentences usable in reading/listening, by level. */
  sentences: SentItemInfo[][];
  byWord: Map<string, VocabItemInfo>;
  bySentence: Map<string, SentItemInfo>;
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
  const banks = { vocab, sentences, byWord, bySentence };
  bankCache.set(pack, banks);
  return banks;
}

/* ───────────── state (plain JSON, saved on pause and after each answer) ───────────── */

type Pending =
  | { kind: 'yesno'; item: PlacementItem; at: number; w?: string; pseudo?: LevelIndex }
  | { kind: 'check'; item: PlacementItem; at: number; w: string; answer: number }
  | { kind: 'reading'; item: PlacementItem; at: number; sid: string; answer: number }
  | { kind: 'listening'; item: PlacementItem; at: number; sid: string; level: LevelIndex; answer: number }
  | { kind: 'speaking'; item: PlacementItem; at: number; sid: string; level: LevelIndex };

export interface PlacementState {
  v: 1;
  id: string;
  started: number;
  sections: PlacementSection[];
  /** Index into `sections` of the current section (= sections.length when all are done). */
  sec: number;
  seq: number;
  /** Highest fraction shown so far (progress never goes backwards). */
  frac: number;
  /** Answer times per kind (ms, capped at 60 s) for the minutes-left estimate. */
  times: Record<ItemKind, { n: number; ms: number }>;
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
  };
  reading: { log: { sid: string; b: number; ok: boolean }[] };
  listening: {
    log: { sid: string; b: number; level: LevelIndex; ok: boolean }[];
    level: LevelIndex;
    streak: number;
    dir: -1 | 0 | 1;
    reversals: number[];
  };
  speaking: { plan: string[]; log: { sid: string; level: LevelIndex; composite: number }[] };
  pending: Pending | null;
  result: PlacementResult | null;
}

export function isPlacementState(x: unknown): x is PlacementState {
  const s = x as PlacementState;
  return (
    !!s &&
    s.v === 1 &&
    typeof s.id === 'string' &&
    Array.isArray(s.sections) &&
    typeof s.sec === 'number' &&
    !!s.vocab &&
    !!s.reading &&
    !!s.listening &&
    !!s.speaking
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
}

export function newPlacementState(deps: Pick<PlacementDeps, 'now' | 'random' | 'speechConfigured'>, startLevel?: number): PlacementState {
  const now = deps.now();
  const rnd = Math.floor(deps.random() * 36 ** 4)
    .toString(36)
    .padStart(4, '0');
  const sections: PlacementSection[] = ['vocab', 'reading', 'listening'];
  if (deps.speechConfigured()) sections.push('speaking');
  return {
    v: 1,
    id: `p${now.toString(36)}${rnd}`.slice(0, 32),
    started: now,
    sections,
    sec: 0,
    seq: 0,
    frac: 0,
    times: { yesno: { n: 0, ms: 0 }, choice: { n: 0, ms: 0 }, listen: { n: 0, ms: 0 }, speak: { n: 0, ms: 0 } },
    vocab: { log: [], pseudo: [], asked: [], usedPseudo: [], n: 0, pseudoAt: Math.floor(deps.random() * PSEUDO_BLOCK), check: null },
    reading: { log: [] },
    listening: { log: [], level: (startLevel ?? 2) as LevelIndex, streak: 0, dir: 0, reversals: [] },
    speaking: { plan: [], log: [] },
    pending: null,
    result: null,
  };
}

/* ───────────── the test ───────────── */

export class PlacementImpl implements Placement {
  private readonly st: PlacementState;
  private readonly deps: PlacementDeps;
  private finishing: Promise<PlacementResult> | null = null;

  constructor(deps: PlacementDeps, state: PlacementState) {
    this.deps = deps;
    this.st = state;
  }

  get id(): string {
    return this.st.id;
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

  /* ── estimates ── */

  falseAlarm(): number {
    return falseAlarmRate(this.st.vocab.pseudo);
  }

  vocabEstimate(): Estimate {
    return estimateVocab(this.st.vocab.log, this.falseAlarm());
  }

  readingEstimate(): Estimate {
    const v = this.vocabEstimate();
    return estimateChoice(this.st.reading.log, { mean: v.theta, sd: READING_PRIOR_SD });
  }

  listeningEstimate(): Estimate {
    const v = this.vocabEstimate();
    return estimateChoice(this.st.listening.log, { mean: v.theta, sd: LISTEN_PRIOR_SD });
  }

  /** Staircase estimate: mean of the last 6 reversal levels (+0.26: 2-down-1-up targets 70.7% right). */
  staircaseEstimate(): number | null {
    const r = this.st.listening.reversals;
    if (r.length < 2) return null;
    const last = r.slice(-6);
    return last.reduce((a, b) => a + b, 0) / last.length + 0.26;
  }

  /* ── progress ── */

  private itemMs(kind: ItemKind): number {
    const t = this.st.times[kind];
    const est = ITEM_MS[kind];
    if (t.n < 3) return est;
    return Math.max(est / 2, Math.min(est * 3, t.ms / t.n));
  }

  private remainingMs(): number {
    const st = this.st;
    let ms = 0;
    for (let i = st.sec; i < st.sections.length; i++) {
      const sec = st.sections[i];
      const current = i === st.sec;
      if (sec === 'vocab') {
        let left = VOCAB_MIN + 8;
        if (current) {
          const n = st.vocab.n;
          left = Math.max(0, VOCAB_MIN - n);
          if (n >= 3) {
            const se = this.vocabEstimate().se;
            const need = se > VOCAB_SE_STOP ? Math.ceil(n * ((se * se) / (VOCAB_SE_STOP * VOCAB_SE_STOP) - 1)) : 0;
            left = Math.max(left, Math.min(need, VOCAB_MAX - n));
          } else left = VOCAB_MIN + 8 - n;
          left = Math.max(1, left);
        }
        ms += left * (this.itemMs('yesno') + CHECK_RATE * 0.5 * this.itemMs('choice'));
      } else if (sec === 'reading') {
        const n = current ? st.reading.log.length : 0;
        ms += Math.max(1, 14 - n) * this.itemMs('choice');
      } else if (sec === 'listening') {
        const n = current ? st.listening.log.length : 0;
        const rev = current ? st.listening.reversals.length : 0;
        ms += Math.max(1, Math.min(LISTEN_MAX - n, (LISTEN_REVERSALS - rev) * 3.2, 26 - n)) * this.itemMs('listen');
      } else {
        const n = current ? st.speaking.log.length : 0;
        ms += Math.max(1, SPEAK_ITEMS - n) * this.itemMs('speak');
      }
    }
    return ms;
  }

  private elapsedMs(): number {
    let ms = 0;
    for (const k of Object.keys(this.st.times) as ItemKind[]) ms += this.st.times[k].ms;
    return ms;
  }

  progress(): PlacementProgress {
    const st = this.st;
    const sections = st.sections.length;
    const done = st.sec >= sections || !!st.result;
    const remaining = done ? 0 : this.remainingMs();
    const elapsed = this.elapsedMs();
    const raw = done ? 1 : elapsed / Math.max(1, elapsed + remaining);
    st.frac = Math.max(st.frac, Math.min(done ? 1 : 0.99, raw));
    const sec = Math.min(st.sec, sections - 1);
    return {
      section: st.sections[sec],
      sectionIndex: sec + 1,
      sections,
      fraction: Math.round(st.frac * 1000) / 1000,
      minutesLeft: done ? 0 : Math.max(1, Math.ceil(remaining / 60_000)),
    };
  }

  /* ── serving ── */

  async next(): Promise<PlacementItem | null> {
    const st = this.st;
    if (st.result) return null;
    if (st.pending) return st.pending.item;
    while (st.sec < st.sections.length) {
      const sec = st.sections[st.sec];
      if (sec === 'speaking' && !this.deps.speechConfigured()) {
        // Speech went away since the test started: skip the section (the band stays unknown).
        st.sections.splice(st.sec, 1);
        continue;
      }
      const p = this.build(sec);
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
      case 'vocab':
        return this.buildVocab();
      case 'reading':
        return this.buildReading();
      case 'listening':
        return this.buildListening();
      case 'speaking':
        return this.buildSpeaking();
    }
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
    if (v.n >= VOCAB_MAX) return null;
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

  private usedSentences(): Set<string> {
    const st = this.st;
    const used = new Set<string>();
    for (const x of st.reading.log) used.add(x.sid);
    for (const x of st.listening.log) used.add(x.sid);
    for (const x of st.speaking.log) used.add(x.sid);
    for (const x of st.speaking.plan) used.add(x);
    return used;
  }

  private buildReading(): Pending | null {
    const r = this.st.reading;
    const n = r.log.length;
    if (n >= READING_MAX) return null;
    const est = this.readingEstimate();
    if (n >= READING_MIN && est.se < READING_SE_STOP) return null;
    const used = this.usedSentences();
    const all = this.banks.sentences.flat();
    for (let tries = 0; tries < 5; tries++) {
      const pick = nearest(all, (x) => !used.has(x.s.id), est.theta, 6, this.deps.random);
      if (!pick) return null;
      used.add(pick.s.id);
      const options = this.sentenceOptions(pick.s);
      if (!options) continue;
      return {
        kind: 'reading',
        sid: pick.s.id,
        answer: options.indexOf(pick.s.en),
        at: this.deps.now(),
        item: { kind: 'choice', id: this.nextId(), section: 'reading', hanzi: pick.s.hanzi, options },
      };
    }
    return null;
  }

  private buildListening(): Pending | null {
    const l = this.st.listening;
    if (l.log.length === 0 && l.reversals.length === 0 && l.dir === 0 && l.streak === 0) {
      // Start the staircase at the reading estimate (listening may run ahead; the staircase climbs fast).
      const r = this.st.reading.log.length ? this.readingEstimate() : this.vocabEstimate();
      l.level = bandAround(r.theta);
    }
    if (l.log.length >= LISTEN_MAX || l.reversals.length >= LISTEN_REVERSALS) return null;
    const used = this.usedSentences();
    // Prefer sentences with recorded audio; then any of the level (device voice).
    for (let d = 0; d <= 6; d++) {
      for (const lv of d === 0 ? [l.level] : [l.level - d, l.level + d]) {
        if (lv < 0 || lv > 6) continue;
        const list = this.banks.sentences[lv].filter((x) => !used.has(x.s.id));
        const withAudio = list.filter((x) => x.s.audio);
        const pool = withAudio.length ? withAudio : list;
        for (let tries = 0; tries < 5 && pool.length; tries++) {
          const i = Math.floor(this.deps.random() * pool.length);
          const pick = pool[i];
          pool.splice(i, 1);
          const options = this.sentenceOptions(pick.s);
          if (!options) continue;
          return {
            kind: 'listening',
            sid: pick.s.id,
            level: lv as LevelIndex,
            answer: options.indexOf(pick.s.en),
            at: this.deps.now(),
            item: {
              kind: 'listen',
              id: this.nextId(),
              section: 'listening',
              audioUrl: this.deps.pack.audioUrl(pick.s),
              text: pick.s.hanzi,
              options,
            },
          };
        }
      }
    }
    return null;
  }

  private buildSpeaking(): Pending | null {
    const sp = this.st.speaking;
    if (sp.plan.length === 0 && sp.log.length === 0) sp.plan = this.speakingPlan();
    const done = new Set(sp.log.map((x) => x.sid));
    const sid = sp.plan.find((id) => !done.has(id));
    if (!sid) return null;
    const s = this.deps.pack.sentence(sid);
    if (!s) {
      sp.plan = sp.plan.filter((x) => x !== sid);
      return this.buildSpeaking();
    }
    const syl: string[] = [];
    const tones: Tone[] = [];
    for (const t of s.tokens) {
      const cps = [...t.t];
      cps.forEach((_, i) => {
        syl.push(t.syl?.[i] ?? '');
        tones.push((t.tones?.[i] ?? 0) as Tone);
      });
    }
    return {
      kind: 'speaking',
      sid,
      level: s.level,
      at: this.deps.now(),
      item: { kind: 'speak', id: this.nextId(), section: 'speaking', target: s.hanzi, syl, tones },
    };
  }

  /** 6 short sentences spanning levels around the reading estimate, easiest first. */
  private speakingPlan(): string[] {
    const c = bandAround(this.readingEstimate().theta);
    const used = this.usedSentences();
    const out: string[] = [];
    for (const d of [-2, -1, 0, 0, 1, 2]) {
      const lv = Math.max(0, Math.min(6, c + d));
      const pool = this.banks.sentences[lv].filter((x) => x.han <= 14 && !used.has(x.s.id));
      if (!pool.length) continue;
      const pick = pool[Math.floor(this.deps.random() * pool.length)];
      used.add(pick.s.id);
      out.push(pick.s.id);
    }
    return out;
  }

  /* ── answers ── */

  async answer(item: PlacementItem, a: PlacementAnswer): Promise<void> {
    const st = this.st;
    const p = st.pending;
    if (st.result || !p || p.item.id !== item.id) return; // stale or repeated answer
    const now = this.deps.now();
    const measured = Math.min(60_000, Math.max(0, now - p.at));
    const ms = a.kind !== 'skip' && Number.isFinite(a.ms) ? Math.min(60_000, Math.max(0, a.ms)) : measured;
    const skip = a.kind === 'skip';
    st.pending = null;
    switch (p.kind) {
      case 'yesno': {
        const yes = !skip && a.kind === 'yesno' && a.yes;
        this.time('yesno', ms);
        const v = st.vocab;
        v.n++;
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
        this.time('choice', ms);
        const ok = !skip && a.kind === 'choice' && a.index === p.answer;
        const e = [...st.vocab.log].reverse().find((x) => x.w === p.w);
        if (e) e.r = ok ? 'yesChecked' : 'no';
        break;
      }
      case 'reading': {
        this.time('choice', ms);
        const ok = !skip && a.kind === 'choice' && a.index === p.answer;
        const info = this.banks.bySentence.get(p.sid);
        st.reading.log.push({ sid: p.sid, b: info?.b ?? 0, ok });
        break;
      }
      case 'listening': {
        this.time('listen', ms);
        const ok = !skip && a.kind === 'choice' && a.index === p.answer && (a.replays ?? 0) < 2;
        const info = this.banks.bySentence.get(p.sid);
        st.listening.log.push({ sid: p.sid, b: info?.b ?? p.level, level: p.level, ok });
        this.staircase(ok);
        break;
      }
      case 'speaking': {
        this.time('speak', ms);
        const composite =
          !skip && a.kind === 'speak' ? 0.6 * clamp(a.score, 0, 100) + 40 * clamp(a.tones, 0, 1) : 0;
        st.speaking.log.push({ sid: p.sid, level: p.level, composite: Math.round(composite) });
        break;
      }
    }
    await this.deps.save(st);
  }

  private time(kind: ItemKind, ms: number): void {
    this.st.times[kind].n++;
    this.st.times[kind].ms += ms;
  }

  /** 2-down-1-up over levels; a reversal is a change of direction (at the level where it turns). */
  private staircase(ok: boolean): void {
    const l = this.st.listening;
    let move: -1 | 0 | 1 = 0;
    if (ok) {
      l.streak++;
      if (l.streak >= 2) {
        l.streak = 0;
        move = 1;
      }
    } else {
      l.streak = 0;
      move = -1;
    }
    if (move === 0) return;
    if (l.dir !== 0 && move !== l.dir) l.reversals.push(l.level);
    l.dir = move;
    l.level = Math.max(0, Math.min(6, l.level + move)) as LevelIndex;
  }

  skipSection(): void {
    const st = this.st;
    if (st.result || st.sec >= st.sections.length) return;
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
    const vocab = this.vocabEstimate();
    const reading = this.readingEstimate();
    const listening = this.listeningEstimate();
    let speaking: LevelIndex | null = null;
    if (st.speaking.log.length) {
      const pass = st.speaking.log.filter((x) => x.composite >= SPEAK_PASS).map((x) => x.level);
      speaking = pass.length
        ? (Math.max(...pass) as LevelIndex)
        : (Math.max(0, Math.min(...st.speaking.log.map((x) => x.level)) - 1) as LevelIndex);
    }
    return {
      vocab,
      reading,
      listening,
      speaking,
      staircase: this.staircaseEstimate(),
      falseAlarm: this.falseAlarm(),
      counts: {
        vocab: st.vocab.log.length + st.vocab.pseudo.length,
        reading: st.reading.log.length,
        listening: st.listening.log.length,
        speaking: st.speaking.log.length,
      },
    };
  }

  private async doFinish(): Promise<PlacementResult> {
    const st = this.st;
    const deps = this.deps;
    const now = deps.now();
    const iso = new Date(now).toISOString();
    const est = this.estimates();
    const band = (e: Estimate, measured: boolean): SkillBand & { theta: number; se: number } => {
      const level = bandLevel(e.theta);
      return { level, label: bandLabel(level, measured), measured: iso, theta: round2(e.theta), se: round2(e.se) };
    };
    const vocabMeasured = est.counts.vocab >= MIN_SEED_ANSWERS;
    const skills: PlacementResult['skills'] = {
      vocab: band(est.vocab, vocabMeasured),
      reading: band(est.reading, est.counts.reading > 0),
      listening: band(est.listening, est.counts.listening > 0),
    };
    if (est.speaking !== null) skills.speaking = { level: est.speaking, label: bandLabel(est.speaking), measured: iso };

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
    const banks = this.banks;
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
    const listenMeasured = est.counts.listening >= MIN_SEED_ANSWERS;
    const pListen = (w: Word): number => pKnown(est.listening.theta, banks.byWord.get(w.id)?.b ?? w.level);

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
    if (!ok(x)) continue;
    const d = Math.abs(x.b - theta);
    if (best.length < k || d < best[best.length - 1].d) {
      best.push({ x, d });
      best.sort((a, b) => a.d - b.d);
      if (best.length > k) best.pop();
    }
  }
  if (!best.length) return null;
  return best[Math.floor(rnd() * best.length)].x;
}
