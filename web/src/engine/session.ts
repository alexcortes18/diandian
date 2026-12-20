// Today plan, unlocks, new-word frontier, sessions and exercise building (CONTRACTS §3).
import { State } from 'ts-fsrs';
import {
  buildCardsCard,
  cardsDueCount,
  cardsUnlocked,
  CARDS_SIZE,
  deckPlan,
  distractorPool,
  ladderKinds,
  type CardKind,
} from './cards';
import type { ContentPack } from './content';
import { buildRead } from './read';
import { dayStartAfter, dayStartOf, nextDayStart, studyDay, weekDays } from './day';
import { formatInterval, previewCard, retrievability, type CardRec, type SrsState } from './srs';
import type {
  Card,
  CardId,
  CardType,
  Deck,
  GradeResult,
  Outcome,
  PlanStep,
  Sentence,
  Session,
  SessionMode,
  SessionSummary,
  Settings,
  StatusResponse,
  TodayPlan,
  Word,
} from './types';

/* ───────────── constants ───────────── */

export const UNLOCK_LISTEN_S = 2;
export const UNLOCK_CLOZE_S = 4;
export const UNLOCK_SPEAK_S = 4;
export const REVIEW_CAP = 100;
export const LEARN_AHEAD_MS = 20 * 60_000;
export const THROTTLE_SOFT = 150;
export const THROTTLE_HARD = 250;
export const THROTTLED_NEW = 5;
export const PRACTICE_CAP = 20;
export const MIXED_CAP = 40;
export const SPEAK_CAP = 30;
export const VERIFY_CAP = 50;
const STEP_MINUTES = { review: 20, new: 15, speaking: 10, talk: 15 } as const;

/** What sessions and plans need from the engine. */
export interface Core {
  readonly srs: SrsState;
  readonly pack: ContentPack;
  now(): number;
  random(): number;
  settings(): Settings;
  status(): StatusResponse | null;
  /** Grades, logs and applies one answer. `ctx.combo`: the session's combo before this answer (logged as
   *  `data.combo` after it, so XP replays the same on every device). */
  answer(card: Card, outcome: Outcome, measuredMs: number | undefined, ctx?: { combo: number }): Promise<AnswerResult>;
  sessionFinished(summary: SessionSummary): void;
}

/** GradeResult plus the fun numbers of this answer (§10). */
export type AnswerResult = GradeResult & { xp: number; combo: number };

/* ───────────── unlocks, burying, due ───────────── */

export function recogStability(srs: SrsState, wordId: string): number {
  const c = srs.card(wordId, 'recog');
  if (!c || c.fsrs.state === State.New) return 0;
  return c.fsrs.stability;
}

/** True when `type` is unlocked for the word (CONTRACTS §3 unlock table). */
export function isUnlocked(core: Pick<Core, 'srs' | 'pack'>, word: Word, type: CardType): boolean {
  const s = recogStability(core.srs, word.id);
  switch (type) {
    case 'recog':
      return true;
    case 'listen':
      return s >= UNLOCK_LISTEN_S;
    case 'cloze':
      return s >= UNLOCK_CLOZE_S && clozeSentences(core.pack, word).length > 0;
    case 'speak':
      return s >= UNLOCK_SPEAK_S;
    case 'tone':
    case 'recall':
      return cardsUnlocked(s, word, type) ?? false;
    default:
      return false; // write: not yet
  }
}

/** Sibling burying: another card type of this word was reviewed this study day. */
export function isBuried(srs: SrsState, wordId: string, type: CardType, now: number): boolean {
  const m = srs.byWord.get(wordId);
  if (!m) return false;
  const start = dayStartOf(now);
  for (const [t, c] of m) if (t !== type && c.lastReviewTs >= start && c.lastReviewTs <= now) return true;
  return false;
}

export function isActive(c: CardRec): boolean {
  return !c.suspended && c.fsrs.state !== State.New;
}

export function isLearning(c: CardRec): boolean {
  return c.fsrs.state === State.Learning || c.fsrs.state === State.Relearning;
}

/** Cards due for review now (learning cards within the learn-ahead window, review cards today). */
export function dueCards(core: Pick<Core, 'srs' | 'pack'>, now: number, types: readonly CardType[]): CardRec[] {
  const end = nextDayStart(now);
  const out: CardRec[] = [];
  for (const c of core.srs.cards.values()) {
    if (!types.includes(c.type) || !isActive(c)) continue;
    const due = c.fsrs.due.getTime();
    if (isLearning(c) ? due > now + LEARN_AHEAD_MS : due >= end) continue;
    const w = core.pack.word(c.wordId);
    if (!w || !isUnlocked(core, w, c.type)) continue;
    if (isBuried(core.srs, c.wordId, c.type, now)) continue;
    out.push(c);
  }
  return out;
}

/** Due-today count used by the plan (all of today, not just the learn-ahead window). */
export function dueTodayCount(core: Pick<Core, 'srs' | 'pack'>, now: number, types: readonly CardType[]): number {
  const end = nextDayStart(now);
  let n = 0;
  for (const c of core.srs.cards.values()) {
    if (!types.includes(c.type) || !isActive(c) || c.fsrs.due.getTime() >= end) continue;
    const w = core.pack.word(c.wordId);
    if (!w || !isUnlocked(core, w, c.type) || isBuried(core.srs, c.wordId, c.type, now)) continue;
    n++;
  }
  return n;
}

