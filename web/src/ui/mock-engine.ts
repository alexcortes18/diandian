// In-memory Engine on the 15-word fixture pack, so every screen works in `npm run dev` before the real
// engine (src/engine, agent B) is wired in. Believable, not exact: a simplified scheduler stands in for FSRS.
import type {
  Card, CardId, CardType, CharInfo, Deck, DeckOverview, Engine, FunStats, Grade, GradeResult, LevelIndex, Manifest, MatchRound, Outcome, PlacementResult,
  Progress, Sentence, Session, SessionMode, SessionSummary, Settings, Support, SyncResult, TodayPlan, Token, Tone, Word, WordState,
} from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { fixtureChars, fixtureManifest, fixtureSentences, fixtureWords } from '../fixtures/pack';
import { shortInterval, stripTones } from './format';
import { createMockPlacement } from './mock-placement';
import { skillLevelsOf } from '../engine/cefr';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
type CState = 'new' | 'learning' | 'review' | 'relearning';
interface MCard { id: CardId; wordId: string; type: CardType; state: CState; due: number; S: number; last: number; suspended: boolean; reps: number }
interface Answered { ts: number; ms: number; mode: SessionMode; type: CardType; grade: Grade; intro: boolean; wordId: string; xp: number; combo: number }
/** A Cards queue item. `practice`: ⑫ extra reading (no schedule change). */
interface QItem { id: CardId; intro: boolean; practice?: boolean }

export interface MockOptions {
  now?: () => number;
  /** Seed believable history (default true). */
  seed?: boolean;
  /** Keep settings in localStorage (default true in the browser). */
  persist?: boolean;
  /** Latency of async calls in ms (default 120). */
  latency?: number;
  words?: Word[];
  sentences?: Sentence[];
  manifest?: Manifest;
  chars?: CharInfo[];
  /** Level test includes the Speaking section (default: when signed in with an account that may use Talk & Speaking). */
  speech?: boolean;
  /** A finished level test to start with (default none). */
  placement?: PlacementResult | null;
  /** Finished level tests to start with, oldest first (default: `placement` alone). */
  history?: PlacementResult[];
  /** Dev preview of My words (#/words): also start this many more words across the pack (mostly known at various
   *  strengths, some learning, a few marked Don't know). Default 0. */
  wallSeed?: number;
}

const DEFAULT_SETTINGS: Settings = {
  readingMode: 'auto', script: 'pinyin', newPerDay: 20, dailyMinutes: 60, writing: false, aiEnabled: true,
  audioRate: 1, accessCode: null, token: null, account: null, dailyCards: 50, onboarded: false, name: 'Alex', wordColors: true, theme: 'paper',
};
const SETTINGS_KEY = 'diandian.mock.settings';

