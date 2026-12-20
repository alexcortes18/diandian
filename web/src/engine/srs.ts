// Scheduling: deterministic replay of the answer log through ts-fsrs (FSRS-6, retention 0.90,
// short-term steps on, no fuzz). Applies new events incrementally; replays fully only when an event
// lands before the latest applied one.
import {
  createEmptyCard,
  forgetting_curve,
  fsrs,
  State,
  type Card as FsrsCard,
  type Grade as FsrsGrade,
} from 'ts-fsrs';
import { DAY_MS, DayCache } from './day';
import type { AnswerEvent, Card, CardId, CardType, Exercise, Grade, Outcome, PlacementResult, SeedData, Tone } from './types';

export const RETENTION = 0.9;
export const scheduler = fsrs({ request_retention: RETENTION, enable_short_term: true, enable_fuzz: false });
const W = scheduler.parameters.w;

export const CARD_TYPES: readonly CardType[] = ['recog', 'listen', 'cloze', 'speak', 'recall', 'write', 'tone'];
const KINDS = new Set(['review', 'peek', 'seed', 'verify', 'suspend', 'unsuspend', 'reset', 'talk', 'placement', 'mark', 'practice']);

/** Seconds per item used when an answer has no measured time (CONTRACTS §3 estimates). */
export const EST_MS: Record<string, number> = {
  intro: 30_000,
  flip: 8_000,
  verify: 8_000,
  cloze: 12_000,
  listen: 12_000,
  speak: 20_000,
  // Cards (§10), looked up by `data.k` (the card kind) before `ex`
  meaning: 8_000,
  reverse: 10_000,
  listenpick: 10_000,
  tone: 10_000,
  build: 15_000,
  // ⑫ read it (§10): a sentence takes a little longer than a word
  read: 12_000,
};

/* ───────────── XP and combo (CONTRACTS §10) ───────────── */

export const XP_RIGHT = 10;
export const XP_COMBO_BONUS = 5;
export const COMBO_BONUS_AT = 5;
export const XP_NEW_WORD = 15;
export const XP_WRONG = 2;

/**
 * XP of one answer. Intros: "Learn it" / "Rusty" = a new word learned (15), "I know it" = a right answer (10).
 * Other answers: right (grade ≥ 3) = 10, +5 when the in-session combo (including this answer) is ≥ 5; wrong = 2.
 */
export function answerXp(a: { intro: boolean; known?: boolean; rusty?: boolean; grade: Grade; combo?: number; right?: boolean }): number {
  if (a.intro) return a.known && !a.rusty ? XP_RIGHT : XP_NEW_WORD;
  // `right`: the answer was correct even if slow (graded Hard); older events fall back to grade ≥ 3.
  if (a.right ?? a.grade >= 3) return XP_RIGHT + ((a.combo ?? 0) >= COMBO_BONUS_AT ? XP_COMBO_BONUS : 0);
  return XP_WRONG;
}

/** Combo after an answer: intros leave it as is, right (grade ≥ 3) adds one, anything else resets it. */
export function nextCombo(prev: number, intro: boolean, grade: Grade, right?: boolean): number {
  if (intro) return prev;
  // A right-but-slow answer (graded Hard) keeps the combo going: the chip counts right answers.
  return (right ?? grade >= 3) ? prev + 1 : 0;
}

/** XP of a logged review/verify event (replay; every device gets the same number). */
export function eventXp(e: AnswerEvent, grade: Grade): number {
  const combo = typeof e.data?.combo === 'number' ? e.data.combo : 0;
  const right = typeof e.data?.ok === 'boolean' ? e.data.ok : undefined;
  return answerXp({ intro: e.ex === 'intro', known: !!e.data?.known, rusty: !!e.data?.rusty, grade, combo, right });
}
export const MAX_ANSWER_MS = 60_000;