/** Order: learning cards first, then lowest retrievability; then interleave types. */
export function orderForReview(cards: CardRec[], now: number): CardRec[] {
  const keyed = cards.map((c) => ({ c, l: isLearning(c) ? 0 : 1, r: retrievability(c.fsrs, now) }));
  keyed.sort((a, b) => a.l - b.l || a.r - b.r || (a.c.id < b.c.id ? -1 : 1));
  return interleave(keyed.map((k) => k.c));
}

/** Greedy reorder so neighbours differ in type (and word) when possible; keeps the order otherwise. */
export function interleave<T extends { type: CardType; wordId: string }>(items: T[]): T[] {
  const rest = items.slice();
  const out: T[] = [];
  while (rest.length) {
    const prev = out[out.length - 1];
    let pick = 0;
    if (prev) {
      const lim = Math.min(rest.length, 6);
      for (let i = 0; i < lim; i++) {
        if (rest[i].type !== prev.type && rest[i].wordId !== prev.wordId) {
          pick = i;
          break;
        }
      }
    }
    out.push(rest.splice(pick, 1)[0]);
  }
  return out;
}

/* ───────────── forecast, new words ───────────── */

/** Cards due on each of the next `days` study days (index 0 = today, including overdue). */
export function forecast(core: Pick<Core, 'srs' | 'pack'>, now: number, days = 7, excludeSince?: number): number[] {
  const bounds: number[] = [];
  for (let i = 0; i <= days; i++) bounds.push(dayStartAfter(now, i));
  const out = new Array<number>(days).fill(0);
  for (const c of core.srs.cards.values()) {
    if (!isActive(c)) continue;
    if (excludeSince !== undefined && c.firstTs >= excludeSince) continue;
    const w = core.pack.word(c.wordId);
    if (!w || !isUnlocked(core, w, c.type)) continue;
    const due = c.fsrs.due.getTime();
    if (due < bounds[1]) out[0]++;
    else
      for (let i = 1; i < days; i++)
        if (due < bounds[i + 1]) {
          out[i]++;
          break;
        }
  }
  return out;
}

export interface NewWordBudget {
  /** Intros still allowed today ("learn it" intros). */
  left: number;
  /** Daily limit after the forecast throttle. */
  limit: number;
  learnedToday: number;
  knownToday: number;
  tomorrow: number;
}

export function newWordBudget(core: Pick<Core, 'srs' | 'pack' | 'settings'>, now: number): NewWordBudget {
  const npd = Math.max(0, Math.floor(core.settings().newPerDay));
  const s = core.srs.days.get(studyDay(now));
  const learnedToday = s?.intros ?? 0;
  const knownToday = s?.introsKnown ?? 0;
  // Tomorrow's load from cards that existed before today, so today's intros don't flip the throttle.
  const tomorrow = forecast(core, now, 2, dayStartOf(now))[1];
  const limit = tomorrow > THROTTLE_HARD ? 0 : tomorrow > THROTTLE_SOFT ? Math.min(npd, THROTTLED_NEW) : npd;
  const left = Math.max(0, Math.min(limit - learnedToday, 3 * npd - learnedToday - knownToday));
  return { left, limit, learnedToday, knownToday, tomorrow };
}

/** Next words to introduce: lowest level, then topic, then list order; skips words already started. */
export function frontier(core: Pick<Core, 'srs' | 'pack'>, n: number, skip?: Set<string>): Word[] {
  const out: Word[] = [];
  if (n <= 0) return out;
  const seen = new Set<string>();
  const take = (id: string): boolean => {
    if (seen.has(id) || skip?.has(id)) return false;
    seen.add(id);
    const c = core.srs.card(id, 'recog');
    if (c && (c.fsrs.state !== State.New || c.suspended)) return false;
    const w = core.pack.word(id);
    if (!w) return false;
    out.push(w);
    return out.length >= n;
  };
  // Don't know marks first (CONTRACTS §8), most recent mark first.
  for (const id of markedUnknown(core.srs)) if (take(id)) return out;
  for (const id of core.pack.frontierOrder) if (take(id)) return out;
  return out;
}

/** Words whose latest mark is Don't know, most recent mark first. */
export function markedUnknown(srs: SrsState): string[] {
  const list: { id: string; ts: number }[] = [];
  for (const [id, w] of srs.wordsRec) if (w.mark === 'unknown') list.push({ id, ts: w.markTs });
  list.sort((a, b) => b.ts - a.ts || (a.id < b.id ? -1 : 1));
  return list.map((x) => x.id);
}

/** Words introduced this study day, still in learning steps, not yet spoken today. */
export function todaysLearningWords(core: Pick<Core, 'srs' | 'pack'>, now: number): string[] {
  const start = dayStartOf(now);
  const out: string[] = [];
  for (const c of core.srs.cards.values()) {
    if (c.type !== 'recog' || c.suspended || c.firstTs < start || !isLearning(c)) continue;
    const spoken = core.srs.card(c.wordId, 'speak');
    if (spoken && spoken.lastReviewTs >= start) continue; // already said today
    if (core.pack.word(c.wordId)) out.push(c.wordId);
  }
  return out;
}

/* ───────────── today plan ───────────── */

const REVIEW_TYPES: readonly CardType[] = ['recog', 'listen', 'cloze'];