function shuffle<T>(a: T[], seed: number): T[] {
  const out = a.slice();
  let s = seed || 1;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 9301 + 49297) % 233280;
    const j = Math.floor((s / 233280) * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
function hash(s: string): number { let h = 7; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 1_000_003; return h; }

export function createMockEngine(opts: MockOptions = {}): Engine {
  const now = opts.now ?? (() => Date.now());
  const latency = opts.latency ?? 120;
  const wait = <T>(v: T): Promise<T> => (latency ? new Promise((r) => setTimeout(() => r(v), latency)) : Promise.resolve(v));
  const words = (opts.words ?? fixtureWords).map((w) => ({ ...w, sentences: [...new Set(w.sentences)] }));
  const sentences = opts.sentences ?? fixtureSentences;
  const manifest = opts.manifest ?? fixtureManifest;
  const wordById = new Map(words.map((w) => [w.id, w]));
  const sentById = new Map(sentences.map((s) => [s.id, s]));
  // The fixture chars have no meanings: borrow them from one-character words so the bubble has something to show.
  const charByC = new Map((opts.chars ?? fixtureChars).map((c) => {
    const w = c.meanings ? undefined : words.find((x) => x.hanzi === c.c);
    return [c.c, w ? { ...c, meanings: w.meanings.slice(0, 3) } : c];
  }));
  /** Know / Don't know marks (CONTRACTS §8). */
  const marks = new Map<string, { known: boolean; ts: number }>();
  const persist = (opts.persist ?? true) && typeof localStorage !== 'undefined';

  const cards = new Map<CardId, MCard>();
  const peeks = new Map<string, number[]>();
  const peekedSince = new Set<string>();
  const answers: Answered[] = [];
  const listeners = new Set<() => void>();
  let settings: Settings = { ...DEFAULT_SETTINGS };
  let last: SyncResult | null = null;
  let unsynced = 0;
  let sessionCount = 0;
  let placementCount = 0;
  let livePlacement: ReturnType<typeof createMockPlacement> | null = null;
  const history: PlacementResult[] = opts.history?.slice() ?? (opts.placement ? [opts.placement] : []);

  if (persist) {
    try { const s = localStorage.getItem(SETTINGS_KEY); if (s) settings = { ...settings, ...JSON.parse(s) }; } catch { /* private mode */ }
  }
  const emit = () => listeners.forEach((l) => l());

  /* ── time ── */
  const dayStart = (ts: number) => { const d = new Date(ts - 4 * HOUR); d.setHours(4, 0, 0, 0); return d.getTime(); };
  const today0 = () => dayStart(now());
  const dayKey = (ts: number) => { const d = new Date(dayStart(ts)); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  /* ── seed: a learner a couple of weeks in ── */
  const put = (wordId: string, type: CardType, state: CState, S: number, dueInDays: number) => {
    const id = `${wordId}:${type}` as CardId;
    const due = now() + dueInDays * DAY;
    cards.set(id, { id, wordId, type, state, S, due, last: due - Math.max(S, 0.01) * DAY, suspended: false, reps: 3 });
  };
  if (opts.seed ?? true) {
    put('w00003', 'recog', 'review', 40, 30); put('w00003', 'listen', 'review', 9, 4); put('w00003', 'cloze', 'review', 6, -0.1);
    put('w00004', 'recog', 'review', 30, 25); put('w00004', 'listen', 'review', 5, 2);
    put('w00001', 'recog', 'review', 25, 21); put('w00002', 'recog', 'review', 22, 18);
    put('w00005', 'recog', 'review', 8, 2); put('w00005', 'listen', 'review', 3, -0.2);
    put('w00009', 'recog', 'review', 6, -0.3);
    put('w00010', 'recog', 'review', 12, -0.1); put('w00010', 'cloze', 'review', 4.5, -0.05);
    put('w00008', 'recog', 'review', 4.5, -0.2); put('w00008', 'listen', 'review', 2.2, -0.1);
    put('w00011', 'recog', 'learning', 0.4, -0.01);
    put('w00007', 'recog', 'review', 2.5, -0.4);
    // Cards (§10): tone and recall cards, so every card kind shows up in the first session
    put('w00006', 'recog', 'review', 9, 3); put('w00006', 'tone', 'review', 3, -0.1);
    put('w00012', 'recog', 'review', 7, 2); put('w00012', 'recall', 'review', 4, -0.1);
    put('w00013', 'recog', 'review', 16, 6); put('w00013', 'recall', 'review', 12, -0.1);
    // earlier today: a few reviews (≈ 6 min)
    const t0 = today0() + 3 * HOUR;
    ['w00003', 'w00004', 'w00001', 'w00002', 'w00005', 'w00003'].forEach((w, i) =>
      answers.push({ ts: t0 + i * MIN, ms: 7000 + i * 9000, mode: 'review', type: 'recog', grade: 3, intro: false, wordId: w, xp: 10, combo: i + 1 }));
  }
  if (opts.wallSeed) {
    // A learner a few months in: the first words of each level, by list order, mostly known.
    let left = opts.wallSeed;
    for (const w of words) {
      if (left <= 0) break;
      if (cards.has(`${w.id}:recog` as CardId) || !w.meanings.length || w.level > 3) continue;
      const h = hash(w.id) % 100;
      if (h < [10, 25, 70, 92][w.level]) continue; // most of Novice 1–2, some of Level 1, a little of Level 2
      left--;
      const k = hash(`${w.id}:s`) % 100; // state, independent of which words were picked
      if (k < 8) put(w.id, 'recog', 'learning', 0.4, -0.01);
      else if (k < 50) put(w.id, 'recog', 'review', 24 + (k % 40), 10 + (k % 20));
      else if (k < 84) put(w.id, 'recog', 'review', 4 + (k % 12), 1 + (k % 6));
      else put(w.id, 'recog', 'review', 1.2 + (k % 3) * 0.5, -0.1);
      if (k % 17 === 3) marks.set(w.id, { known: false, ts: now() - k * MIN });
    }
  }

  /* ── scheduling (simplified FSRS stand-in) ── */
  const R = (c: MCard, at = now()) => (c.state === 'review' ? Math.exp((Math.log(0.9) * (at - c.last)) / (Math.max(c.S, 0.01) * DAY)) : 0);
  function schedule(c: MCard | undefined, g: Grade, at: number): { state: CState; S: number; due: number } {
    if (!c || c.state === 'new') {
      if (g === 1) return { state: 'learning', S: 0.3, due: at + MIN };
      if (g === 2) return { state: 'learning', S: 0.6, due: at + 6 * MIN };
      if (g === 3) return { state: 'learning', S: 1, due: at + 10 * MIN };
      return { state: 'review', S: 15, due: at + 15 * DAY };
    }
    if (c.state === 'learning' || c.state === 'relearning') {
      if (g === 1) return { state: c.state, S: c.S, due: at + MIN };
      if (g === 2) return { state: c.state, S: c.S, due: at + 6 * MIN };
      if (g === 3) return { state: 'review', S: Math.max(1, c.S), due: at + Math.max(1, c.S) * DAY };
      return { state: 'review', S: 4, due: at + 4 * DAY };
    }
    const f = { 1: 0.3, 2: 1.2, 3: 2.5, 4: 4 }[g];
    const S = Math.max(0.5, c.S * f * (g > 1 ? 1 + (1 - R(c, at)) : 1));
    if (g === 1) return { state: 'relearning', S, due: at + 10 * MIN };
    return { state: 'review', S, due: at + S * DAY };
  }
  const intervalsFor = (c: MCard | undefined): Record<Grade, string> => {
    const at = now();
    const o = {} as Record<Grade, string>;
    ([1, 2, 3, 4] as Grade[]).forEach((g) => { o[g] = shortInterval(schedule(c, g, at).due - at); });
    return o;
  };

  /* ── reading support (CONTRACTS §3) ── */
  const peeks7d = (wordId: string) => (peeks.get(wordId) ?? []).filter((t) => now() - t < 7 * DAY).length;
  function support(wordId: string): Support {
    const c = cards.get(`${wordId}:recog` as CardId);
    if (!c || c.state !== 'review' || c.S < 3) return 'full';
    if (c.S >= 21 && R(c) >= 0.85) return peeks7d(wordId) >= 2 ? 'full' : 'none';
    return 'faint';
  }

  /* ── cards → screens ── */
  const sentenceOf = (w: Word) => w.sentences.map((id) => sentById.get(id)).find(Boolean);
  const recogS = (wordId: string) => { const c = cards.get(`${wordId}:recog` as CardId); return c && c.state === 'review' ? c.S : 0; };

  const hanCount = (w: Word) => [...w.hanzi].filter((c) => /\p{Script=Han}/u.test(c)).length;

  /* ── ⑫ read it: sentences made of words the learner knows (the engine's rule, simplified) ── */
  const HAN_RE = /\p{Script=Han}/u;
  const READ_SKIP = new Set(['湯姆', '瑪麗', '約翰', '們', '些']);
  /** Sentence id → when it was last shown on a read card (rotation). */
  const readShown = new Map<string, number>();
  const readPool = new Map<string, Sentence[]>();
  for (const s of sentences) {
    const han = [...s.hanzi].filter((c) => HAN_RE.test(c)).length;
    if (!s.en || han < 4 || han > 20 || s.tokens.some((t) => !t.w && HAN_RE.test(t.t) && !READ_SKIP.has(t.t))) continue;
    for (const id of new Set(s.tokens.map((t) => t.w).filter((x): x is string => !!x))) readPool.set(id, [...(readPool.get(id) ?? []), s]);
  }
  const famOf = (id: string): 'known' | 'learning' | 'unknown' => {
    const c = cards.get(`${id}:recog` as CardId);
    if (!c || c.state === 'new') return 'unknown';
    return c.state === 'review' && marks.get(id)?.known !== false ? 'known' : 'learning';
  };
  const readFits = (s: Sentence, target: string) => {
    let learn = 0;
    for (const id of new Set(s.tokens.map((t) => t.w).filter((x): x is string => !!x && x !== target))) {
      const f = famOf(id);
      if (f === 'unknown' || (f === 'learning' && ++learn > 1)) return false;
    }
    return true;
  };
  /** Readable sentences for a word, least recently shown first. */
  const readSentences = (w: Word) => (readPool.get(w.id) ?? []).filter((s) => readFits(s, w.id))
    .sort((a, b) => (readShown.get(a.id) ?? 0) - (readShown.get(b.id) ?? 0));
  const canRead = (wordId: string) => recogS(wordId) >= 3 && readSentences(wordById.get(wordId)!).length > 0;
  /** Look-alike score: shares a character, then same length. */
  const likeness = (a: Word, b: Word) => ([...b.hanzi].some((c) => a.hanzi.includes(c)) ? 2 : 0) + ([...a.hanzi].length === [...b.hanzi].length ? 1 : 0);
  /** The Cards ladder (§10): which kind a due card is shown as. `avoid` = the kind shown last. */
  function cardsKind(id: CardId, avoid: Card['kind'] | null, seed: number): Card['kind'] {
    const [wordId, type] = id.split(':') as [string, CardType];
    const word = wordById.get(wordId)!;
    const c = cards.get(id);
    const S = c && c.state === 'review' ? c.S : 0;
    const pick = (opts: Card['kind'][]) => { const ok = opts.filter((k) => k !== avoid); const list = ok.length ? ok : opts; return list[seed % list.length]; };
    switch (type) {
      case 'recog':
        if (S < 1) return 'flip';
        if (S <= 7) return pick(['meaning', 'flip']);
        if (seed % 5 === 0 && avoid !== 'flip') return 'flip';
        // ⑫ read now and then for stable words with a readable sentence
        return (seed % 5 === 1 || seed % 5 === 2) && avoid !== 'read' && canRead(wordId) ? 'read' : pick(['meaning']);
      case 'listen': return pick(['listenpick', 'listen']);
      case 'tone': return 'tone';
      case 'recall': {
        // ④, alternating with ⑦ (by review count) once recall S ≥ 10 d on multi-character words
        if (S < 10 || hanCount(word) < 2) return 'reverse';
        const k = (c?.reps ?? 0) % 2 ? 'build' : 'reverse';
        return k === avoid ? (k === 'build' ? 'reverse' : 'build') : k;
      }
      case 'cloze': return 'cloze';
      case 'speak': return 'speak';
      default: return 'flip';
    }
  }

  function buildCard(id: CardId, intro: boolean, kind?: Card['kind'], practice = false): Card | null {
    const [wordId, type] = id.split(':') as [string, CardType];
    const word = wordById.get(wordId);
    if (!word) return null;
    const sentence = sentenceOf(word);
    const seed = hash(id) + answers.length;
    if (intro) return { kind: 'intro', cardId: id, word, sentence };
    const like = (n = 3) => shuffle(words.filter((w) => w.id !== word.id && w.hanzi !== word.hanzi), seed)
      .sort((a, b) => likeness(word, b) - likeness(word, a)).slice(0, n);
    switch (kind) {
      case 'meaning': {
        const right = word.meanings[0] ?? word.hanzi;
        const others = like(12).map((w) => w.meanings[0]).filter((m) => m && m !== right);
        const options = shuffle([right, ...[...new Set(others)].slice(0, 3)], seed + 3);
        return { kind: 'meaning', cardId: id, word, options, answer: options.indexOf(right) };
      }
      case 'reverse': return { kind: 'reverse', cardId: id, word, options: shuffle([word, ...like()], seed + 4) };
      case 'listenpick': return { kind: 'listenpick', cardId: id, word, audioUrl: engine.audioUrl(word), options: shuffle([word, ...like()], seed + 5) };
      case 'tone': return { kind: 'tone', cardId: id, word };
      case 'build': {
        const own = [...word.hanzi].filter((c) => /\p{Script=Han}/u.test(c));
        const pool = shuffle([...new Set(words.flatMap((w) => [...w.hanzi]).filter((c) => /\p{Script=Han}/u.test(c) && !own.includes(c)))], seed);
        return { kind: 'build', cardId: id, word, tiles: shuffle([...own, ...pool.slice(0, own.length >= 3 ? 3 : 4)], seed + 6) };
      }
      case 'flip': {
        const c = cards.get(`${wordId}:recog` as CardId);
        return { kind: 'flip', cardId: `${wordId}:recog` as CardId, word, sentence, isNew: !c || c.state === 'new' || c.state === 'learning', intervals: intervalsFor(c) };
      }
      case 'read': {
        const s = readSentences(word)[0];
        if (!s) return practice ? null : buildCard(id, false, 'meaning');
        const c = cards.get(`${wordId}:recog` as CardId);
        return { kind: 'read', cardId: `${wordId}:recog` as CardId, word, sentence: s, intervals: intervalsFor(c), ...(practice ? { practice: true } : {}) };
      }
      default: break;
    }
    if (type === 'recog') {
      const c = cards.get(id);
      return { kind: 'flip', cardId: id, word, sentence, isNew: !c || c.state === 'new' || c.state === 'learning', intervals: intervalsFor(c) };
    }
    if (type === 'cloze' && sentence) {
      const blank = sentence.tokens.findIndex((t) => t.w === word.id);
      if (blank >= 0) {
        const others = shuffle(words.filter((w) => w.id !== word.id && !sentence.hanzi.includes(w.hanzi)), seed)
          .sort((a, b) => Number(b.pos === word.pos) - Number(a.pos === word.pos)).slice(0, 3);
        return { kind: 'cloze', cardId: id, word, sentence, blank, options: shuffle([word, ...others], seed + 1) };
      }
    }
    if (type === 'listen' || type === 'cloze') {
      const useSentence = !!sentence;
      const right = useSentence ? sentence!.en : word.meanings[0] ?? word.hanzi;
      const pool = useSentence
        ? sentences.filter((s) => s.id !== sentence!.id).map((s) => s.en)
        : words.filter((w) => w.id !== word.id).map((w) => w.meanings[0]).filter(Boolean);
      const options = shuffle([right, ...shuffle(pool, seed).slice(0, 3)], seed + 2);
      return { kind: 'listen', cardId: `${wordId}:listen` as CardId, word, sentence, audioUrl: engine.audioUrl(sentence ?? word), options, answer: options.indexOf(right) };
    }
    if (type === 'speak') return { kind: 'speak', cardId: id, word, sentence, target: sentence?.hanzi ?? word.hanzi };
    return null;
  }

  /** ⑫ The Read sentences deck, from the mock's own cards (cached until something changes). */
  let readCache: { key: string; stats: DeckOverview['read'] } | null = null;
  function readStats(): DeckOverview['read'] {
    const key = `${answers.length}|${cards.size}|${marks.size}`;
    if (readCache?.key === key) return readCache.stats;
    const readable = new Set<string>();
    let n = 0;
    const counted = new Set<string>();
    for (const [id, list] of readPool) {
      if (recogS(id) < 3 || !wordById.get(id)?.meanings.length) continue;
      for (const s of list) {
        if (!readFits(s, id)) continue;
        readable.add(id);
        if (!counted.has(s.id)) { counted.add(s.id); n++; }
      }
    }
    const due = dueCards(['recog']).filter((c) => readable.has(c.wordId));
    const next = [...due.map((c) => c.wordId), ...readable].map((id) => wordById.get(id)!.hanzi).filter((h, i, a) => a.indexOf(h) === i).slice(0, 3);
    const stats = { words: readable.size, known: readable.size, learning: 0, fresh: 0, due: due.length, next, sentences: n };
    readCache = { key, stats };
    return stats;
  }

  function gradeOf(card: Card, o: Outcome): Grade {
    switch (o.kind) {
      case 'intro': return o.known ? (o.rusty ? 2 : 4) : 3;
      case 'flip': return o.grade;
      case 'verify': return o.known ? 3 : 1;
      case 'speak':
        if (o.score < 60 || o.tones < 0.5) return 1;
        if (o.score < 75 || o.tones < 0.8) return 2;
        if (o.score < 90) return 3;
        return o.tones >= 1 ? 4 : 3;
      case 'tone': {
        const want = card.word.tones;
        const idx = want.map((t, i) => (t ? i : -1)).filter((i) => i >= 0);
        const wrong = idx.filter((i) => o.picked[i] !== want[i]).length;
        if (!wrong) return 3;
        return idx.length >= 2 && wrong === 1 ? 2 : 1;
      }
      case 'build': return !o.correct || o.mistakes >= 2 ? 1 : o.mistakes === 1 ? 2 : 3;
      case 'choice':
        if (!o.correct) return 1;
        if (card.kind === 'meaning' || card.kind === 'reverse' || card.kind === 'listenpick') {
          return o.ms > 10_000 || (o.replays ?? 0) >= 2 || o.slow ? 2 : 3;
        }
        if (card.kind === 'listen') {
          if ((o.replays ?? 0) >= 2 || o.slow) return 2;
          if ((o.replays ?? 0) === 0 && o.ms < 3000) return 4;
          return 3;
        }
        return o.hint || o.slow || o.ms > 15000 ? 2 : 3;
    }
  }

  /* ── plan ── */
  const todays = () => answers.filter((a) => a.ts >= today0());
  const dueCards = (types: CardType[] = ['recog', 'listen', 'cloze']) => {
    const end = today0() + DAY;
    return [...cards.values()].filter((c) => !c.suspended && c.state !== 'new' && types.includes(c.type) && c.due < end)
      .sort((a, b) => R(a) - R(b));
  };
  // Don't know marks first (latest first), then level order.
  const markRank = (id: string) => { const m = marks.get(id); return m && !m.known ? -m.ts : 0; };
  const newWords = () => words.filter((w) => !cards.has(`${w.id}:recog` as CardId))
    .sort((a, b) => markRank(a.id) - markRank(b.id) || a.level - b.level);
  const speakable = () => words.filter((w) => recogS(w.id) >= 4 && w.sentences.length);

  async function today(): Promise<TodayPlan> {
    const t = todays();
    const revDone = t.filter((a) => a.mode === 'review' || (a.mode === 'cards' && !a.intro)).length;
    const intros = t.filter((a) => a.intro && a.grade === 3).length;
    const speakDone = t.filter((a) => a.mode === 'speaking').length;
    const due = dueCards().length;
    const fresh = newWords();
    const newTotal = Math.min(settings.newPerDay, fresh.length + intros);
    const speakTotal = Math.max(speakDone, Math.min(8, speakable().length));
    const frontier = fresh[0]?.level;
    const steps: TodayPlan['steps'] = [
      { id: 'review', title: 'Review', minutes: 20, total: revDone + due, done: revDone, status: 'later', available: true,
        note: due ? `${due} cards due` : revDone ? `${revDone} cards` : 'Nothing due' },
      { id: 'new', title: 'New words', minutes: 15, total: newTotal, done: Math.min(intros, newTotal), status: 'later', available: newTotal > 0,
        note: newTotal ? `${newTotal} words${frontier !== undefined ? ` · ${LEVEL_NAMES[frontier]}` : ''}` : 'No new words left' },
      { id: 'speaking', title: 'Speaking', minutes: 10, total: speakTotal, done: speakDone, status: 'later', available: true,
        note: `${speakTotal} sentences` },
      { id: 'talk', title: 'Talk', minutes: 15, total: 1, done: 0, status: 'later', available: settings.aiEnabled,
        note: settings.aiEnabled ? undefined : 'AI is off' },
    ];
    let nowSet = false;
    for (const s of steps) {
      const finished = s.id === 'talk' ? false : s.total === 0 ? s.id === 'review' : s.done >= s.total;
      if (finished) s.status = 'done';
      else if (!nowSet && s.available) { s.status = 'now'; nowSet = true; }
    }
    const minutesDone = Math.round(t.reduce((m, a) => m + Math.min(a.ms, 60_000), 0) / MIN);
    return wait({ day: dayKey(now()), steps, minutesPlanned: settings.dailyMinutes, minutesDone, week: week(), due, newLeft: Math.max(0, newTotal - intros) });
  }
  function week(): boolean[] {
    const d = new Date(today0());
    const dow = (d.getDay() + 6) % 7; // Mon = 0
    return Array.from({ length: 7 }, (_, i) => (i < dow ? i % 3 !== 2 : i === dow ? todays().length > 0 : false));
  }

  /* ── sessions ── */
  /** Cards (§10): the queue for a deck. Due cards (one per word first) interleaved with intros, 1 intro per 3 reviews. */
  function cardsQueue(deck: Deck, size?: number): QItem[] {
    const all = ['recog', 'listen', 'cloze', 'tone', 'recall'] as CardType[];
    const out: QItem[] = [];
    const seen = new Set<string>();
    const add = (id: CardId, intro = false, practice = false) => { if (!seen.has(id)) { seen.add(id); out.push({ id, intro, ...(practice ? { practice } : {}) }); } };
    if (deck.kind === 'read') {
      // ⑫ due words with a readable sentence first (graded), then extra reading of known words
      const due = dueCards(['recog']).filter((c) => canRead(c.wordId));
      for (const c of due) add(c.id);
      for (const w of shuffle(words.filter((x) => canRead(x.id) && !due.some((c) => c.wordId === x.id)), 11)) add(`${w.id}:recog` as CardId, false, true);
      return out.slice(0, size ?? 20);
    }
    if (deck.kind === 'today') {
      const due: MCard[] = [];
      const firstPerWord = new Set<string>();
      for (const c of dueCards(all)) if (!firstPerWord.has(c.wordId)) { firstPerWord.add(c.wordId); due.push(c); }
      for (const c of dueCards(all)) if (!due.includes(c)) due.push(c);
      const intros = todays().filter((a) => a.intro).length;
      const fresh = newWords().slice(0, Math.max(0, Math.min(settings.newPerDay, 3 * settings.newPerDay - intros)));
      let d = 0, n = 0;
      while (d < due.length || n < fresh.length) {
        for (let k = 0; k < 3 && d < due.length; k++) add(due[d++].id);
        if (n < fresh.length) add(`${fresh[n++].id}:recog` as CardId, true);
      }
    } else {
      const pool = deck.kind === 'red' ? words.filter((w) => marks.get(w.id)?.known === false).sort((a, b) => markRank(a.id) - markRank(b.id))
        : deck.kind === 'level' ? words.filter((w) => w.level === deck.level)
        : deck.kind === 'topic' ? words.filter((w) => w.topic === deck.topic) : [];
      for (const w of pool) {
        const types = all.filter((t) => { const c = cards.get(`${w.id}:${t}` as CardId); return c && c.state !== 'new' && !c.suspended; });
        if (!types.length) { add(`${w.id}:recog` as CardId, true); continue; }
        // the most due card of the word
        const best = types.map((t) => cards.get(`${w.id}:${t}` as CardId)!).sort((a, b) => a.due - b.due)[0];
        add(best.id);
      }
    }
    return out.slice(0, size ?? 100);
  }

  async function session(mode: SessionMode, opts: { deck?: Deck; size?: number } = {}): Promise<Session> {
    const sid = `mock-${++sessionCount}`;
    const queue: QItem[] = [];
    const used = new Set<string>();
    const add = (id: CardId, intro = false, practice = false) => { if (!used.has(id)) { used.add(id); queue.push({ id, intro, ...(practice ? { practice } : {}) }); } };
    const readDeck = mode === 'cards' && opts.deck?.kind === 'read';
    if (mode === 'cards') cardsQueue(opts.deck ?? { kind: 'today' }, opts.size).forEach((q) => add(q.id, q.intro, q.practice));
    if (mode === 'review' || mode === 'mixed') {
      // interleave types, one card per word (sibling burying)
      const seen = new Set<string>();
      for (const c of dueCards()) if (!seen.has(c.wordId)) { seen.add(c.wordId); add(c.id); }
      for (const c of dueCards()) add(c.id);
    }
    if (mode === 'new' || mode === 'mixed') {
      const intros = todays().filter((a) => a.intro).length;
      newWords().slice(0, Math.max(0, Math.min(settings.newPerDay, 3 * settings.newPerDay - intros))).forEach((w) => add(`${w.id}:recog` as CardId, true));
    }
    if (mode === 'speaking') speakable().slice(0, 8).forEach((w) => add(`${w.id}:speak` as CardId));
    if (mode === 'cloze') {
      const pool = words.filter((w) => w.sentences.length && recogS(w.id) >= 4);
      (pool.length ? pool : words.filter((w) => w.sentences.length)).slice(0, 8).forEach((w) => add(`${w.id}:cloze` as CardId));
    }
    if (mode === 'listening') {
      const pool = words.filter((w) => recogS(w.id) >= 2);
      (pool.length ? pool : words).slice(0, 8).forEach((w) => add(`${w.id}:listen` as CardId));
    }
    if (opts.size && mode !== 'cards') queue.splice(opts.size);
    const planned = queue.length;
    let pos = 0, extra = 0, done = 0, correct = 0, newCount = 0, xp = 0, combo = 0, bestCombo = 0;
    let lastKind: Card['kind'] | null = null;
    const faded: string[] = [], hardest: string[] = [];
    let ms = 0;

    return wait<Session>({
      id: sid, mode,
      total: () => planned + extra,
      done: () => done,
      skip() { pos++; },
      async next() {
        while (pos < queue.length) {
          const q = queue[pos];
          const kind = readDeck ? 'read' : mode === 'cards' && !q.intro ? cardsKind(q.id, lastKind, hash(q.id) + done) : undefined;
          const card = buildCard(q.id, q.intro, kind, !!q.practice);
          if (card) { lastKind = card.kind; return wait(card); }
          pos++;
        }
        return wait(null);
      },
      async answer(card, outcome) {
        const at = now();
        if (card.kind === 'read') readShown.set(card.sentence.id, at);
        if (card.kind === 'read' && card.practice) {
          // ⑫ extra reading: counts for the day (XP, goal, combo), no schedule change
          const grade = gradeOf(card, outcome);
          const answerMs = 'ms' in outcome ? outcome.ms : 12_000;
          ms += Math.min(answerMs, 60_000);
          let gain = 2;
          if (grade >= 3) { combo++; bestCombo = Math.max(bestCombo, combo); gain = 10 + (combo >= 5 ? 5 : 0); } else combo = 0;
          xp += gain;
          answers.push({ ts: at, ms: answerMs, mode, type: 'recog', grade, intro: false, wordId: card.word.id, xp: gain, combo });
          unsynced++; done++; pos++;
          if (grade >= 3) correct++;
          emit();
          const c = cards.get(card.cardId);
          return wait<GradeResult>({ grade, capped: false, due: c?.due ?? at, interval: shortInterval(Math.max(0, (c?.due ?? at) - at)), faded: false, again: false });
        }
        let grade = gradeOf(card, outcome);
        const wordId = card.word.id;
        let capped = false;
        if (peekedSince.has(wordId) && grade > 2 && outcome.kind !== 'intro') { grade = 2; capped = true; }
        peekedSince.delete(wordId);
        const mk = marks.get(wordId);
        if (mk && !mk.known && grade >= 3 && !(outcome.kind === 'intro' && !outcome.known)) marks.set(wordId, { known: true, ts: mk.ts });
        const id = card.kind === 'intro' || card.kind === 'flip' || card.kind === 'read' ? (`${wordId}:recog` as CardId) : card.cardId;
        const before = support(wordId);
        const prev = cards.get(id);
        const next = schedule(prev, grade, at);
        const type = id.split(':')[1] as CardType;
        cards.set(id, { id, wordId, type, state: next.state, S: next.S, due: next.due, last: at, suspended: false, reps: (prev?.reps ?? 0) + 1 });
        const answerMs = 'ms' in outcome ? outcome.ms : 20_000;
        ms += Math.min(answerMs, 60_000);
        // XP (§10): 10 per correct (+5 at combo ≥ 5), 15 per new word learned, 2 per wrong answer.
        const isIntro = card.kind === 'intro';
        const right = grade >= 3 || capped;
        let gain = 0;
        if (isIntro) gain = outcome.kind === 'intro' && !outcome.known ? 15 : 0;
        else if (right) { combo++; bestCombo = Math.max(bestCombo, combo); gain = 10 + (combo >= 5 ? 5 : 0); }
        else { combo = 0; gain = 2; }
        xp += gain;
        answers.push({ ts: at, ms: answerMs, mode, type, grade, intro: isIntro, wordId, xp: gain, combo });
        unsynced++;
        done++;
        if (grade >= 3) correct++;
        if (card.kind === 'intro' && !(outcome.kind === 'intro' && outcome.known)) newCount++;
        if (grade === 1 && hardest.length < 5 && !hardest.includes(wordId)) hardest.push(wordId);
        const after = support(wordId);
        const fadedNow = before !== 'none' && after === 'none';
        if (fadedNow) faded.push(wordId);
        pos++;
        const again = next.due - at < 20 * MIN;
        if (again) { queue.splice(Math.min(queue.length, pos + 3), 0, { id, intro: false }); extra++; }
        emit();
        return wait<GradeResult>({ grade, capped, due: next.due, interval: shortInterval(next.due - at), faded: fadedNow, again });
      },
      finish(): SessionSummary {
        return { mode, answered: done, correct, newWords: newCount, faded: [...faded], minutes: Math.round((ms / MIN) * 10) / 10, hardest: [...hardest], xp, bestCombo };
      },
    });
  }

  /* ── tokenizer: longest list-word match, other Han characters with their chars.json reading ── */
  const forms = new Map<string, Word>();
  let maxLen = 1;
  for (const w of words) for (const f of [w.hanzi, ...w.forms]) { if (!forms.has(f)) forms.set(f, w); maxLen = Math.max(maxLen, [...f].length); }
  const toneOfSyl = (s: string): Tone => {
    const d = s.normalize('NFD');
    return d.includes('\u0304') ? 1 : d.includes('\u0301') ? 2 : d.includes('\u030C') ? 3 : d.includes('\u0300') ? 4 : s ? 5 : 0;
  };
  function tokenize(text: string): Token[] {
    const cps = [...text];
    const out: Token[] = [];
    let plain = '';
    const flush = () => { if (plain) { out.push({ t: plain }); plain = ''; } };
    for (let i = 0; i < cps.length;) {
      if (!/\p{Script=Han}/u.test(cps[i])) { plain += cps[i++]; continue; }
      flush();
      let hit: Word | undefined, len = 0;
      for (let n = Math.min(maxLen, cps.length - i); n >= 1 && !hit; n--) { hit = forms.get(cps.slice(i, i + n).join('')); len = n; }
      if (hit) {
        const t = cps.slice(i, i + len).join('');
        const same = t === hit.hanzi;
        const syl = same ? hit.syl : cps.slice(i, i + len).map((c) => charByC.get(c)?.syl[0] ?? '');
        out.push({ t, w: hit.id, syl, tones: same ? hit.tones : syl.map(toneOfSyl) });
        i += len;
      } else {
        const sy = charByC.get(cps[i])?.syl[0] ?? '';
        out.push({ t: cps[i], syl: [sy], tones: [toneOfSyl(sy)] });
        i++;
      }
    }
    flush();
    return out;
  }

  /* ── the Engine ── */
  const engine: Engine = {
    async init() { await wait(undefined); },
    manifest,
    word: (id) => wordById.get(id),
    sentence: (id) => sentById.get(id),
    words: (level: LevelIndex) => words.filter((w) => w.level === level),
    search(q) {
      const s = q.trim().toLowerCase();
      if (!s) return [];
      const plain = stripTones(s).replace(/\s+/g, '');
      return words.filter((w) => w.hanzi.includes(q.trim()) || w.forms.some((f) => f.includes(q.trim()))
        || stripTones(w.pinyin).toLowerCase().replace(/\s+/g, '').includes(plain)
        || w.meanings.some((m) => m.toLowerCase().includes(s))).slice(0, 50);
    },
    audioUrl(item) {
      if (!item.audio) return null;
      return `${manifest.audioBase}${'tokens' in item ? 's' : 'w'}/${item.id}.m4a`;
    },
    tokenize,
    char: (c) => charByC.get(c),
    async mark(wordId, known) {
      if (!wordById.get(wordId)) return;
      const at = now();
      marks.set(wordId, { known, ts: at });
      const id = `${wordId}:recog` as CardId;
      const c = cards.get(id);
      if (known && (!c || c.state === 'new')) {
        const intros = todays().filter((a) => a.intro).length;
        if (intros < 3 * settings.newPerDay) {
          cards.set(id, { id, wordId, type: 'recog', state: 'review', S: 15, due: at + 15 * DAY, last: at, suspended: false, reps: 1 });
          answers.push({ ts: at, ms: 0, mode: 'new', type: 'recog', grade: 4, intro: true, wordId, xp: 0, combo: 0 });
        }
      } else if (!known && c && c.state !== 'new') {
        peekedSince.add(wordId);
        if (c.state === 'review' && c.due > at) cards.set(id, { ...c, due: at });
      }
      unsynced++;
      emit();
    },
    markOf(wordId) {
      const m = marks.get(wordId);
      return m ? (m.known ? 'known' : 'unknown') : null;
    },
    async placement(o) {
      const want = o?.skills?.length ? o.skills : undefined;
      const same = !want || (livePlacement && want.length === livePlacement.skills.length && want.every((x) => livePlacement!.skills.includes(x)));
      if (!livePlacement || livePlacement.finished || o?.restart || !same) {
        livePlacement = createMockPlacement({
          now, wait, speech: opts.speech ?? (!!settings.token && !!settings.account?.ai), skills: want, onChange: emit,
          onFinish: (r) => { history.push(r); livePlacement = null; unsynced++; emit(); },
        }, ++placementCount);
      }
      return wait(livePlacement);
    },
    placementInProgress: () => !!livePlacement && !livePlacement.finished,
    lastPlacement: () => history[history.length - 1] ?? null,
    placementHistory: () => history.slice(),
    skillLevels: () => skillLevelsOf(history),
    async recordTalk() { await wait(undefined); },
    today,
    session,
    matchRound(n = 5): MatchRound | null {
      const ids: string[] = [];
      for (let i = answers.length - 1; i >= 0 && ids.length < n; i--) {
        const w = wordById.get(answers[i].wordId);
        if (w && w.meanings[0] && !ids.includes(w.id)) ids.push(w.id);
      }
      if (ids.length < 3) return null;
      return { pairs: ids.map((id) => { const w = wordById.get(id)!; return { wordId: id, hanzi: w.hanzi, meaning: w.meanings[0] }; }) };
    },
    fun(): FunStats {
      const t = todays();
      let best = 0;
      for (const a of t) best = Math.max(best, a.combo);
      const wk = week();
      const dow = (new Date(today0()).getDay() + 6) % 7;
      let streak = t.length ? 1 : 0;
      for (let i = dow - 1; i >= 0 && wk[i]; i--) streak++;
      return {
        xpToday: t.reduce((x, a) => x + a.xp, 0), xpTotal: 1840 + answers.reduce((x, a) => x + a.xp, 0), streakDays: streak, bestComboToday: best,
        cardsToday: t.length, minutesToday: Math.round(t.reduce((m, a) => m + Math.min(a.ms, 60_000), 0) / MIN),
      };
    },
    decks(): DeckOverview {
      // Realistic TOCFL totals with a learner around A1–A2 (screens and screenshots).
      const TOT = [160, 233, 345, 479, 1100, 2203, 2666];
      const KNOWN = [118, 92, 41, 9, 2, 0, 0];
      const LEARN = [10, 17, 15, 6, 1, 0, 0];
      const DUE = [6, 9, 7, 3, 0, 0, 0];
      const hz = words.map((w) => w.hanzi);
      const nx = (i: number) => [hz[i % hz.length], hz[(i + 1) % hz.length], hz[(i + 2) % hz.length]];
      const levels = TOT.map((t, i) => ({ words: t, known: KNOWN[i], learning: LEARN[i], fresh: t - KNOWN[i] - LEARN[i], due: DUE[i], next: nx(i * 3) }));
      const plan = { due: DUE.reduce((a, b) => a + b, 0), newLeft: 20 };
      const sum = (k: 'words' | 'known' | 'learning') => levels.reduce((a, l) => a + l[k], 0);
      const TOP: [string, string, number][] = [['個人資料', 'About me', 219], ['教育', 'School', 152], ['旅行', 'Travel', 115], ['房屋與家庭、環境', 'Home & family', 112], ['購物', 'Shopping', 109], ['其他', 'Everyday extras', 107], ['飲食', 'Food & drink', 102], ['閒暇時間、娛樂', 'Free time', 93], ['與他人的關係', 'People', 91], ['健康及身體照護', 'Health & body', 45], ['工作', 'Work', 39], ['日常生活', 'Daily life', 33]];
      return {
        today: { words: sum('words'), known: sum('known'), learning: sum('learning'), fresh: plan.newLeft, due: plan.due, next: nx(0) },
        red: { words: 6, known: 0, learning: 4, fresh: 2, due: 3, next: nx(5) },
        levels,
        topics: TOP.map(([topic, en, n], i) => {
          const known = Math.round(n * [0.55, 0.38, 0.3, 0.42, 0.35, 0.2, 0.5, 0.25, 0.33, 0.4, 0.15, 0.6][i]);
          return { topic, en, words: n, known, learning: Math.round(n * 0.06), fresh: n - known - Math.round(n * 0.06), due: i % 3, next: nx(i) };
        }),
        read: readStats(),
      };
    },
    topics() {
      const m = new Map<string, number>();
      for (const w of words) if (w.topic) m.set(w.topic, (m.get(w.topic) ?? 0) + 1);
      return [...m].map(([topic, n]) => ({ topic, words: n })).sort((a, b) => b.words - a.words);
    },
    supportFor: support,
    async peek(wordId) {
      peeks.set(wordId, [...(peeks.get(wordId) ?? []), now()]);
      peekedSince.add(wordId);
      unsynced++;
      emit();
    },
    wordState(wordId): WordState {
      const list = [...cards.values()].filter((c) => c.wordId === wordId).map((c) => ({
        type: c.type, state: c.state, due: c.due, stability: c.S, suspended: c.suspended,
      }));
      return { wordId, support: support(wordId), cards: list, peeks7d: peeks7d(wordId) };
    },
    async progress(): Promise<Progress> {
      const levels = manifest.levels.map((l) => {
        const ws = words.filter((w) => w.level === l.index);
        const st = ws.map((w) => cards.get(`${w.id}:recog` as CardId)?.state);
        return { index: l.index, name: l.name, known: st.filter((s) => s === 'review').length,
          learning: st.filter((s) => s === 'learning' || s === 'relearning').length, total: l.words };
      });
      const t = todays();
      const forecast = Array.from({ length: 7 }, (_, i) => {
        const a = today0() + i * DAY, b = a + DAY;
        return [...cards.values()].filter((c) => c.state !== 'new' && (i === 0 ? c.due < b : c.due >= a && c.due < b)).length;
      });
      return wait({
        levels, faded: words.filter((w) => support(w.id) === 'none').length, reviewsToday: t.length,
        minutesToday: Math.round(t.reduce((m, a) => m + Math.min(a.ms, 60_000), 0) / MIN), week: week(), forecast,
        skills: (({ vocab: _v, ...rest }) => rest)(skillLevelsOf(history)),
      });
    },
    settings: () => settings,
    async setSettings(patch) {
      settings = { ...settings, ...patch };
      if (persist) { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ } }
      emit();
    },
    // §12 Simplified: the mock keeps its seeded history for any account (the real engine wipes another owner's data).
    async signIn(res) {
      await wait(undefined);
      settings = { ...settings, token: res.token, account: res.account };
      if (persist) { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ } }
      emit();
      await engine.sync();
    },
    async signOut() {
      await wait(undefined);
      answers.length = 0; cards.clear(); marks.clear(); peeks.clear(); peekedSince.clear(); unsynced = 0; last = null;
      settings = { ...DEFAULT_SETTINGS, theme: settings.theme };
      if (persist) { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ } }
      emit();
    },
    async sync() {
      await new Promise((r) => setTimeout(r, latency ? 700 : 0));
      if (typeof navigator !== 'undefined' && navigator.onLine === false) last = { ok: false, pushed: 0, pulled: 0, at: last?.at ?? null, error: 'offline' };
      else if (!settings.token) last = { ok: false, pushed: 0, pulled: 0, at: last?.at ?? null, error: 'unauthorized' };
      // §13 waiting for approval: the answers stay here
      else if (settings.account?.status === 'pending') last = { ok: false, pushed: 0, pulled: 0, at: last?.at ?? null, error: 'pending' };
      else { last = { ok: true, pushed: unsynced, pulled: 0, at: now() }; unsynced = 0; }
      emit();
      return last;
    },
    lastSync: () => last,
    subscribe(l) { listeners.add(l); return () => { listeners.delete(l); }; },
  };
  return engine;
}