export interface CardRec {
  id: CardId;
  wordId: string;
  type: CardType;
  fsrs: FsrsCard;
  /** ts of the first event that created the card. */
  firstTs: number;
  /** ts of the last review/verify (or seed). 0 when never reviewed. */
  lastReviewTs: number;
  suspended: boolean;
  seeded: boolean;
  verified: boolean;
  /** Has at least one review or verify event (real answer history; placement never touches it). */
  reviewed: boolean;
  /** recog: answered ③ meaning right at least once (⑫ read joins the ladder after that). */
  meaningOk?: boolean;
}

export interface WordRec {
  /** Peek timestamps, oldest first (only the last 32 kept). */
  peeks: number[];
  /** Peeked since the word's last review → next grade capped at Hard. */
  peekedSinceReview: boolean;
  /** Last review of any of the word's cards. */
  lastReviewTs: number;
  /** Know / Don't know mark (CONTRACTS §8): the latest mark, cleared to 'known' by a review graded ≥ Good. */
  mark: 'known' | 'unknown' | null;
  /** ts of the latest mark event (0 = never marked). */
  markTs: number;
}

export interface DayStat {
  answers: number;
  /** Sum of answer times, each capped at 60 s. */
  ms: number;
  /** "Learn it" intros (count toward newPerDay). */
  intros: number;
  /** "I know it" intros. */
  introsKnown: number;
  /** Answers other than intros and speaking. */
  reviews: number;
  speak: number;
  /** Finished Talk chats. */
  talks: number;
  /** XP earned this day (§10). */
  xp: number;
  /** Best in-session combo logged this day (`data.combo`). */
  bestCombo: number;
}