/** A day counts as studied with at least one answer or one finished chat. */
export function studied(s: { answers: number; talks: number } | undefined): boolean {
  return !!s && (s.answers > 0 || s.talks > 0);
}

/** §12 Talk and Speaking need an account allowed to use them (`account.ai`, the admin turns it on).
 *  No account known (offline, or an older server) → not blocked here; the server decides. */
export function aiAllowed(core: Pick<Core, 'status' | 'settings'>): boolean {
  const account = core.status()?.account ?? core.settings().account;
  return !account || account.ai !== false;
}

export function buildPlan(core: Core): TodayPlan {
  const now = core.now();
  const day = studyDay(now);
  const settings = core.settings();
  const status = core.status();
  const stat = core.srs.days.get(day);
  const scale = settings.dailyMinutes > 0 ? settings.dailyMinutes / 60 : 1;

  // Review opens the Cards session: due cards of every Cards type + today's newly unlocked cards (§10).
  const dueNow = cardsDueCount(core, now);
  const reviewsDone = stat?.reviews ?? 0;
  const reviewTotal = reviewsDone + Math.min(dueNow, Math.max(0, REVIEW_CAP - reviewsDone));

  const budget = newWordBudget(core, now);
  const newLeft = Math.min(budget.left, frontier(core, budget.left).length);

  const speakDue = dueTodayCount(core, now, ['speak']);
  const aiOk = aiAllowed(core);
  const speechOk = !!status?.configured.speech && aiOk;
  const speakTotal = Math.min(SPEAK_CAP, (stat?.speak ?? 0) + speakDue + todaysLearningWords(core, now).length);

  const talkOk = !!status?.configured.talk && settings.aiEnabled && !status?.budget?.blocked && aiOk;
  const noToken = !settings.token;

  const steps: PlanStep[] = [
    {
      id: 'review',
      title: 'Review',
      minutes: Math.round(STEP_MINUTES.review * scale),
      total: reviewTotal,
      done: Math.min(reviewsDone, reviewTotal),
      status: 'later',
      available: true,
      note: dueNow > 0 ? `${dueNow} due` : 'All caught up',
    },
    {
      id: 'new',
      title: 'New words',
      minutes: Math.round(STEP_MINUTES.new * scale),
      total: budget.learnedToday + newLeft,
      done: budget.learnedToday,
      status: 'later',
      available: true,
      note:
        newLeft > 0
          ? `${newLeft} new`
          : budget.limit === 0 && budget.learnedToday === 0
            ? `Paused: ${budget.tomorrow} due tomorrow`
            : 'Done for today',
    },
    {
      id: 'speaking',
      title: 'Speaking',
      minutes: Math.round(STEP_MINUTES.speaking * scale),
      total: speakTotal,
      done: Math.min(stat?.speak ?? 0, speakTotal),
      status: 'later',
      available: speechOk,
      note: speechOk ? `${speakTotal} to say` : noToken ? 'Needs sign-in' : !aiOk ? 'Ask the admin to turn it on' : 'Needs speech key',
    },
    {
      id: 'talk',
      title: 'Talk',
      minutes: Math.round(STEP_MINUTES.talk * scale),
      total: 1,
      done: Math.min(1, stat?.talks ?? 0),
      status: 'later',
      available: talkOk,
      note: talkOk
        ? '1 chat'
        : !settings.aiEnabled
          ? 'AI is off'
          : noToken
            ? 'Needs sign-in'
            : !aiOk
              ? 'Ask the admin to turn it on'
              : status?.budget?.blocked
                ? 'Monthly AI budget reached'
                : 'Needs AI key',
    },
  ];
  let nowSet = false;
  for (const s of steps) {
    const finished = s.total === 0 ? s.id === 'review' || s.id === 'new' : s.done >= s.total;
    if (finished) s.status = 'done';
    else if (s.available && !nowSet) {
      s.status = 'now';
      nowSet = true;
    }
  }

  return {
    day,
    steps,
    minutesPlanned: settings.dailyMinutes,
    minutesDone: Math.round((stat?.ms ?? 0) / 60_000),
    week: weekDays(now).map((d) => studied(core.srs.days.get(d))),
    due: dueNow,
    newLeft,
  };
}

/* ───────────── exercise building ───────────── */

export function spellings(w: Word): string[] {
  return [w.hanzi, ...(w.forms ?? [])];
}

/** Sentences of the word where it appears as a token (blankable). */
export function clozeSentences(pack: ContentPack, w: Word): { s: Sentence; blank: number }[] {
  const out: { s: Sentence; blank: number }[] = [];
  const sp = spellings(w);
  for (const s of pack.sentencesOf(w)) {
    const i = s.tokens.findIndex((t) => t.w === w.id || (!t.w && sp.includes(t.t)));
    if (i >= 0) out.push({ s, blank: i });
  }
  return out;
}

export function meaningSet(w: Word): Set<string> {
  return new Set((w.meanings ?? []).map((m) => m.trim().toLowerCase()));
}

export function overlaps(a: Set<string>, b: Set<string>): boolean {
  for (const x of a) if (b.has(x)) return true;
  return false;
}

/** English text shown for a word in listening options. */
export function meaningText(w: Word): string {
  return (w.meanings ?? []).slice(0, 2).join(', ');
}

export function posFamily(pos: string): string {
  const p = (pos ?? '').split('/')[0];
  if (p.startsWith('V')) return 'V';
  return p;
}

