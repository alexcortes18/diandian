// ⑫ Read it (CONTRACTS §10): sentence cards made only of words the learner already knows, for reading speed and
// grammar. The sentence filter, sentence rotation, the card builder, and the Read sentences deck (stats and plan).
import { State } from 'ts-fsrs';
import type { ContentPack } from './content';
import { studyDay } from './day';
import { dueCards, intervalsFor, meaningText, orderForReview, REVIEW_CAP, shuffle, type Core } from './session';
import type { CardRec, SrsState } from './srs';
import type { Card, ReadDeckStats, Sentence, Word } from './types';

/** Recog stability (days) before a word gets read cards: in the ladder and in the Read sentences deck. */
export const READ_MIN_S = 3;
/** Sentence length in Han characters (punctuation, digits and Latin letters don't count). */
export const READ_MIN_HAN = 4;
export const READ_MAX_HAN = 20;
/** Other words of the sentence that may still be in learning steps (or marked Don't know). */
export const READ_MAX_LEARNING = 1;
/** Given names that Tatoeba sentences use a lot and the word list doesn't have: read with full pinyin, not counted. */
export const READ_NAMES: ReadonlySet<string> = new Set([
  '湯姆', '瑪麗', '約翰', '史密斯', '比爾', '凱特', '保羅', '喬治', '海倫', '安娜', '傑克', '瑪麗亞', '傑西', '佐藤',
]);
/** Grammar pieces the tokenizer leaves outside the list (孩子們, 喝了些): read as known. */
export const READ_FREE: ReadonlySet<string> = new Set(['們', '些']);

const HAN = /\p{Script=Han}/u;

/* ───────────── pack index: sentences a read card could use ───────────── */

interface ReadSent {
  s: Sentence;
  /** Distinct list words in the sentence (proper nouns left out). */
  ids: string[];
  /** Han characters. */
  han: number;
}

interface ReadIndex {
  all: ReadSent[];
  byWord: Map<string, ReadSent[]>;
}

const indices = new WeakMap<ContentPack, ReadIndex>();

function hanCount(text: string): number {
  let n = 0;
  for (const c of text) if (HAN.test(c)) n++;
  return n;
}

/** Sentences of the right length with an English line and no Han text outside the list (except names and 們/些). */
export function readIndex(pack: ContentPack): ReadIndex {
  let idx = indices.get(pack);
  if (idx) return idx;
  idx = { all: [], byWord: new Map() };
  for (const s of pack.allSentences()) {
    if (!s?.en || !Array.isArray(s.tokens)) continue;
    const han = hanCount(s.hanzi);
    if (han < READ_MIN_HAN || han > READ_MAX_HAN) continue;
    const ids = new Set<string>();
    let ok = true;
    for (const tk of s.tokens) {
      if (tk.w) {
        const w = pack.word(tk.w);
        if (!w) { ok = false; break; }
        if (!w.proper) ids.add(w.id);
      } else if (HAN.test(tk.t) && !READ_NAMES.has(tk.t) && !READ_FREE.has(tk.t)) {
        ok = false; // a word outside the list: the learner can't know it
        break;
      }
    }
    if (!ok || ids.size === 0) continue;
    const rs: ReadSent = { s, ids: [...ids], han };
    idx.all.push(rs);
    for (const id of rs.ids) {
      const list = idx.byWord.get(id);
      if (list) list.push(rs);
      else idx.byWord.set(id, [rs]);
    }
  }
  indices.set(pack, idx);
  return idx;
}

/* ───────────── what the learner knows ───────────── */

export type Familiarity = 'known' | 'learning' | 'unknown';

/** Known = the recog card graduated (Review, placement seeds included); learning = started but in learning steps,
 *  or marked Don't know; unknown = not started (or suspended). */
export function familiarity(srs: SrsState, wordId: string): Familiarity {
  const c = srs.card(wordId, 'recog');
  if (!c || c.suspended || c.fsrs.state === State.New) return 'unknown';
  if (c.fsrs.state !== State.Review || srs.wordsRec.get(wordId)?.mark === 'unknown') return 'learning';
  return 'known';
}

/** Recog card graduated with S ≥ READ_MIN_S. `graded`: also verified when it was a placement seed (only verified
 *  seeds get FSRS reviews; extra reading can use any). */