export function cmpEvents(a: AnswerEvent, b: AnswerEvent): number {
  return a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function splitCardId(id: string): { wordId: string; type: CardType } | null {
  const i = id.lastIndexOf(':');
  if (i <= 0) return null;
  const type = id.slice(i + 1) as CardType;
  if (!CARD_TYPES.includes(type)) return null;
  return { wordId: id.slice(0, i), type };
}

export const TALK_ID = /^[A-Za-z0-9_-]{1,32}:talk$/;
export const PLACEMENT_ID = /^[A-Za-z0-9_-]{1,32}:placement$/;
/** A chat counts at most this long toward minutes. */
export const MAX_TALK_MS = 30 * 60_000;

export function isValidEvent(e: unknown): e is AnswerEvent {
  const x = e as AnswerEvent;
  return (
    !!x &&
    typeof x.id === 'string' &&
    x.id.length > 0 &&
    typeof x.ts === 'number' &&
    Number.isFinite(x.ts) &&
    typeof x.cardId === 'string' &&
    (x.kind === 'talk'
      ? TALK_ID.test(x.cardId)
      : x.kind === 'placement'
        ? PLACEMENT_ID.test(x.cardId)
        : splitCardId(x.cardId) !== null) &&
    KINDS.has(x.kind)
  );
}

/** The live scheduling state built from the log. */
export class SrsState {
  /** All applied events sorted by (ts, id). */
  private events: AnswerEvent[] = [];
  private readonly ids = new Set<string>();
  readonly cards = new Map<CardId, CardRec>();
  /** wordId → its cards by type. */
  readonly byWord = new Map<string, Map<CardType, CardRec>>();
  readonly wordsRec = new Map<string, WordRec>();
  readonly days = new Map<string, DayStat>();
  private readonly dayCache = new DayCache();
  /** Number of full replays done (for tests/diagnostics). */
  fullReplays = 0;
  /** Latest finished level test (by (ts, id)) from any device. */
  lastPlacement: PlacementResult | null = null;
  /** Every finished level test, in log order (oldest first). */
  placements: PlacementResult[] = [];
  /** XP from every answer in the log (§10). */
  xpTotal = 0;
  /** ⑫ When each sentence was last shown on a read card (review or practice), from `data.s`. */
  readonly readSeen = new Map<string, number>();
  /** ⑫ When each word was last the target of a read card. */
  readonly readLast = new Map<string, number>();

  get size(): number {
    return this.events.length;
  }
  get lastEvent(): AnswerEvent | undefined {
    return this.events[this.events.length - 1];
  }
  has(id: string): boolean {
    return this.ids.has(id);
  }
  allEvents(): readonly AnswerEvent[] {
    return this.events;
  }

  /** Replaces everything with a replay of `events` (unsorted, may contain duplicates/invalid). */
  load(events: AnswerEvent[]): void {
    this.ids.clear();
    const list: AnswerEvent[] = [];
    for (const e of events) {
      if (!isValidEvent(e) || this.ids.has(e.id)) continue;
      this.ids.add(e.id);
      list.push(e);
    }
    list.sort(cmpEvents);
    this.events = list;
    this.rebuild();
  }

  /**
   * Adds events. In-order events are applied incrementally; an event before the latest applied one
   * triggers a full replay. Returns the number of new events.
   */
  add(events: AnswerEvent[]): number {
    const fresh: AnswerEvent[] = [];
    for (const e of events) {
      if (!isValidEvent(e) || this.ids.has(e.id)) continue;
      this.ids.add(e.id);
      fresh.push(e);
    }
    if (fresh.length === 0) return 0;
    fresh.sort(cmpEvents);
    const last = this.lastEvent;
    if (last && cmpEvents(fresh[0], last) < 0) {
      this.events = mergeSorted(this.events, fresh);
      this.rebuild();
    } else {
      for (const e of fresh) {
        this.events.push(e);
        this.apply(e);
      }
    }
    return fresh.length;
  }

  private rebuild(): void {
    this.fullReplays++;
    this.cards.clear();
    this.byWord.clear();
    this.wordsRec.clear();
    this.days.clear();
    this.lastPlacement = null;
    this.placements = [];
    this.xpTotal = 0;
    this.readSeen.clear();
    this.readLast.clear();
    for (const e of this.events) this.apply(e);
  }

  /** ⑫ Remembers a read card's sentence (`data.s`) and target word, for sentence rotation. */
  private noteRead(wordId: string, e: AnswerEvent): void {
    const sid = e.data?.s;
    if (typeof sid === 'string' && sid) this.readSeen.set(sid, e.ts);
    this.readLast.set(wordId, e.ts);
  }

  wordRec(wordId: string): WordRec {
    let w = this.wordsRec.get(wordId);
    if (!w) {
      w = { peeks: [], peekedSinceReview: false, lastReviewTs: 0, mark: null, markTs: 0 };
      this.wordsRec.set(wordId, w);
    }
    return w;
  }

  card(wordId: string, type: CardType): CardRec | undefined {
    return this.byWord.get(wordId)?.get(type);
  }

  dayStat(day: string): DayStat {
    let s = this.days.get(day);
    if (!s) {
      s = { answers: 0, ms: 0, intros: 0, introsKnown: 0, reviews: 0, speak: 0, talks: 0, xp: 0, bestCombo: 0 };
      this.days.set(day, s);
    }
    return s;
  }

  private ensureCard(id: CardId, wordId: string, type: CardType, ts: number): CardRec {
    let c = this.cards.get(id);
    if (!c) {
      c = {
        id,
        wordId,
        type,
        fsrs: createEmptyCard(new Date(ts)),
        firstTs: ts,
        lastReviewTs: 0,
        suspended: false,
        seeded: false,
        verified: false,
        reviewed: false,
      };
      this.cards.set(id, c);
      let m = this.byWord.get(wordId);
      if (!m) {
        m = new Map();
        this.byWord.set(wordId, m);
      }
      m.set(type, c);
    }
    return c;
  }

  private apply(e: AnswerEvent): void {
    if (e.kind === 'placement') {
      const r = e.data as unknown as PlacementResult | undefined;
      if (r && typeof r === 'object' && r.skills && typeof r.skills === 'object') {
        this.lastPlacement = r;
        this.placements.push(r);
      }
      return;
    }
    if (e.kind === 'talk') {
      const s = this.dayStat(this.dayCache.get(e.ts));
      s.talks++;
      s.ms += Math.min(Math.max(0, e.ms ?? 0), MAX_TALK_MS);
      return;
    }
    const parts = splitCardId(e.cardId)!;
    const { wordId, type } = parts;
    const id = e.cardId as CardId;
    switch (e.kind) {
      case 'peek': {
        const w = this.wordRec(wordId);
        w.peeks.push(e.ts);
        if (w.peeks.length > 32) w.peeks.shift();
        w.peekedSinceReview = true;
        return;
      }
      case 'review':
      case 'verify': {
        let grade = e.grade;
        if (e.kind === 'verify' && grade === undefined) grade = e.data?.known ? 3 : 1;
        if (grade !== 1 && grade !== 2 && grade !== 3 && grade !== 4) return;
        const c = this.ensureCard(id, wordId, type, e.ts);
        c.fsrs = scheduler.next(c.fsrs, new Date(e.ts), grade as FsrsGrade).card;
        c.lastReviewTs = e.ts;
        c.reviewed = true;
        // "Yes, I still know it" verifies the seed even when a peek capped the grade at Hard.
        if (e.kind === 'verify') c.verified = !!e.data?.known && grade >= 2;
        const w = this.wordRec(wordId);
        w.lastReviewTs = e.ts;
        w.peekedSinceReview = false;
        // A red word turns green after a review graded Good or Easy ("Learn it" intros don't count: that says "I don't know it").
        if (w.mark === 'unknown' && grade >= 3 && !(e.ex === 'intro' && !e.data?.known)) w.mark = 'known';
        if (e.data?.k === 'meaning' && (grade >= 3 || e.data?.ok === true)) c.meaningOk = true;
        if (e.ex === 'read') this.noteRead(wordId, e);
        const s = this.dayStat(this.dayCache.get(e.ts));
        s.answers++;
        const k = typeof e.data?.k === 'string' ? e.data.k : undefined;
        s.ms += Math.min(e.ms ?? (k ? EST_MS[k] : undefined) ?? EST_MS[e.ex ?? 'flip'] ?? 8_000, MAX_ANSWER_MS);
        const xp = eventXp(e, grade);
        s.xp += xp;
        this.xpTotal += xp;
        if (typeof e.data?.combo === 'number' && e.data.combo > s.bestCombo) s.bestCombo = e.data.combo;
        if (e.ex === 'intro') {
          if (e.data?.known) s.introsKnown++;
          else s.intros++;
        } else if (e.ex === 'speak' || type === 'speak') s.speak++;
        else s.reviews++;
        return;
      }
      case 'seed': {
        const d = e.data as Partial<SeedData> | undefined;
        if (!d || !(d.stability! > 0) || !(d.difficulty! > 0) || !Number.isFinite(d.due)) return;
        const c = this.ensureCard(id, wordId, type, e.ts);
        c.fsrs = {
          due: new Date(d.due!),
          stability: d.stability!,
          difficulty: Math.min(10, Math.max(1, d.difficulty!)),
          elapsed_days: 0,
          scheduled_days: Math.max(0, Math.round((d.due! - e.ts) / DAY_MS)),
          learning_steps: 0,
          reps: 1,
          lapses: 0,
          state: State.Review,
          last_review: new Date(e.ts),
        };
        c.lastReviewTs = e.ts;
        c.seeded = true;
        c.verified = false;
        return;
      }
      case 'mark': {
        const known = e.data?.known;
        if (typeof known !== 'boolean') return;
        const w = this.wordRec(wordId);
        w.mark = known ? 'known' : 'unknown';
        w.markTs = e.ts;
        const c = this.card(wordId, 'recog');
        const started = !!c && c.fsrs.state !== State.New;
        if (known) {
          // Know on a word without a card = "I know it" (Easy intro). The marking device decides whether the
          // 3 × newPerDay intro cap allowed it (data.intro); a card made meanwhile on another device wins.
          if (started || e.data?.intro !== true) return;
          const rc = this.ensureCard(`${wordId}:recog`, wordId, 'recog', e.ts);
          rc.fsrs = scheduler.next(rc.fsrs, new Date(e.ts), 4 as FsrsGrade).card;
          rc.lastReviewTs = e.ts;
          rc.reviewed = true;
          w.lastReviewTs = e.ts;
          this.dayStat(this.dayCache.get(e.ts)).introsKnown++;
          return;
        }
        // Don't know on a started card: next grade capped at Hard (peek-cap machinery); a Review card is due now.
        // On a word without a card: front of the New words frontier (session.ts reads mark/markTs).
        if (!started) return;
        w.peekedSinceReview = true;
        if (c.fsrs.state === State.Review && c.fsrs.due.getTime() > e.ts) c.fsrs = { ...c.fsrs, due: new Date(e.ts) };
        return;
      }
      case 'practice': {
        // ⑫ Extra reading: counts for the day (answers → daily goal, minutes, XP, combo) and rotates sentences, but
        // never touches FSRS, burying, peeks, marks or the plan's review count.
        this.noteRead(wordId, e);
        const s = this.dayStat(this.dayCache.get(e.ts));
        s.answers++;
        s.ms += Math.min(e.ms ?? EST_MS.read, MAX_ANSWER_MS);
        const xp = eventXp(e, e.data?.ok === true ? 3 : 1);
        s.xp += xp;
        this.xpTotal += xp;
        if (typeof e.data?.combo === 'number' && e.data.combo > s.bestCombo) s.bestCombo = e.data.combo;
        return;
      }
      case 'suspend':
      case 'unsuspend': {
        const c = this.cards.get(id);
        if (c) c.suspended = e.kind === 'suspend';
        return;
      }
      case 'reset': {
        const c = this.cards.get(id);
        if (!c) return;
        c.fsrs = scheduler.forget(c.fsrs, new Date(e.ts), true).card;
        c.seeded = false;
        c.verified = false;
        return;
      }
    }
  }
}

function mergeSorted(a: AnswerEvent[], b: AnswerEvent[]): AnswerEvent[] {
  const out = new Array<AnswerEvent>(a.length + b.length);
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < a.length && j < b.length) out[k++] = cmpEvents(a[i], b[j]) <= 0 ? a[i++] : b[j++];
  while (i < a.length) out[k++] = a[i++];
  while (j < b.length) out[k++] = b[j++];
  return out;
}