export function shuffle<T>(arr: T[], rnd: () => number): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Up to `n` distractor words for `target`: level ±1 (widening if needed), same part of speech where
 * possible, words the learner has met preferred, never a meaning shared with the target or with each other.
 */
export function pickDistractors(
  core: Pick<Core, 'srs' | 'pack' | 'random'>,
  target: Word,
  n: number,
  exclude: Set<string> = new Set(),
  opts: { avoidSameTopic?: boolean; /** Candidate words (default: the whole list). */ pool?: readonly Word[] } = {},
): Word[] {
  const tMeanings = meaningSet(target);
  const tFam = posFamily(target.pos);
  const tLen = [...target.hanzi].length;
  const tSp = new Set(spellings(target));
  const score = (w: Word): number => {
    let s = 0;
    if (w.pos === target.pos) s += 2;
    else if (posFamily(w.pos) === tFam) s += 1.2;
    const c = core.srs.card(w.id, 'recog');
    if (c && c.fsrs.state !== State.New) s += 1.5;
    if ([...w.hanzi].length === tLen) s += 0.5;
    if (opts.avoidSameTopic && w.topic && w.topic === target.topic && posFamily(w.pos) === tFam) s -= 1.5;
    s -= Math.abs(w.level - target.level) * 0.3;
    return s + core.random() * 1.0;
  };
  const eligible = (w: Word, wide: boolean): boolean =>
    w.id !== target.id &&
    (wide || Math.abs(w.level - target.level) <= 1) &&
    (w.meanings?.length ?? 0) > 0 &&
    !w.proper &&
    !exclude.has(w.id) &&
    !spellings(w).some((x) => tSp.has(x) || exclude.has(x)) &&
    !overlaps(meaningSet(w), tMeanings);

  const picked: Word[] = [];
  const pickedMeanings: Set<string>[] = [];
  const pickedText = new Set<string>([meaningText(target).toLowerCase()]);
  for (const wide of [false, true]) {
    if (picked.length >= n) break;
    const cands = (opts.pool ?? core.pack.wordList)
      .filter((w) => eligible(w, wide) && !picked.includes(w))
      .map((w) => ({ w, s: score(w) }))
      .sort((a, b) => b.s - a.s);
    for (const { w } of cands) {
      if (picked.length >= n) break;
      const ms = meaningSet(w);
      const text = meaningText(w).toLowerCase();
      if (pickedText.has(text) || pickedMeanings.some((p) => overlaps(p, ms))) continue;
      if (picked.some((p) => p.hanzi === w.hanzi)) continue;
      picked.push(w);
      pickedMeanings.push(ms);
      pickedText.add(text);
    }
  }
  return picked;
}

function pickSentence<T>(list: T[], rec: CardRec | undefined): T | undefined {
  if (list.length === 0) return undefined;
  return list[(rec?.fsrs.reps ?? 0) % list.length];
}

export function buildIntro(core: Core, w: Word): Card {
  return { kind: 'intro', cardId: `${w.id}:recog`, word: w, sentence: core.pack.sentencesOf(w)[0] };
}

export function intervalsFor(core: Core, rec: CardRec | undefined, now: number): Record<1 | 2 | 3 | 4, string> {
  const p = previewCard(rec?.fsrs, now);
  const peeked = !!rec && !!core.srs.wordsRec.get(rec.wordId)?.peekedSinceReview;
  const fmt = (g: 1 | 2 | 3 | 4) => formatInterval(p[peeked && g > 2 ? 2 : g].due.getTime() - now);
  return { 1: fmt(1), 2: fmt(2), 3: fmt(3), 4: fmt(4) };
}

export function buildFlip(core: Core, w: Word, rec: CardRec | undefined, now: number): Card {
  return {
    kind: 'flip',
    cardId: `${w.id}:recog`,
    word: w,
    sentence: pickSentence(core.pack.sentencesOf(w), rec),
    isNew: !rec || rec.fsrs.state === State.New || rec.fsrs.reps <= 1,
    intervals: intervalsFor(core, rec, now),
  };
}

export function buildCloze(core: Core, w: Word, rec: CardRec | undefined): Card | null {
  const list = clozeSentences(core.pack, w);
  const choice = pickSentence(list, rec);
  if (!choice) return null;
  const exclude = new Set<string>();
  for (const t of choice.s.tokens) {
    if (t.w) exclude.add(t.w);
    exclude.add(t.t);
  }
  let distractors = pickDistractors(core, w, 3, exclude, { avoidSameTopic: true, pool: distractorPool(core, w) });
  if (distractors.length < 3) distractors = pickDistractors(core, w, 3, exclude, { avoidSameTopic: true });
  if (distractors.length < 3) return null;
  return {
    kind: 'cloze',
    cardId: `${w.id}:cloze`,
    word: w,
    sentence: choice.s,
    blank: choice.blank,
    options: shuffle([w, ...distractors], core.random),
  };
}

/** Sentence distractors for sentence listening: level ±1, without the word, distinct English. */
function sentenceDistractors(core: Core, w: Word, target: Sentence, n: number): string[] {
  const sp = new Set(spellings(w));
  const seen = new Set([target.en.trim().toLowerCase()]);
  const cands: { en: string; s: number }[] = [];
  for (const s of core.pack.allSentences()) {
    if (s.id === target.id || Math.abs(s.level - target.level) > 1 || !s.en) continue;
    if (s.tokens.some((t) => t.w === w.id || sp.has(t.t))) continue;
    const key = s.en.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cands.push({ en: s.en, s: -Math.abs(s.tokens.length - target.tokens.length) * 0.2 + core.random() });
  }
  cands.sort((a, b) => b.s - a.s);
  return cands.slice(0, n).map((c) => c.en);
}