export function readEligible(srs: SrsState, wordId: string, graded = true): boolean {
  const c = srs.card(wordId, 'recog');
  if (!c || c.suspended || c.fsrs.state !== State.Review || c.fsrs.stability < READ_MIN_S) return false;
  return !graded || !c.seeded || c.verified;
}

/** Learning words in `rs` other than the target, or -1 when a word is unknown. */
function learningCount(srs: SrsState, rs: ReadSent, target: string, fam = (id: string) => familiarity(srs, id)): number {
  let n = 0;
  for (const id of rs.ids) {
    if (id === target) continue;
    const f = fam(id);
    if (f === 'unknown') return -1;
    if (f === 'learning') n++;
  }
  return n;
}

/** True when sentence `s` works as a read card for `target`: the target is in it and every other word is known
 *  (at most READ_MAX_LEARNING still learning); length, names and punctuation as in `readIndex`. */
export function sentenceFits(core: Pick<Core, 'srs' | 'pack'>, s: Sentence, target: string): boolean {
  const rs = readIndex(core.pack).byWord.get(target)?.find((x) => x.s.id === s.id);
  if (!rs) return false;
  const n = learningCount(core.srs, rs, target);
  return n >= 0 && n <= READ_MAX_LEARNING;
}

/* ───────────── per-learner cache (cleared by every new event) ───────────── */

interface ReadCache {
  key: string;
  byWord: Map<string, Sentence[]>;
  deck: { day: string; stats: ReadDeckStats; readable: Set<string> } | null;
}
const caches = new WeakMap<SrsState, ReadCache>();

function cacheOf(core: Pick<Core, 'srs' | 'pack'>): ReadCache {
  const key = `${core.srs.size}|${core.srs.fullReplays}|${core.pack.manifest.version}`;
  let c = caches.get(core.srs);
  if (!c || c.key !== key) {
    c = { key, byWord: new Map(), deck: null };
    caches.set(core.srs, c);
  }
  return c;
}

/**
 * Sentences that work as read cards for `w`, in the order to show them: least recently shown first (never shown
 * first), then fewer learning words, then the word's own listed examples, then a length near 9 characters.
 */
export function readSentences(core: Pick<Core, 'srs' | 'pack'>, w: Word): Sentence[] {
  const cache = cacheOf(core);
  const hit = cache.byWord.get(w.id);
  if (hit) return hit;
  const listed = new Map((w.sentences ?? []).map((id, i) => [id, i]));
  const rows: { s: Sentence; seen: number; learn: number; listed: number; len: number }[] = [];
  for (const rs of readIndex(core.pack).byWord.get(w.id) ?? []) {
    const learn = learningCount(core.srs, rs, w.id);
    if (learn < 0 || learn > READ_MAX_LEARNING) continue;
    rows.push({ s: rs.s, seen: core.srs.readSeen.get(rs.s.id) ?? 0, learn, listed: listed.get(rs.s.id) ?? 99, len: Math.abs(rs.han - 9) });
  }
  rows.sort((a, b) => a.seen - b.seen || a.learn - b.learn || a.listed - b.listed || a.len - b.len || (a.s.id < b.s.id ? -1 : 1));
  const list = rows.map((r) => r.s);
  cache.byWord.set(w.id, list);
  return list;
}

/** ⑫ joins the recog ladder: S ≥ READ_MIN_S, ③ meaning answered right at least once, and a sentence to read. */
export function canReadInLadder(core: Pick<Core, 'srs'> & Partial<Pick<Core, 'pack'>>, w: Word, rec: CardRec | undefined): boolean {
  if (!rec?.meaningOk || !meaningText(w) || !core.pack) return false;
  if (!readEligible(core.srs, w.id)) return false;
  return readSentences(core as Pick<Core, 'srs' | 'pack'>, w).length > 0;
}

/* ───────────── the card ───────────── */

/** ⑫ Read it: the next sentence for `w` (see `readSentences`), or null when none fits (the ladder falls back). */
export function buildRead(core: Core, w: Word, opts: { practice?: boolean } = {}): Card | null {
  const s = readSentences(core, w)[0];
  if (!s) return null;
  const rec = core.srs.card(w.id, 'recog');
  const card: Extract<Card, { kind: 'read' }> = { kind: 'read', cardId: `${w.id}:recog`, word: w, sentence: s, intervals: intervalsFor(core, rec, core.now()) };
  if (opts.practice) card.practice = true;
  return card;
}