/* ───────────── card helpers ───────────── */

export type CardStateName = 'new' | 'learning' | 'review' | 'relearning';

export function stateName(c: FsrsCard): CardStateName {
  switch (c.state) {
    case State.Learning:
      return 'learning';
    case State.Review:
      return 'review';
    case State.Relearning:
      return 'relearning';
    default:
      return 'new';
  }
}

/** FSRS-6 retrievability at `now` (0 for new cards). */
export function retrievability(c: FsrsCard, now: number): number {
  if (c.state === State.New || !c.last_review || !(c.stability > 0)) return 0;
  const t = Math.max(0, (now - c.last_review.getTime()) / DAY_MS);
  return forgetting_curve(W, t, c.stability);
}

/** Next state for each grade, without changing anything. */
export function previewCard(c: FsrsCard | undefined, now: number): Record<Grade, FsrsCard> {
  const base: FsrsCard = c ?? createEmptyCard<FsrsCard>(new Date(now));
  const p = scheduler.repeat(base, new Date(now));
  return { 1: p[1].card, 2: p[2].card, 3: p[3].card, 4: p[4].card };
}

/* ───────────── outcome → grade (CONTRACTS §3) ───────────── */

/** Kinds graded by the §10 choice row: right but slow (> 10 s) or ≥ 2 replays = Hard, never Easy. */
const CARD_CHOICE = new Set<Card['kind']>(['meaning', 'reverse', 'listenpick']);
export const CHOICE_SLOW_MS = 10_000;