export function buildListen(core: Core, w: Word, rec: CardRec | undefined): Card | null {
  const reps = rec?.fsrs.reps ?? 0;
  // Word first; once the card has been seen twice, alternate with a sentence when one exists.
  if (reps >= 2 && reps % 2 === 0) {
    const s = pickSentence(core.pack.sentencesOf(w), rec);
    if (s?.en) {
      const d = sentenceDistractors(core, w, s, 3);
      if (d.length === 3) {
        const opts = shuffle([s.en, ...d], core.random);
        return {
          kind: 'listen',
          cardId: `${w.id}:listen`,
          word: w,
          sentence: s,
          audioUrl: core.pack.audioUrl(s),
          options: opts,
          answer: opts.indexOf(s.en),
        };
      }
    }
  }
  if (!meaningText(w)) return null;
  let d = pickDistractors(core, w, 3, undefined, { pool: distractorPool(core, w) }).map(meaningText);
  if (d.length < 3) d = pickDistractors(core, w, 3).map(meaningText);
  if (d.length < 3) return null;
  const opts = shuffle([meaningText(w), ...d], core.random);
  return {
    kind: 'listen',
    cardId: `${w.id}:listen`,
    word: w,
    audioUrl: core.pack.audioUrl(w),
    options: opts,
    answer: opts.indexOf(meaningText(w)),
  };
}

function buildSpeak(core: Core, w: Word, rec: CardRec | undefined): Card {
  const reps = rec?.fsrs.reps ?? 0;
  const sents = core.pack.sentencesOf(w).filter((s) => [...s.hanzi].length <= 14);
  const s = reps % 2 === 1 ? pickSentence(sents, rec) : undefined;
  return { kind: 'speak', cardId: `${w.id}:speak`, word: w, sentence: s, target: s ? s.hanzi : w.hanzi };
}

/** Builds the screen card for (word, type). `allowIntro`: a new recog card becomes an intro. */
export function buildCard(core: Core, wordId: string, type: CardType, allowIntro: boolean): Card | null {
  const w = core.pack.word(wordId);
  if (!w) return null;
  const rec = core.srs.card(wordId, type);
  const now = core.now();
  switch (type) {
    case 'recog':
      if (!rec || rec.fsrs.state === State.New) return allowIntro ? buildIntro(core, w) : null;
      if (rec.seeded && !rec.verified) return { kind: 'verify', cardId: rec.id, word: w };
      return buildFlip(core, w, rec, now);
    case 'listen':
      if (rec?.seeded && !rec.verified) return { kind: 'verify', cardId: rec.id, word: w };
      return buildListen(core, w, rec);
    case 'cloze':
      if (rec?.seeded && !rec.verified) return { kind: 'verify', cardId: rec.id, word: w };
      return buildCloze(core, w, rec);
    case 'speak':
      return buildSpeak(core, w, rec);
    default:
      return null;
  }
}

/* ───────────── sessions ───────────── */

interface QItem {
  wordId: string;
  type: CardType;
  /** ⑫ extra reading: shown as a practice read card (no schedule change, burying doesn't apply). */
  practice?: boolean;
}

export interface SessionOptions {
  /** Words practised although buried (speaking: today's learning words). */
  ignoreBurying?: Set<string>;
  /** Cards session (§10): ladder kinds, variety, lazy intros from `fresh`. */
  cards?: {
    fresh: (n: number, skip: Set<string>) => Word[];
    freshMax: number;
    introEvery: number;
    /** Practice decks (red/level/topic) may introduce words beyond today's newPerDay (Alex: "cards, cards, learn"). */
    ignoreDailyNew?: boolean;
    /** Show every card as this kind (⑫ Read sentences deck); items that can't be built are skipped. */
    only?: 'read';
  };
}

/** How many queue items the Cards session looks ahead to avoid the same kind twice in a row. */
const VARIETY_LOOKAHEAD = 6;

let sessionCounter = 0;

export class SessionImpl implements Session {
  readonly id: string;
  readonly mode: SessionMode;
  private readonly core: Core;
  private queue: QItem[];
  /** Cards in learning steps waiting to come back in this session. */
  private learning: { wordId: string; type: CardType; due: number }[] = [];
  private served: { card: Card; at: number; fromLearning: boolean } | null = null;
  private introduced = new Set<string>();
  private finished = false;
  private stats = {
    answered: 0,
    correct: 0,
    newWords: 0,
    faded: [] as string[],
    ms: 0,
    again: [] as string[],
    xp: 0,
    combo: 0,
    bestCombo: 0,
  };
  /** Words practised in speaking mode although buried (today's learning words). */
  private readonly ignoreBurying: Set<string>;
  private readonly cards: SessionOptions['cards'] | null;
  /** Kind of the last served card (Cards variety). */
  private lastKind: CardKind | null = null;
  /** Cards served since the last intro (Cards intro pacing). */
  private sinceIntro = 0;