/* ───────────── the Read sentences deck ───────────── */

/** Counts for the deck (Cards tab), and the words that have a readable sentence. Cached until the next event. */
export function readDeck(core: Pick<Core, 'srs' | 'pack' | 'now'>): { stats: ReadDeckStats; readable: Set<string> } {
  const now = core.now();
  const cache = cacheOf(core);
  const day = studyDay(now);
  if (cache.deck?.day === day) return cache.deck;
  const fam = new Map<string, Familiarity>();
  const famOf = (id: string) => {
    let f = fam.get(id);
    if (!f) fam.set(id, (f = familiarity(core.srs, id)));
    return f;
  };
  const eligible = new Map<string, boolean>();
  const isTarget = (id: string) => {
    let e = eligible.get(id);
    if (e === undefined) {
      const w = core.pack.word(id);
      eligible.set(id, (e = !!w && !!meaningText(w) && readEligible(core.srs, id, false)));
    }
    return e;
  };
  let sentences = 0;
  const readable = new Set<string>();
  for (const rs of readIndex(core.pack).all) {
    let learning = 0;
    let ok = true;
    const targets: string[] = [];
    for (const id of rs.ids) {
      const f = famOf(id);
      if (f === 'unknown' || (f === 'learning' && ++learning > READ_MAX_LEARNING)) { ok = false; break; }
      if (f === 'known' && isTarget(id)) targets.push(id);
    }
    if (!ok || !targets.length) continue;
    sentences++;
    for (const t of targets) readable.add(t);
  }
  const due = readDue(core, readable);
  const next: string[] = [];
  // (no randomness here: decks() runs while rendering)
  for (const id of [...due.map((c) => c.wordId), ...practiceOrder({ srs: core.srs }, readable, new Set(due.map((c) => c.wordId)))]) {
    if (next.length >= 3) break;
    const hz = core.pack.word(id)?.hanzi;
    if (hz && !next.includes(hz)) next.push(hz);
  }
  const stats: ReadDeckStats = { words: readable.size, fresh: 0, learning: 0, known: readable.size, due: due.length, next, sentences };
  cache.deck = { day, stats, readable };
  return cache.deck;
}

/** Due recog cards (most urgent first) that get a graded read card. */
function readDue(core: Pick<Core, 'srs' | 'pack' | 'now'>, readable: Set<string>): CardRec[] {
  const now = core.now();
  return orderForReview(dueCards(core, now, ['recog']).filter((c) => readable.has(c.wordId) && readEligible(core.srs, c.wordId)), now);
}

/** Extra reading: known words not due, least recently read first (ties in random order). */
function practiceOrder(core: Pick<Core, 'srs'> & Partial<Pick<Core, 'random'>>, readable: Set<string>, exclude: Set<string>): string[] {
  const ids = [...readable].filter((id) => !exclude.has(id)).sort();
  const list = core.random ? shuffle(ids, core.random) : ids;
  return list
    .map((id, i) => ({ id, i, last: core.srs.readLast.get(id) ?? 0 }))
    .sort((a, b) => a.last - b.last || a.i - b.i)
    .map((x) => x.id);
}

/** The Read sentences session: graded read cards for due words first, then extra reading (no schedule change). */
export function readDeckPlan(core: Core, size: number): { wordId: string; type: 'recog'; practice?: boolean }[] {
  const now = core.now();
  const { readable } = readDeck(core);
  const reviewsDone = core.srs.days.get(studyDay(now))?.reviews ?? 0;
  const cap = Math.min(size, Math.max(REVIEW_CAP - reviewsDone, 0) || size);
  const due = readDue(core, readable);
  const queue: { wordId: string; type: 'recog'; practice?: boolean }[] = due.slice(0, cap).map((c) => ({ wordId: c.wordId, type: 'recog' }));
  for (const id of practiceOrder(core, readable, new Set(due.map((c) => c.wordId)))) {
    if (queue.length >= size) break;
    queue.push({ wordId: id, type: 'recog', practice: true });
  }
  return queue;
}