/** Number of wrong syllables in a tone-game answer (non-Han syllables are not graded; missing picks are wrong). */
export function toneMistakes(expected: readonly Tone[], picked: readonly Tone[]): { wrong: number; graded: number } {
  let wrong = 0;
  let graded = 0;
  expected.forEach((t, i) => {
    if (t === 0) return;
    graded++;
    if (picked[i] !== t) wrong++;
  });
  return { wrong, graded };
}

export function outcomeGrade(card: { kind: Card['kind']; word?: { tones: Tone[] } }, o: Outcome): Grade {
  switch (o.kind) {
    case 'intro':
      // "I know it" → Easy · "Rusty" (I know it but need to review it) → Hard: learning steps · "Learn it" → Good
      return o.known ? (o.rusty ? 2 : 4) : 3;
    case 'flip':
      // ① flip: Forgot = Again, Got it = Good, held / ↑ "too easy" = Easy (screens send the grade)
      return clampGrade(o.grade);
    case 'verify':
      return o.known ? 3 : 1;
    case 'speak':
      if (o.score < 60 || o.tones < 0.5) return 1;
      if (o.score < 75 || o.tones < 0.8) return 2;
      if (o.score < 90) return 3;
      return o.tones >= 1 ? 4 : 3;
    case 'choice': {
      if (!o.correct) return 1;
      if (CARD_CHOICE.has(card.kind)) {
        // ③④⑤ (§10): right but > 10 s or ≥ 2 replays → Hard; never Easy
        if (o.ms > CHOICE_SLOW_MS || (o.replays ?? 0) >= 2 || o.slow || o.hint) return 2;
        return 3;
      }
      if (card.kind === 'listen') {
        if ((o.replays ?? 0) >= 2 || o.slow || o.hint) return 2;
        if ((o.replays ?? 0) === 0 && o.ms < 3_000) return 4;
        return 3;
      }
      // cloze (and any other choice): never Easy
      if (o.hint || o.slow || o.ms > 15_000) return 2;
      return 3;
    }
    case 'tone': {
      // ⑥: all right = Good; one wrong of ≥ 2 syllables = Hard; otherwise Again; never Easy. "I don't know" = Again.
      if (o.dontKnow) return 1;
      const { wrong, graded } = toneMistakes(card.word?.tones ?? [], o.picked);
      if (graded === 0) return 3;
      if (wrong === 0) return 3;
      if (wrong === 1 && graded >= 2) return 2;
      return 1;
    }
    case 'build':
      // ⑦: no mistakes = Good; 1 wrong tap = Hard; ≥ 2 wrong taps or gave up = Again; never Easy
      if (!o.correct || o.mistakes >= 2) return 1;
      return o.mistakes === 1 ? 2 : 3;
  }
}