  constructor(core: Core, mode: SessionMode, queue: QItem[], opts: SessionOptions | Set<string> = {}) {
    const o: SessionOptions = opts instanceof Set ? { ignoreBurying: opts } : opts;
    this.core = core;
    this.mode = mode;
    this.queue = queue;
    this.ignoreBurying = o.ignoreBurying ?? new Set();
    this.cards = o.cards ?? null;
    this.id = `${core.now().toString(36)}-${(++sessionCounter).toString(36)}`;
  }

  private newLeftCache: { key: string; value: number } | null = null;
  private budgetCache: { key: string; value: NewWordBudget } | null = null;

  /** Intros still allowed in this session (cached until the log, the day or the intro set changes). */
  private newLeft(): number {
    if (this.mode !== 'new' && !this.cards) return 0;
    const now = this.core.now();
    const key = `${this.core.srs.size}|${studyDay(now)}|${this.introduced.size}|${this.core.settings().newPerDay}`;
    if (this.newLeftCache?.key === key) return this.newLeftCache.value;
    const bKey = `${this.core.srs.size}|${studyDay(now)}|${this.core.settings().newPerDay}`;
    if (this.budgetCache?.key !== bKey) this.budgetCache = { key: bKey, value: newWordBudget(this.core, now) };
    const b = this.budgetCache.value;
    let value: number;
    if (this.cards) {
      const left = this.cards.ignoreDailyNew ? Number.POSITIVE_INFINITY : b.left;
      const n = Math.max(0, Math.min(left, this.cards.freshMax - this.introduced.size));
      value = Math.min(n, this.cards.fresh(n, this.introduced).length);
    } else value = Math.min(b.left, frontier(this.core, b.left, this.introduced).length);
    this.newLeftCache = { key, value };
    return value;
  }

  total(): number {
    return this.stats.answered + this.queue.length + this.learning.length + this.newLeft() + (this.served ? 1 : 0);
  }

  done(): number {
    return this.stats.answered;
  }

  private usable(item: QItem, now: number): boolean {
    const rec = this.core.srs.card(item.wordId, item.type);
    if (rec?.suspended) return false;
    if (item.practice) return true; // extra reading reviews nothing, so burying doesn't apply
    if (!this.ignoreBurying.has(item.wordId) && isBuried(this.core.srs, item.wordId, item.type, now)) return false;
    return true;
  }

  /** Builds the Cards-session card for an item: the ladder, or the deck's only kind (⑫ read). */
  private buildItem(item: QItem, allowIntro: boolean, avoid: CardKind | null): Card | null {
    if (this.cards?.only === 'read') {
      const w = this.core.pack.word(item.wordId);
      return w && item.type === 'recog' ? buildRead(this.core, w, { practice: item.practice }) : null;
    }
    return buildCardsCard(this.core, item.wordId, item.type, allowIntro, avoid);
  }

  async next(): Promise<Card | null> {
    if (this.finished) return null;
    if (this.served) return this.served.card;
    const now = this.core.now();
    const serve = (card: Card, fromLearning: boolean): Card => {
      this.served = { card, at: now, fromLearning };
      if (card.kind === 'intro') this.sinceIntro = 0;
      else this.sinceIntro++;
      this.lastKind = card.kind;
      return card;
    };
    if (this.cards) return this.nextCards(now, serve);

    // 1. learning steps that are due now
    this.learning.sort((a, b) => a.due - b.due);
    if (this.learning.length && this.learning[0].due <= now) {
      const l = this.learning.shift()!;
      const card = buildCard(this.core, l.wordId, l.type, false);
      if (card) return serve(card, true);
    }
    // 2. planned queue
    while (this.queue.length) {
      const item = this.queue.shift()!;
      if (!this.usable(item, now)) continue;
      const card = buildCard(this.core, item.wordId, item.type, this.mode === 'new');
      if (card) return serve(card, false);
    }
    // 3. new words (lazy: "I know it" does not use up the daily budget)
    if (this.mode === 'new' && this.newLeft() > 0) {
      const w = frontier(this.core, 1, this.introduced)[0];
      if (w) {
        this.introduced.add(w.id);
        return serve(buildIntro(this.core, w), false);
      }
    }
    // 4. learning steps within the learn-ahead window
    while (this.learning.length) {
      const l = this.learning[0];
      if (l.due > now + LEARN_AHEAD_MS) break;
      this.learning.shift();
      const card = buildCard(this.core, l.wordId, l.type, false);
      if (card) return serve(card, true);
    }
    return null;
  }

