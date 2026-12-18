// In-memory Engine on the 15-word fixture pack, so every screen works in `npm run dev` before the real
// engine (src/engine, agent B) is wired in. Believable, not exact: a simplified scheduler stands in for FSRS.
import type {
  Card, CardId, CardType, CharInfo, Engine, Grade, GradeResult, LevelIndex, Manifest, Outcome, PlacementResult, Progress, Sentence, Session,
  SessionMode, SessionSummary, Settings, Support, SyncResult, TodayPlan, Token, Tone, Word, WordState,
} from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { fixtureChars, fixtureManifest, fixtureSentences, fixtureWords } from '../fixtures/pack';
import { shortInterval, stripTones } from './format';
import { createMockPlacement } from './mock-placement';
import { skillLevelsOf } from '../engine/cefr';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
type CState = 'new' | 'learning' | 'review' | 'relearning';
interface MCard { id: CardId; wordId: string; type: CardType; state: CState; due: number; S: number; last: number; suspended: boolean; reps: number }
interface Answered { ts: number; ms: number; mode: SessionMode; type: CardType; grade: Grade; intro: boolean; wordId: string }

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
  /** Level test includes the Speaking section (default: when an access code is saved). */
  speech?: boolean;
  /** A finished level test to start with (default none). */
  placement?: PlacementResult | null;
  /** Finished level tests to start with, oldest first (default: `placement` alone). */
  history?: PlacementResult[];
}

const DEFAULT_SETTINGS: Settings = {
  readingMode: 'auto', script: 'pinyin', newPerDay: 20, dailyMinutes: 60, writing: false, aiEnabled: true,
  audioRate: 1, accessCode: null, onboarded: false, name: 'Alex', wordColors: true,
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
    // earlier today: a few reviews (≈ 6 min)
    const t0 = today0() + 3 * HOUR;
    ['w00003', 'w00004', 'w00001', 'w00002', 'w00005', 'w00003'].forEach((w, i) =>
      answers.push({ ts: t0 + i * MIN, ms: 7000 + i * 9000, mode: 'review', type: 'recog', grade: 3, intro: false, wordId: w }));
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

  function buildCard(id: CardId, intro: boolean): Card | null {
    const [wordId, type] = id.split(':') as [string, CardType];
    const word = wordById.get(wordId);
    if (!word) return null;
    const sentence = sentenceOf(word);
    const seed = hash(id) + answers.length;
    if (intro) return { kind: 'intro', cardId: id, word, sentence };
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
      case 'choice':
        if (!o.correct) return 1;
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
    const revDone = t.filter((a) => a.mode === 'review').length;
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
  async function session(mode: SessionMode): Promise<Session> {
    const sid = `mock-${++sessionCount}`;
    const queue: { id: CardId; intro: boolean }[] = [];
    const used = new Set<string>();
    const add = (id: CardId, intro = false) => { if (!used.has(id)) { used.add(id); queue.push({ id, intro }); } };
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
    const planned = queue.length;
    let pos = 0, extra = 0, done = 0, correct = 0, newCount = 0;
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
          const card = buildCard(q.id, q.intro);
          if (card) return wait(card);
          pos++;
        }
        return wait(null);
      },
      async answer(card, outcome) {
        const at = now();
        let grade = gradeOf(card, outcome);
        const wordId = card.word.id;
        let capped = false;
        if (peekedSince.has(wordId) && grade > 2 && outcome.kind !== 'intro') { grade = 2; capped = true; }
        peekedSince.delete(wordId);
        const mk = marks.get(wordId);
        if (mk && !mk.known && grade >= 3 && !(outcome.kind === 'intro' && !outcome.known)) marks.set(wordId, { known: true, ts: mk.ts });
        const id = card.kind === 'intro' ? (`${wordId}:recog` as CardId) : card.cardId;
        const before = support(wordId);
        const prev = cards.get(id);
        const next = schedule(prev, grade, at);
        const type = id.split(':')[1] as CardType;
        cards.set(id, { id, wordId, type, state: next.state, S: next.S, due: next.due, last: at, suspended: false, reps: (prev?.reps ?? 0) + 1 });
        const answerMs = 'ms' in outcome ? outcome.ms : 20_000;
        ms += Math.min(answerMs, 60_000);
        answers.push({ ts: at, ms: answerMs, mode, type, grade, intro: card.kind === 'intro', wordId });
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
        return { mode, answered: done, correct, newWords: newCount, faded: [...faded], minutes: Math.round((ms / MIN) * 10) / 10, hardest: [...hardest] };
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
          answers.push({ ts: at, ms: 0, mode: 'new', type: 'recog', grade: 4, intro: true, wordId });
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
          now, wait, speech: opts.speech ?? !!settings.accessCode, skills: want, onChange: emit,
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
    async sync() {
      await new Promise((r) => setTimeout(r, latency ? 700 : 0));
      if (typeof navigator !== 'undefined' && navigator.onLine === false) last = { ok: false, pushed: 0, pulled: 0, at: last?.at ?? null, error: 'offline' };
      else if (!settings.accessCode) last = { ok: false, pushed: 0, pulled: 0, at: last?.at ?? null, error: 'unauthorized' };
      else { last = { ok: true, pushed: unsynced, pulled: 0, at: now() }; unsynced = 0; }
      emit();
      return last;
    },
    lastSync: () => last,
    subscribe(l) { listeners.add(l); return () => { listeners.delete(l); }; },
  };
  return engine;
}