function clampGrade(g: number): Grade {
  return (Math.min(4, Math.max(1, Math.round(g))) as Grade) || 1;
}

/** Peek cap (CONTRACTS §2): a peeked word's next grade is at most Hard. */
export function capForPeek(grade: Grade, peeked: boolean): { grade: Grade; capped: boolean } {
  if (peeked && grade > 2) return { grade: 2, capped: true };
  return { grade, capped: false };
}

/**
 * The `ex` written to the log. The Cards kinds (§10) aren't in `Exercise` (the server only accepts those), so they
 * log as the nearest exercise and keep their own kind in `data.k`. ⑫ read has its own `ex: 'read'`.
 */
export function exerciseFor(kind: Card['kind']): Exercise {
  switch (kind) {
    case 'meaning':
      return 'flip';
    case 'reverse':
    case 'build':
      return 'write';
    case 'listenpick':
    case 'tone':
      return 'listen';
    default:
      return kind;
  }
}

/** "1m", "10m", "5h", "3d", "2mo", "1.5y". */
export function formatInterval(ms: number): string {
  const min = ms / 60_000;
  if (min < 59.5) return `${Math.max(1, Math.round(min))}m`;
  const h = min / 60;
  if (h < 23.5) return `${Math.round(h)}h`;
  const d = h / 24;
  if (d < 29.5) return `${Math.round(d)}d`;
  if (d < 365) return `${Math.max(1, Math.round(d / 30))}mo`;
  const y = d / 365;
  return y < 10 ? `${Math.round(y * 10) / 10}y` : `${Math.round(y)}y`;
}