  /** Cards session: learning steps due now, then the queue, with intros paced in; never the same kind twice in a
   *  row when another card could go next. */
  private nextCards(now: number, serve: (card: Card, fromLearning: boolean) => Card): Card | null {
    const cards = this.cards!;
    const avoid = this.lastKind;
    const intro = (): Card | null => {
      if (this.newLeft() <= 0) return null;
      const w = cards.fresh(1, this.introduced)[0];
      if (!w) return null;
      this.introduced.add(w.id);
      return serve(buildIntro(this.core, w), false);
    };
    const kindsOf = (item: QItem): CardKind[] => {
      const w = this.core.pack.word(item.wordId);
      if (!w) return [];
      if (cards.only) return [cards.only];
      return ladderKinds(this.core, w, item.type, true).map((k) => k.kind);
    };

    // candidates: learning steps due now (first), then the next few usable queue items
    this.learning.sort((a, b) => a.due - b.due);
    type Cand = { item: QItem; from: 'learning' | 'queue' };
    const cands: Cand[] = [];
    for (const l of this.learning) {
      if (l.due > now) break;
      cands.push({ item: l, from: 'learning' });
    }
    for (let i = 0; i < this.queue.length && cands.filter((c) => c.from === 'queue').length < VARIETY_LOOKAHEAD; ) {
      const item = this.queue[i];
      if (!this.usable(item, now)) {
        this.queue.splice(i, 1);
        continue;
      }
      cands.push({ item, from: 'queue' });
      i++;
    }

    // pace intros: one after every `introEvery` cards (or when nothing else is left)
    if (cands.length === 0 || (cards.introEvery > 0 && this.sinceIntro >= cards.introEvery && avoid !== 'intro')) {
      const c = intro();
      if (c) return c;
    }

    const remove = (c: Cand) => {
      const list: QItem[] = c.from === 'learning' ? this.learning : this.queue;
      const i = list.indexOf(c.item as never);
      if (i >= 0) list.splice(i, 1);
    };
    const tryBuild = (c: Cand, avoidKind: CardKind | null): Card | null => {
      const card = this.buildItem(c.item, c.from === 'queue', avoidKind);
      remove(c);
      return card ? serve(card, c.from === 'learning') : null;
    };
    // 1. a candidate that can be shown as a different kind than the last card
    for (const c of cands) {
      const kinds = kindsOf(c.item);
      if (!kinds.length) {
        remove(c);
        continue;
      }
      if (avoid && kinds.every((k) => k === avoid)) continue;
      const card = tryBuild(c, avoid);
      if (card) return card;
    }
    // 2. no choice: the first candidate that builds
    for (const c of cands) {
      if (!(c.from === 'learning' ? this.learning : this.queue).includes(c.item as never)) continue;
      const card = tryBuild(c, avoid);
      if (card) return card;
    }
    // 3. intros, then learning steps within the learn-ahead window
    const c = intro();
    if (c) return c;
    while (this.learning.length) {
      const l = this.learning[0];
      if (l.due > now + LEARN_AHEAD_MS) break;
      this.learning.shift();
      const card = this.buildItem(l, false, avoid);
      if (card) return serve(card, true);
    }
    // queue items left behind by the lookahead
    while (this.queue.length) {
      const item = this.queue.shift()!;
      if (!this.usable(item, now)) continue;
      const card = this.buildItem(item, true, avoid);
      if (card) return serve(card, false);
    }
    return null;
  }

  /** Last answered card object and its (pending) result: a second answer() for the same card returns it. */
  private lastAnswer: { card: Card; result: Promise<GradeResult> } | null = null;

  async answer(card: Card, outcome: Outcome): Promise<GradeResult> {
    if (this.lastAnswer?.card === card) return this.lastAnswer.result;
    const pending = this.answerOnce(card, outcome);
    this.lastAnswer = { card, result: pending };
    return pending;
  }

  private async answerOnce(card: Card, outcome: Outcome): Promise<GradeResult> {
    const now = this.core.now();
    const served = this.served && this.served.card.cardId === card.cardId ? this.served : null;
    const measured = served ? Math.min(Math.max(0, now - served.at), 60_000) : undefined;
    if (served) this.served = null;
    const result = await this.core.answer(card, outcome, measured, { combo: this.stats.combo });
    const wordId = card.word.id;
    this.stats.xp += result.xp;
    this.stats.combo = result.combo;
    if (result.combo > this.stats.bestCombo) this.stats.bestCombo = result.combo;
    if (card.kind === 'intro') {
      this.introduced.add(wordId);
      this.stats.newWords++;
    }
    this.stats.answered++;
    if (result.grade >= 3) this.stats.correct++;
    if (result.grade === 1 && !this.stats.again.includes(wordId)) this.stats.again.push(wordId);
    if (result.faded && !this.stats.faded.includes(wordId)) this.stats.faded.push(wordId);
    this.stats.ms += Math.min(
      'ms' in outcome && typeof outcome.ms === 'number' ? outcome.ms : (measured ?? 0),
      60_000,
    );
    if (result.again) {
      const type = card.cardId.slice(card.cardId.lastIndexOf(':') + 1) as CardType;
      this.learning = this.learning.filter((l) => !(l.wordId === wordId && l.type === type));
      this.learning.push({ wordId, type, due: result.due });
    }
    return result;
  }

  skip(card: Card): void {
    if (this.served && this.served.card.cardId === card.cardId) this.served = null;
  }

  finish(): SessionSummary {
    const summary: SessionSummary = {
      mode: this.mode,
      answered: this.stats.answered,
      correct: this.stats.correct,
      newWords: this.stats.newWords,
      faded: this.stats.faded.slice(),
      minutes: Math.round(this.stats.ms / 60_000),
      hardest: this.stats.again.slice(0, 5),
      xp: this.stats.xp,
      bestCombo: this.stats.bestCombo,
    };
    if (!this.finished) {
      this.finished = true;
      this.core.sessionFinished(summary);
    }
    return summary;
  }
}

/** Builds a session for a mode. */
export function createSession(core: Core, mode: SessionMode, opts: { deck?: Deck; size?: number } = {}): SessionImpl {
  const now = core.now();
  const status = core.status();
  const speech = !!status?.configured.speech && aiAllowed(core);
  const items = (cards: CardRec[]): QItem[] => cards.map((c) => ({ wordId: c.wordId, type: c.type }));

  switch (mode) {
    case 'review': {
      const done = core.srs.days.get(studyDay(now))?.reviews ?? 0;
      const cap = Math.max(REVIEW_CAP - done, 0) || REVIEW_CAP; // after the cap, allow another round on request
      const due = orderForReview(dueCards(core, now, REVIEW_TYPES), now).slice(0, cap);
      return new SessionImpl(core, mode, items(due));
    }
    case 'new':
      return new SessionImpl(core, mode, []);
    case 'mixed': {
      const types: CardType[] = speech ? ['recog', 'listen', 'cloze', 'speak'] : ['recog', 'listen', 'cloze'];
      const due = orderForReview(dueCards(core, now, types), now);
      const q = items(due);
      if (q.length < MIXED_CAP) q.push(...practiceTopUp(core, now, ['listen', 'cloze'], MIXED_CAP - q.length, q));
      return new SessionImpl(core, mode, interleave(q).slice(0, MIXED_CAP));
    }
    case 'cloze':
    case 'listening': {
      const type: CardType = mode === 'cloze' ? 'cloze' : 'listen';
      const q = items(orderForReview(dueCards(core, now, [type]), now)).slice(0, PRACTICE_CAP);
      if (q.length < PRACTICE_CAP) q.push(...practiceTopUp(core, now, [type], PRACTICE_CAP - q.length, q));
      return new SessionImpl(core, mode, q);
    }
    case 'speaking': {
      const q = items(orderForReview(dueCards(core, now, ['speak']), now));
      const seen = new Set(q.map((i) => i.wordId));
      // newly unlocked speak cards
      for (const w of unlockedWithoutCard(core, now, 'speak')) {
        if (q.length >= SPEAK_CAP) break;
        if (!seen.has(w)) {
          q.push({ wordId: w, type: 'speak' });
          seen.add(w);
        }
      }
      // today's learning words (practised although their siblings were reviewed today)
      const today = todaysLearningWords(core, now).filter((w) => !seen.has(w));
      for (const w of today) if (q.length < SPEAK_CAP) q.push({ wordId: w, type: 'speak' });
      return new SessionImpl(core, mode, q.slice(0, SPEAK_CAP), new Set(today));
    }
    case 'cards': {
      const size = opts.size !== undefined && Number.isFinite(opts.size) && opts.size > 0 ? Math.floor(opts.size) : CARDS_SIZE;
      const plan = deckPlan(core, opts.deck ?? { kind: 'today' }, size);
      return new SessionImpl(core, mode, plan.queue, {
        cards: { fresh: plan.fresh, freshMax: plan.freshMax, introEvery: plan.introEvery, ignoreDailyNew: (opts.deck?.kind ?? 'today') !== 'today', only: plan.only },
      });
    }
    case 'verify': {
      const list = [...core.srs.cards.values()]
        .filter((c) => c.seeded && !c.verified && !c.suspended && c.fsrs.state !== State.New)
        .sort((a, b) => a.fsrs.due.getTime() - b.fsrs.due.getTime())
        .slice(0, VERIFY_CAP);
      return new SessionImpl(core, mode, items(list));
    }
  }
  throw new Error(`unknown session mode: ${String(mode)}`);
}

/** Unlocked words that don't have a card of `type` yet, in frontier order. */
function unlockedWithoutCard(core: Core, now: number, type: CardType): string[] {
  const out: string[] = [];
  for (const id of core.pack.frontierOrder) {
    const rec = core.srs.card(id, 'recog');
    if (!rec || rec.fsrs.state === State.New || rec.suspended) continue;
    if (core.srs.card(id, type)) continue;
    const w = core.pack.word(id)!;
    if (!isUnlocked(core, w, type) || isBuried(core.srs, id, type, now)) continue;
    out.push(id);
  }
  return out;
}

/**
 * Practice top-up when few cards are due: first newly unlocked cards, then (learner's choice in
 * Practice) words already introduced, weakest first, even before the unlock threshold.
 */
function practiceTopUp(core: Core, now: number, types: CardType[], n: number, have: QItem[]): QItem[] {
  const out: QItem[] = [];
  const key = (i: QItem) => `${i.wordId}:${i.type}`;
  const taken = new Set(have.map(key));
  const push = (i: QItem): boolean => {
    if (out.length >= n || taken.has(key(i))) return false;
    taken.add(key(i));
    out.push(i);
    return true;
  };
  for (const type of types) for (const w of unlockedWithoutCard(core, now, type)) push({ wordId: w, type });
  if (out.length >= n) return out;
  const intro: { wordId: string; r: number }[] = [];
  for (const c of core.srs.cards.values()) {
    if (c.type !== 'recog' || c.suspended || c.fsrs.state === State.New) continue;
    intro.push({ wordId: c.wordId, r: retrievability(c.fsrs, now) });
  }
  intro.sort((a, b) => a.r - b.r);
  for (const { wordId } of intro) {
    const w = core.pack.word(wordId);
    if (!w) continue;
    for (const type of types) {
      const rec = core.srs.card(wordId, type);
      if (rec?.suspended) continue;
      if (isBuried(core.srs, wordId, type, now)) continue;
      if (type === 'cloze' && clozeSentences(core.pack, w).length === 0) continue;
      push({ wordId, type });
    }
    if (out.length >= n) break;
  }
  return out;
}

export type { CardId };
