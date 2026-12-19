// Cards (CONTRACTS §10): ladder, unlocks, builders, grading, decks, XP/streak/combo, match round, performance.
import 'fake-indexeddb/auto';
import { State } from 'ts-fsrs';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanEvent } from '../../api/sync';
import {
  buildBuild,
  buildDistractorCount,
  buildListenPick,
  buildMeaning,
  buildReverse,
  buildTone,
  ladderKinds,
  packIndex,
  pickKind,
  type KindChoice,
} from './cards';
import { createEngine, type EngineImplementation } from './index';
import { isUnlocked, meaningText, type Core } from './session';
import { outcomeGrade, type CardRec, type SrsState } from './srs';
import { ACCESS_CODE, clock, ev, FakeServer, local, packFetch, router, syntheticPack, uniqueDb } from './testutil';
import type { Card, CardId, CardType, CharInfo, LevelIndex, Manifest, Outcome, Tone, Word } from './types';

const DAY = 86_400_000;
const MIN = 60_000;
const engines: EngineImplementation[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose();
});

function seededRandom(seed = 7) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

/* ───────────── a small hand-made pack ───────────── */

function W(id: number, hanzi: string, syl: [string, Tone][], level: number, pos: string, meanings: string[], topic: string | null = null): Word {
  return {
    id: `w${String(id).padStart(5, '0')}`,
    hanzi,
    forms: [],
    pinyin: syl.map((s) => s[0]).join(''),
    syl: syl.map((s) => s[0]),
    tones: syl.map((s) => s[1]),
    zhuyin: syl.map(() => ''),
    level: level as LevelIndex,
    pos,
    topic,
    meanings,
    meaningSource: 'manual',
    audio: true,
    sentences: [],
  };
}

const WORDS: Word[] = [
  W(1, '圖書館', [['tú', 2], ['shū', 1], ['guǎn', 3]], 2, 'N', ['library'], '學校'),
  W(2, '書店', [['shū', 1], ['diàn', 4]], 2, 'N', ['bookstore'], '購物'),
  W(3, '博物館', [['bó', 2], ['wù', 4], ['guǎn', 3]], 3, 'N', ['museum'], '休閒'),
  W(4, '餐廳', [['cān', 1], ['tīng', 1]], 2, 'N', ['restaurant'], '飲食'),
  W(5, '圖書', [['tú', 2], ['shū', 1]], 3, 'N', ['books'], '學校'),
  W(6, '飯館', [['fàn', 4], ['guǎn', 3]], 2, 'N', ['restaurant'], '飲食'),
  W(7, '學生', [['xué', 2], ['shēng', 1]], 0, 'N', ['student'], '教育'),
  W(8, '學校', [['xué', 2], ['xiào', 4]], 0, 'N', ['school'], '教育'),
  W(9, '大學', [['dà', 4], ['xué', 2]], 1, 'N', ['university'], '教育'),
  W(10, '是', [['shì', 4]], 0, 'V', ['to be'], null),
  W(11, '事', [['shì', 4]], 1, 'N', ['matter', 'thing'], null),
  W(12, '時', [['shí', 2]], 1, 'N', ['time'], null),
  W(13, '十', [['shí', 2]], 0, 'N', ['ten'], null),
  W(14, '試', [['shì', 4]], 1, 'V', ['to try'], null),
  W(15, '吃', [['chī', 1]], 0, 'V', ['to eat'], '飲食'),
  W(16, '的', [['de', 5]], 0, 'Ptc', ['(possessive particle)'], null),
  W(17, '卡拉OK', [['kǎ', 3], ['lā', 1], ['', 0], ['', 0]], 3, 'N', ['karaoke'], '休閒'),
  W(18, '謝謝', [['xiè', 4], ['xie', 5]], 0, 'V', ['thank you'], '社交'),
  W(19, '老師', [['lǎo', 3], ['shī', 1]], 0, 'N', ['teacher'], '教育'),
  W(20, '朋友', [['péng', 2], ['yǒu', 3]], 0, 'N', ['friend'], '社交'),
  W(21, '名字', [['míng', 2], ['zi', 5]], 0, 'N', ['name'], '個人資料'),
  W(22, '喝', [['hē', 1]], 0, 'V', ['to drink'], '飲食'),
  W(23, '茶', [['chá', 2]], 0, 'N', ['tea'], '飲食'),
  W(24, '書', [['shū', 1]], 0, 'N', ['book'], '學校'),
  W(25, '店', [['diàn', 4]], 1, 'N', ['shop', 'store'], '購物'),
  W(26, '圖書', [['tú', 2], ['shū', 1]], 3, 'N', ['library books'], null), // homograph of w00005
];

const CHARS: CharInfo[] = [
  { c: '館', syl: ['guǎn'], radical: '食', parts: ['食', '官'], firstLevel: 2 },
  { c: '飯', syl: ['fàn'], radical: '食', parts: ['食', '反'], firstLevel: 2 },
  { c: '餐', syl: ['cān'], radical: '食', parts: ['又', '食'], firstLevel: 2 },
  { c: '管', syl: ['guǎn'], radical: '竹', parts: ['竹', '官'], firstLevel: 3 },
  { c: '廳', syl: ['tīng'], radical: '广', firstLevel: 2 },
  { c: '店', syl: ['diàn'], radical: '广', parts: ['广', '占'], firstLevel: 1 },
  { c: '圖', syl: ['tú'], radical: '囗', firstLevel: 2 },
  { c: '書', syl: ['shū'], radical: '曰', firstLevel: 0 },
  { c: '謝', syl: ['xiè'], radical: '言', parts: ['言', '射'], firstLevel: 0 },
  { c: '試', syl: ['shì'], radical: '言', parts: ['言', '式'], firstLevel: 1 },
];

function cardsPack() {
  const version = 'cards-1';
  const manifest: Manifest = {
    version,
    built: '2026-12-18T00:00:00Z',
    levels: [0, 1, 2, 3, 4, 5, 6].map((i) => ({ index: i as LevelIndex, name: `L${i}`, nameZh: `L${i}`, words: WORDS.filter((w) => w.level === i).length })),
    counts: { words: WORDS.length, sentences: 0, chars: CHARS.length, audio: 0 },
    files: { words: `words.${version}.json`, sentences: `sentences.${version}.json`, chars: `chars.${version}.json` },
    audioBase: '/content/audio/',
  };
  return { manifest, words: WORDS, sentences: [], chars: CHARS };
}

const id = (n: number) => `w${String(n).padStart(5, '0')}`;

async function makeEngine(o: { start?: number; server?: FakeServer | null; content?: typeof fetch; seed?: number } = {}) {
  const c = clock(o.start ?? local(2026, 12, 18, 10));
  const server = o.server === undefined ? null : o.server;
  const engine = createEngine({
    fetch: router(server, o.content ?? packFetch(cardsPack()).fetch),
    dbName: uniqueDb('cards'),
    now: c.now,
    random: seededRandom(o.seed),
    autoSync: false,
  });
  engines.push(engine);
  await engine.init();
  if (server) await engine.setSettings({ accessCode: ACCESS_CODE });
  return { engine, clock: c, server };
}

const coreOf = (e: EngineImplementation): Core => (e as unknown as { core: Core }).core;

/** Puts a card straight into Review with stability `s` (verified, so it isn't shown as a verify card). */
function seed(e: EngineImplementation, wordId: string, type: CardType, s: number, due: number, at = due - 30 * DAY) {
  e.internals.srs.add([ev({ ts: at, cardId: `${wordId}:${type}` as CardId, kind: 'seed', data: { stability: s, difficulty: 5, due } })]);
  // an out-of-order add replays the log (which clears the flag): mark every seeded card verified again
  for (const c of e.internals.srs.cards.values()) if (c.seeded) c.verified = true;
}

function rightOutcome(card: Card): Outcome {
  switch (card.kind) {
    case 'intro':
      return { kind: 'intro', known: false };
    case 'flip':
      return { kind: 'flip', grade: 3, ms: 2000 };
    case 'tone':
      return { kind: 'tone', picked: card.word.tones.slice(), ms: 2000 };
    case 'build':
      return { kind: 'build', correct: true, mistakes: 0, ms: 3000 };
    case 'verify':
      return { kind: 'verify', known: true };
    case 'speak':
      return { kind: 'speak', score: 95, tones: 1, ms: 3000 };
    default:
      return { kind: 'choice', correct: true, ms: 4000 };
  }
}

function wrongOutcome(card: Card): Outcome {
  switch (card.kind) {
    case 'flip':
      return { kind: 'flip', grade: 1, ms: 2000 };
    case 'tone':
      return { kind: 'tone', picked: card.word.tones.map((t) => (t === 1 ? 2 : 1) as Tone), ms: 2000 };
    case 'build':
      return { kind: 'build', correct: false, mistakes: 3, ms: 3000 };
    case 'verify':
      return { kind: 'verify', known: false };
    default:
      return { kind: 'choice', correct: false, ms: 4000 };
  }
}

/* ───────────── ladder ───────────── */

function fakeRec(state: State, stability: number, extra: Partial<CardRec> = {}): CardRec {
  return {
    id: 'x:recog',
    wordId: 'x',
    type: 'recog',
    fsrs: { state, stability, due: new Date(0), difficulty: 5, elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 3, lapses: 0 },
    firstTs: 0,
    lastReviewTs: 0,
    suspended: false,
    seeded: false,
    verified: false,
    reviewed: true,
    ...extra,
  } as CardRec;
}

function ladder(w: Word, type: CardType, rec: CardRec | undefined, extra: Record<string, CardRec> = {}, allowIntro = true): KindChoice[] {
  const srs = { card: (wid: string, t: CardType) => extra[`${wid}:${t}`] ?? (t === type ? rec : undefined) } as unknown as SrsState;
  return ladderKinds({ srs }, w, type, allowIntro);
}
const kinds = (c: KindChoice[]) => c.map((x) => x.kind);

describe('card ladder (§10)', () => {
  const lib = WORDS[0];
  it('recog: intro → flip while learning or S < 1 d → meaning/flip at 1–7 d → mostly meaning above 7 d', () => {
    expect(kinds(ladder(lib, 'recog', undefined))).toEqual(['intro']);
    expect(kinds(ladder(lib, 'recog', undefined, {}, false))).toEqual([]);
    // first step after "Learn it" (1 review so far): flip; later learning steps mix in meaning (orchestrator change)
    const firstStep = fakeRec(State.Learning, 5);
    firstStep.fsrs = { ...firstStep.fsrs, reps: 1 };
    expect(kinds(ladder(lib, 'recog', firstStep))).toEqual(['flip']);
    expect(kinds(ladder(lib, 'recog', fakeRec(State.Learning, 5)))).toEqual(['meaning', 'flip']);
    expect(kinds(ladder(lib, 'recog', fakeRec(State.Relearning, 20)))).toEqual(['meaning', 'flip']);
    expect(kinds(ladder(lib, 'recog', fakeRec(State.Review, 0.9)))).toEqual(['meaning', 'flip']);
    expect(ladder(lib, 'recog', fakeRec(State.Review, 1))).toEqual([
      { kind: 'meaning', weight: 0.5 },
      { kind: 'flip', weight: 0.5 },
    ]);
    expect(ladder(lib, 'recog', fakeRec(State.Review, 7))).toHaveLength(2);
    expect(ladder(lib, 'recog', fakeRec(State.Review, 7.5))).toEqual([
      { kind: 'meaning', weight: 0.8 },
      { kind: 'flip', weight: 0.2 },
    ]);
    expect(kinds(ladder(lib, 'recog', fakeRec(State.Review, 30, { seeded: true })))).toEqual(['verify']);
    expect(kinds(ladder({ ...lib, meanings: [] }, 'recog', fakeRec(State.Review, 30)))).toEqual(['flip']);
  });

  it('listen, tone, cloze, recall (build only for ≥ 2 characters once recall S ≥ 10 d)', () => {
    expect(kinds(ladder(lib, 'listen', fakeRec(State.Review, 3)))).toEqual(['listenpick', 'listen']);
    expect(kinds(ladder(lib, 'tone', undefined))).toEqual(['tone']);
    expect(kinds(ladder(lib, 'cloze', undefined))).toEqual(['cloze']);
    expect(kinds(ladder(lib, 'recall', undefined))).toEqual(['reverse']);
    expect(kinds(ladder(lib, 'recall', fakeRec(State.Review, 9.9)))).toEqual(['reverse']);
    expect(kinds(ladder(lib, 'recall', fakeRec(State.Review, 10)))).toEqual(['reverse', 'build']);
    expect(kinds(ladder(WORDS[9], 'recall', fakeRec(State.Review, 50)))).toEqual(['reverse']); // 是: one character
    expect(kinds(ladder(WORDS[16], 'recall', fakeRec(State.Review, 50)))).toEqual(['reverse']); // 卡拉OK: not all Han
  });

  it('S > 7 d shows meaning about 80% of the time; pickKind avoids the previous kind when it can', () => {
    const rnd = seededRandom(3);
    const choices = ladder(lib, 'recog', fakeRec(State.Review, 20));
    let meaning = 0;
    for (let i = 0; i < 2000; i++) if (pickKind(choices, null, rnd) === 'meaning') meaning++;
    expect(meaning / 2000).toBeGreaterThan(0.75);
    expect(meaning / 2000).toBeLessThan(0.85);
    for (let i = 0; i < 50; i++) expect(pickKind(choices, 'meaning', rnd)).toBe('flip');
    expect(pickKind([{ kind: 'tone', weight: 1 }], 'tone', rnd)).toBe('tone'); // no choice
  });
});

/* ───────────── unlocks ───────────── */

describe('unlocks', () => {
  it('tone at recog S ≥ 3 d (not for all-neutral words), recall at S ≥ 4 d', async () => {
    const { engine, clock } = await makeEngine();
    const now = clock.now();
    seed(engine, id(1), 'recog', 2.99, now + 2 * DAY);
    seed(engine, id(2), 'recog', 3, now + 2 * DAY);
    seed(engine, id(4), 'recog', 3.99, now + 2 * DAY);
    seed(engine, id(7), 'recog', 4, now + 2 * DAY);
    seed(engine, id(16), 'recog', 50, now + 2 * DAY); // 的: neutral tone only
    const c = coreOf(engine);
    const w = (n: number) => engine.word(id(n))!;
    expect(isUnlocked(c, w(1), 'tone')).toBe(false);
    expect(isUnlocked(c, w(2), 'tone')).toBe(true);
    expect(isUnlocked(c, w(16), 'tone')).toBe(false);
    expect(isUnlocked(c, w(4), 'recall')).toBe(false);
    expect(isUnlocked(c, w(7), 'recall')).toBe(true);
    expect(isUnlocked(c, w(16), 'recall')).toBe(true);
    expect(isUnlocked(c, w(9), 'tone')).toBe(false); // no recog card
  });

  it('build joins reverse once the recall card reaches S ≥ 10 d', async () => {
    const { engine, clock } = await makeEngine();
    const now = clock.now();
    seed(engine, id(1), 'recog', 30, now + 5 * DAY);
    seed(engine, id(1), 'recall', 9.9, now - 1000);
    expect(kinds(ladderKinds(coreOf(engine), engine.word(id(1))!, 'recall', true))).toEqual(['reverse']);
    seed(engine, id(1), 'recall', 10, now - 1000, now - 20 * DAY);
    expect(kinds(ladderKinds(coreOf(engine), engine.word(id(1))!, 'recall', true))).toEqual(['reverse', 'build']);
  });
});

/* ───────────── builders ───────────── */

describe('card builders', () => {
  it('meaning: 4 distinct English options, the right one at `answer`, distractors level ±1 and same POS', async () => {
    const { engine } = await makeEngine();
    const c = coreOf(engine);
    for (let i = 0; i < 20; i++) {
      const card = buildMeaning(c, engine.word(id(1))!)!;
      expect(card.kind).toBe('meaning');
      if (card.kind !== 'meaning') return;
      expect(card.cardId).toBe(`${id(1)}:recog`);
      expect(card.options).toHaveLength(4);
      expect(new Set(card.options.map((o) => o.toLowerCase())).size).toBe(4);
      expect(card.options[card.answer]).toBe('library');
      for (const o of card.options.filter((x) => x !== 'library')) {
        const src = WORDS.filter((w) => meaningText(w) === o);
        expect(src.some((w) => Math.abs(w.level - 2) <= 1 && w.pos === 'N')).toBe(true);
      }
      // 餐廳 and 飯館 both mean "restaurant": never both
      expect(card.options.filter((o) => o === 'restaurant').length).toBeLessThanOrEqual(1);
    }
  });

  it('reverse: 4 look-alike words sharing a character, never two with the same hanzi', async () => {
    const { engine } = await makeEngine();
    const c = coreOf(engine);
    for (let i = 0; i < 20; i++) {
      const card = buildReverse(c, engine.word(id(1))!)!;
      expect(card.kind).toBe('reverse');
      if (card.kind !== 'reverse') return;
      expect(card.cardId).toBe(`${id(1)}:recall`);
      expect(card.options).toHaveLength(4);
      expect(card.options.map((w) => w.id)).toContain(id(1));
      expect(new Set(card.options.map((w) => w.hanzi)).size).toBe(4);
      for (const o of card.options) expect([...o.hanzi].some((ch) => '圖書館'.includes(ch))).toBe(true);
    }
    // 餐廳 "restaurant": 飯館 also means restaurant, so it is never an option
    for (let i = 0; i < 20; i++) {
      const card = buildReverse(c, engine.word(id(4))!)!;
      if (card.kind !== 'reverse') throw new Error('kind');
      expect(card.options.map((w) => w.id)).not.toContain(id(6));
    }
  });

  it('listenpick: sound-alike words first (same toneless pinyin), never an exact homophone', async () => {
    const { engine } = await makeEngine();
    const c = coreOf(engine);
    for (let i = 0; i < 20; i++) {
      const card = buildListenPick(c, engine.word(id(10))!)!; // 是 shì
      expect(card.kind).toBe('listenpick');
      if (card.kind !== 'listenpick') return;
      expect(card.cardId).toBe(`${id(10)}:listen`);
      expect(card.audioUrl).toBe(`/content/audio/w/${id(10)}.m4a`);
      expect(card.options).toHaveLength(4);
      expect(new Set(card.options.map((w) => w.hanzi)).size).toBe(4);
      const ids = card.options.map((w) => w.id);
      expect(ids).toContain(id(10));
      expect(ids).not.toContain(id(11)); // 事 shì: same sound
      expect(ids).not.toContain(id(14)); // 試 shì
      expect(ids).toContain(id(12)); // 時 shí
      expect(ids).toContain(id(13)); // 十 shí
    }
  });

  it('tone: only for words with a real tone', async () => {
    const { engine } = await makeEngine();
    expect(buildTone(engine.word(id(16))!)).toBeNull(); // 的
    expect(buildTone(engine.word(id(18))!)).toEqual({ kind: 'tone', cardId: `${id(18)}:tone`, word: engine.word(id(18)) });
    expect(buildTone(engine.word(id(17))!)?.kind).toBe('tone'); // 卡拉OK: kǎ lā graded, OK ignored
  });

  it('build: the characters + 2–4 look-alike / same-sound distractors, no duplicates of the right ones', async () => {
    const { engine } = await makeEngine();
    const c = coreOf(engine);
    expect(buildDistractorCount(2)).toBe(4);
    expect(buildDistractorCount(3)).toBe(3);
    expect(buildDistractorCount(4)).toBe(2);
    expect(buildDistractorCount(6)).toBe(2);
    for (let i = 0; i < 20; i++) {
      const card = buildBuild(c, engine.word(id(1))!)!;
      if (card.kind !== 'build') throw new Error('kind');
      expect(card.cardId).toBe(`${id(1)}:recall`);
      expect(card.tiles).toHaveLength(6);
      const dis = card.tiles.filter((t) => !'圖書館'.includes(t));
      expect(dis).toHaveLength(3);
      for (const ch of '圖書館') expect(card.tiles.filter((t) => t === ch)).toHaveLength(1);
      // 管 (same sound + shared part 官), 飯 / 餐 (same radical 食)
      expect(new Set(dis)).toEqual(new Set(['管', '飯', '餐']));
    }
    const thanks = buildBuild(c, engine.word(id(18))!)!; // 謝謝: repeated character kept twice
    if (thanks.kind !== 'build') throw new Error('kind');
    expect(thanks.tiles.filter((t) => t === '謝')).toHaveLength(2);
    expect(thanks.tiles).toHaveLength(6);
    expect(new Set(thanks.tiles.filter((t) => t !== '謝')).size).toBe(4);
    expect(buildBuild(c, engine.word(id(17))!)).toBeNull(); // 卡拉OK
    expect(buildBuild(c, engine.word(id(10))!)).toBeNull(); // one character
  });
});

/* ───────────── grading (§10 table) ───────────── */

describe('auto-grading (§10)', () => {
  const tones2 = { kind: 'tone' as const, word: { tones: [4, 5] as Tone[] } };
  const tones1 = { kind: 'tone' as const, word: { tones: [1] as Tone[] } };
  it('① flip: Forgot = Again, Got it = Good, too easy = Easy', () => {
    expect(outcomeGrade({ kind: 'flip' }, { kind: 'flip', grade: 1, ms: 1 })).toBe(1);
    expect(outcomeGrade({ kind: 'flip' }, { kind: 'flip', grade: 3, ms: 1 })).toBe(3);
    expect(outcomeGrade({ kind: 'flip' }, { kind: 'flip', grade: 4, ms: 1 })).toBe(4);
  });
  it('③④⑤ choice: wrong = Again, right but > 10 s or ≥ 2 replays = Hard, right = Good, never Easy', () => {
    for (const kind of ['meaning', 'reverse', 'listenpick'] as const) {
      expect(outcomeGrade({ kind }, { kind: 'choice', correct: false, ms: 500 })).toBe(1);
      expect(outcomeGrade({ kind }, { kind: 'choice', correct: true, ms: 500, replays: 0 })).toBe(3);
      expect(outcomeGrade({ kind }, { kind: 'choice', correct: true, ms: 10_000 })).toBe(3);
      expect(outcomeGrade({ kind }, { kind: 'choice', correct: true, ms: 10_001 })).toBe(2);
      expect(outcomeGrade({ kind }, { kind: 'choice', correct: true, ms: 2000, replays: 2 })).toBe(2);
      expect(outcomeGrade({ kind }, { kind: 'choice', correct: true, ms: 2000, replays: 1 })).toBe(3);
    }
    // the old listen and cloze keep their §3 rules
    expect(outcomeGrade({ kind: 'listen' }, { kind: 'choice', correct: true, ms: 2000, replays: 0 })).toBe(4);
    expect(outcomeGrade({ kind: 'cloze' }, { kind: 'choice', correct: true, ms: 12_000 })).toBe(3);
  });
  it('⑥ tone: all right = Good, one wrong of ≥ 2 = Hard, otherwise Again; non-Han ignored', () => {
    expect(outcomeGrade(tones2, { kind: 'tone', picked: [4, 5], ms: 1 })).toBe(3);
    expect(outcomeGrade(tones2, { kind: 'tone', picked: [4, 1], ms: 1 })).toBe(2);
    expect(outcomeGrade(tones2, { kind: 'tone', picked: [2, 1], ms: 1 })).toBe(1);
    expect(outcomeGrade(tones2, { kind: 'tone', picked: [4], ms: 1 })).toBe(2); // a missing pick is wrong
    expect(outcomeGrade(tones1, { kind: 'tone', picked: [1], ms: 1 })).toBe(3);
    expect(outcomeGrade(tones1, { kind: 'tone', picked: [2], ms: 1 })).toBe(1);
    const ok = { kind: 'tone' as const, word: { tones: [3, 1, 0, 0] as Tone[] } };
    expect(outcomeGrade(ok, { kind: 'tone', picked: [3, 1], ms: 1 })).toBe(3);
  });
  it('⑦ build: no mistakes = Good, 1 wrong tap = Hard, ≥ 2 or gave up = Again', () => {
    expect(outcomeGrade({ kind: 'build' }, { kind: 'build', correct: true, mistakes: 0, ms: 1 })).toBe(3);
    expect(outcomeGrade({ kind: 'build' }, { kind: 'build', correct: true, mistakes: 1, ms: 1 })).toBe(2);
    expect(outcomeGrade({ kind: 'build' }, { kind: 'build', correct: true, mistakes: 2, ms: 1 })).toBe(1);
    expect(outcomeGrade({ kind: 'build' }, { kind: 'build', correct: false, mistakes: 0, ms: 1 })).toBe(1);
  });
});

/* ───────────── sessions and decks ───────────── */

/** Answers every card (1 s apart, so the log order is the answer order) until the session ends. */
async function drain(
  s: Awaited<ReturnType<EngineImplementation['session']>>,
  c: ReturnType<typeof clock>,
  max = 80,
  outcome = rightOutcome,
) {
  const served: Card[] = [];
  for (let i = 0; i < max; i++) {
    const card = await s.next();
    if (!card) break;
    served.push(card);
    c.advance(1000);
    await s.answer(card, outcome(card));
  }
  return served;
}

describe('cards session', () => {
  it('today deck: due cards with intros paced in (newPerDay respected); plan counts match', async () => {
    const { engine, clock } = await makeEngine();
    await engine.setSettings({ newPerDay: 2 });
    const now = clock.now();
    for (const n of [19, 20, 21]) seed(engine, id(n), 'recog', 1.5, now - 1000);
    const plan = await engine.today();
    expect(plan.steps.find((s) => s.id === 'review')!.total).toBe(3);
    expect(plan.steps.find((s) => s.id === 'new')!.total).toBe(2);
    const s = await engine.session('cards');
    expect(s.mode).toBe('cards');
    expect(s.total()).toBe(5);
    const served = await drain(s, clock);
    const firstFour = served.slice(0, 4).map((c) => c.kind);
    expect(firstFour.slice(0, 3)).not.toContain('intro');
    expect(firstFour[3]).toBe('intro');
    expect(served.filter((c) => c.kind === 'intro')).toHaveLength(2);
    // "Learn it" comes back as a flip in the same session
    const introduced = served.filter((c) => c.kind === 'intro').map((c) => c.word.id);
    for (const w of introduced) expect(served.some((c) => c.kind === 'flip' && c.word.id === w)).toBe(true);
    const sum = s.finish();
    expect(sum.newWords).toBe(2);
    expect(sum.bestCombo).toBeGreaterThanOrEqual(3);
    expect(sum.xp).toBe(engine.fun().xpToday);
    const after = await engine.today();
    expect(after.steps.find((s) => s.id === 'new')!.note).toBe('Done for today');
  });

  it('never shows the same kind twice in a row when another card could go next', async () => {
    const { engine, clock } = await makeEngine({ seed: 11 });
    await engine.setSettings({ newPerDay: 0 });
    const now = clock.now();
    const toneWords = [1, 2, 4, 7, 8, 9];
    const flipWords = [19, 20, 21, 22, 23, 24];
    for (const n of toneWords) {
      seed(engine, id(n), 'recog', 5, now + 3 * DAY);
      seed(engine, id(n), 'tone', 2, now - 1000);
    }
    for (const n of flipWords) seed(engine, id(n), 'recog', 0.5, now - 1000);
    const s = await engine.session('cards', { size: 20 });
    const served = await drain(s, clock);
    expect(served).toHaveLength(12);
    expect(served.filter((c) => c.kind === 'tone')).toHaveLength(6);
    for (let i = 1; i < served.length; i++) expect(served[i].kind).not.toBe(served[i - 1].kind);
  });

  it('newly unlocked types join the today deck (one per word), counted in the plan', async () => {
    const { engine, clock } = await makeEngine();
    await engine.setSettings({ newPerDay: 0 });
    const now = clock.now();
    seed(engine, id(1), 'recog', 5, now + 2 * DAY); // unlocks listen, tone, recall
    seed(engine, id(2), 'recog', 5, now + 2 * DAY);
    seed(engine, id(2), 'tone', 2, now - 1000); // due: siblings of word 2 stay out
    const plan = await engine.today();
    expect(plan.steps.find((s) => s.id === 'review')!.total).toBe(2);
    const s = await engine.session('cards');
    const served = await drain(s, clock);
    expect([...new Set(served.map((c) => c.word.id))].sort()).toEqual([id(1), id(2)]);
    expect(served.find((c) => c.word.id === id(1))!.kind).toMatch(/^(listenpick|listen)$/);
  });

  it('red deck: Don\'t-know words, newest mark first, card-less ones as intros; the Hard cap applies', async () => {
    const { engine, clock } = await makeEngine();
    const now = clock.now();
    seed(engine, id(19), 'recog', 5, now + 3 * DAY);
    await engine.mark(id(20), false, 'test');
    clock.advance(1000);
    await engine.mark(id(19), false, 'test'); // started card → due now, next grade capped at Hard
    clock.advance(1000);
    await engine.mark(id(21), false, 'test');
    clock.advance(1000);
    const s = await engine.session('cards', { deck: { kind: 'red' } });
    expect(s.total()).toBe(3);
    const c1 = (await s.next())!;
    expect(c1.word.id).toBe(id(19));
    const r1 = await s.answer(c1, rightOutcome(c1));
    expect(r1).toMatchObject({ grade: 2, capped: true });
    const rest = await drain(s, clock);
    const intros = rest.filter((c) => c.kind === 'intro').map((c) => c.word.id);
    expect(intros).toEqual([id(21), id(20)]);
    expect(rest.every((c) => [id(19), id(20), id(21)].includes(c.word.id))).toBe(true);
  });

  it('level and topic decks: only that level/topic, due first, then new words', async () => {
    const { engine, clock } = await makeEngine();
    const now = clock.now();
    seed(engine, id(8), 'recog', 1.5, now - 1000); // level 0, 教育
    seed(engine, id(1), 'recog', 1.5, now - 1000); // level 2
    const s = await engine.session('cards', { deck: { kind: 'level', level: 0 }, size: 3 });
    expect(s.total()).toBe(3);
    const served = await drain(s, clock);
    expect(served[0].word.id).toBe(id(8));
    expect(served[0].kind).not.toBe('intro');
    expect(served.filter((c) => c.kind === 'intro')).toHaveLength(2);
    expect(served.every((c) => c.word.level === 0)).toBe(true);
    expect(served.some((c) => c.word.id === id(1))).toBe(false);

    const t = await engine.session('cards', { deck: { kind: 'topic', topic: '飲食' }, size: 4 });
    const tServed = await drain(t, clock);
    expect(tServed.length).toBeGreaterThan(0);
    expect(tServed.every((c) => c.word.topic === '飲食')).toBe(true);
  });

  it('keeps the peek cap, suspend and sibling burying', async () => {
    const { engine, clock } = await makeEngine();
    const now = clock.now();
    await engine.setSettings({ newPerDay: 0 });
    seed(engine, id(19), 'recog', 10, now - 1000);
    seed(engine, id(20), 'recog', 10, now - 1000);
    seed(engine, id(21), 'recog', 10, now + 5 * DAY);
    seed(engine, id(21), 'tone', 5, now - 1000);
    engine.internals.srs.add([ev({ ts: now - 500, cardId: `${id(20)}:recog`, kind: 'suspend' })]);
    // word 21: its recog card was reviewed today → the tone card is buried
    engine.internals.srs.add([ev({ ts: now - 400, cardId: `${id(21)}:recog`, kind: 'review', grade: 3, ex: 'flip' })]);
    await engine.peek(id(19), 'test');
    const s = await engine.session('cards');
    const c = (await s.next())!;
    expect(c.word.id).toBe(id(19));
    expect(await s.answer(c, rightOutcome(c))).toMatchObject({ grade: 2, capped: true });
    expect(await s.next()).toBeNull();
  });

  it('logs Cards kinds as server-accepted exercises with data.k, and stores the combo', async () => {
    const { engine, clock } = await makeEngine();
    await engine.setSettings({ newPerDay: 0 });
    const now = clock.now();
    for (const n of [1, 2, 4, 5, 7, 8, 9]) {
      seed(engine, id(n), 'recog', 30, now + 9 * DAY);
      seed(engine, id(n), 'recall', 12, now - 1000);
      seed(engine, id(n), 'tone', 5, now + 9 * DAY);
      seed(engine, id(n), 'listen', 5, now + 9 * DAY);
    }
    for (const n of [10, 12, 13]) {
      seed(engine, id(n), 'recog', 30, now + 9 * DAY);
      seed(engine, id(n), 'listen', 5, now - 1000);
      seed(engine, id(n), 'tone', 5, now + 9 * DAY);
      seed(engine, id(n), 'recall', 5, now + 9 * DAY);
    }
    for (const n of [19, 20]) seed(engine, id(n), 'recog', 30, now - 1000);
    const s = await engine.session('cards', { size: 30 });
    const served = await drain(s, clock);
    const kindsSeen = new Set(served.map((c) => c.kind));
    for (const k of ['reverse', 'build', 'listenpick']) expect(kindsSeen.has(k as Card['kind'])).toBe(true);
    const counter = (e: { id: string }) => Number(e.id.slice(e.id.lastIndexOf('-') + 1));
    const reviews = engine.internals.srs
      .allEvents()
      .filter((e) => e.kind === 'review')
      .sort((a, b) => counter(a) - counter(b));
    expect(reviews).toHaveLength(served.length);
    let combo = 0;
    for (const e of reviews) {
      expect(typeof cleanEvent(e)).toBe('object'); // the server would store it
      combo++;
      expect(e.data?.combo).toBe(combo);
    }
    const ks = new Set(reviews.map((e) => e.data?.k).filter(Boolean));
    expect(ks.has('reverse') && ks.has('build') && ks.has('listenpick')).toBe(true);
    expect(reviews.find((e) => e.data?.k === 'build')!.ex).toBe('write');
    const sum = s.finish();
    expect(sum.bestCombo).toBe(served.length);
    // 10 per right answer, +5 from the 5th in a row
    expect(sum.xp).toBe(served.length * 10 + Math.max(0, served.length - 4) * 5);
  });
});

/* ───────────── XP, streak, match round ───────────── */

describe('fun numbers', () => {
  it('XP and best combo replay identically on a second device after sync', async () => {
    const server = new FakeServer();
    const start = local(2026, 12, 18, 10);
    server.now = () => start;
    const a = await makeEngine({ start, server });
    await a.engine.setSettings({ newPerDay: 4 });
    const s = await a.engine.session('cards');
    let n = 0;
    await drain(s, a.clock, 80, (card) => (card.kind !== 'intro' && ++n === 3 ? wrongOutcome(card) : rightOutcome(card)));
    const sum = s.finish();
    const funA = a.engine.fun();
    expect(funA.xpToday).toBe(sum.xp);
    expect(funA.xpTotal).toBe(sum.xp);
    expect(funA.bestComboToday).toBe(sum.bestCombo);
    expect(funA.streakDays).toBe(1);
    // 4 new words (15 each) + 2 for the wrong one + 10 per right answer
    expect(sum.xp).toBeGreaterThanOrEqual(4 * 15 + 2 + 10);
    expect((await a.engine.sync()).ok).toBe(true);

    const b = await makeEngine({ start: start + MIN, server });
    expect((await b.engine.sync()).ok).toBe(true);
    expect(b.engine.fun()).toEqual(a.engine.fun());
    expect(b.engine.internals.srs.xpTotal).toBe(a.engine.internals.srs.xpTotal);
  });

  it('streak days follow 04:00 study days; yesterday keeps the streak alive until today ends', async () => {
    const { engine, clock } = await makeEngine({ start: local(2026, 12, 18, 11) });
    const r = (ts: number, w: number) => ev({ ts, cardId: `${id(w)}:recog`, kind: 'review', grade: 3, ex: 'flip' });
    engine.internals.srs.add([
      r(local(2026, 12, 16, 23), 1), // study day 16
      r(local(2026, 12, 18, 3, 30), 2), // still study day 17
      r(local(2026, 12, 18, 10), 3), // study day 18
    ]);
    expect(engine.fun().streakDays).toBe(3);
    clock.set(local(2026, 12, 18, 3, 50));
    expect(engine.fun().streakDays).toBe(2);
    clock.set(local(2026, 12, 19, 10));
    expect(engine.fun().streakDays).toBe(3); // today not answered yet
    expect(engine.fun().xpToday).toBe(0);
    clock.set(local(2026, 12, 20, 10));
    expect(engine.fun().streakDays).toBe(0);
    clock.set(local(2026, 12, 18, 11));
    expect(engine.fun()).toMatchObject({ xpToday: 10, xpTotal: 30, bestComboToday: 0 });
  });

  it('matchRound: words answered in the last ~30 minutes, topped up with learning words; null when too few', async () => {
    const { engine, clock } = await makeEngine();
    expect(engine.matchRound(5)).toBeNull();
    const now = clock.now();
    const r = (ts: number, w: number) => ev({ ts, cardId: `${id(w)}:recog`, kind: 'review', grade: 3, ex: 'flip' });
    seed(engine, id(1), 'recog', 20, now - DAY, now - 20 * DAY); // a Review card: answered 40 min ago, not learning
    engine.internals.srs.add([
      ev({ ts: now - 120 * MIN, cardId: `${id(22)}:recog`, kind: 'review', grade: 3, ex: 'intro', data: { known: false } }),
      r(now - 40 * MIN, 1),
      r(now - 20 * MIN, 7),
      r(now - 15 * MIN, 8),
      r(now - 10 * MIN, 10),
      r(now - 5 * MIN, 15),
      r(now - 4 * MIN, 15),
    ]);
    const m = engine.matchRound(5)!;
    expect(m.pairs).toHaveLength(5);
    const ids = m.pairs.map((p) => p.wordId).sort();
    expect(ids).toEqual([id(7), id(8), id(10), id(15), id(22)].sort());
    expect(m.pairs.find((p) => p.wordId === id(7))).toEqual({ wordId: id(7), hanzi: '學生', meaning: 'student' });
    expect(engine.matchRound(3)!.pairs.map((p) => p.wordId).sort()).toEqual([id(8), id(10), id(15)].sort());
  });

  it('topics(): every topic with its word count, in list order', async () => {
    const { engine } = await makeEngine();
    const t = engine.topics();
    expect(t[0]).toEqual({ topic: '學校', words: 3 });
    expect(t.find((x) => x.topic === '飲食')).toEqual({ topic: '飲食', words: 5 });
    expect(t.reduce((a, x) => a + x.words, 0)).toBe(WORDS.filter((w) => w.topic).length);
  });
});

/* ───────────── performance ───────────── */

describe('performance', () => {
  it('builds and serves a 25-card session in < 50 ms with 10k events (7.5k-word pack)', async () => {
    const syn = syntheticPack(7500);
    const start = local(2026, 12, 18, 10);
    const { engine } = await makeEngine({ start, content: packFetch(syn).fetch });
    const rnd = seededRandom(5);
    const events = [];
    const words = syn.words.slice(0, 1500);
    for (const [i, w] of words.entries())
      events.push(ev({ ts: start - 60 * DAY + i, cardId: `${w.id}:recog`, kind: 'review', grade: 3, ex: 'intro', data: { known: false } }));
    for (let i = 0; events.length < 10_000; i++) {
      const w = words[Math.floor(rnd() * words.length)];
      const type = (['recog', 'recog', 'listen', 'tone', 'recall'] as const)[i % 5];
      events.push(ev({ ts: start - 59 * DAY + i * 500_000, cardId: `${w.id}:${type}`, kind: 'review', grade: rnd() < 0.85 ? 3 : 1 }));
    }
    engine.internals.srs.add(events);
    expect(engine.internals.srs.size).toBe(10_000);
    // the pack index is built once per loaded pack (not per session)
    let t = performance.now();
    packIndex(coreOf(engine).pack);
    expect(performance.now() - t).toBeLessThan(100);

    // best of 3 runs, so a busy machine (all test files at once) doesn't fail a real 50 ms budget
    let ms = Infinity;
    for (let run = 0; run < 3 && ms >= 50; run++) {
      t = performance.now();
      const s = await engine.session('cards', { size: 25 });
      const kinds = new Set<string>();
      let served = 0;
      for (let i = 0; i < 25; i++) {
        const c = await s.next();
        if (!c) break;
        served++;
        kinds.add(c.kind);
        s.skip(c);
      }
      ms = Math.min(ms, performance.now() - t);
      expect(served).toBe(25);
      expect(kinds.size).toBeGreaterThanOrEqual(4);
    }
    expect(ms).toBeLessThan(50);

    // Home and the Cards tab recompute decks() after every change (§11): ~15 ms alone
    let dm = Infinity;
    for (let run = 0; run < 3 && dm >= 60; run++) {
      t = performance.now();
      const d = engine.decks();
      dm = Math.min(dm, performance.now() - t);
      expect(d.today.words).toBe(7500);
    }
    if (process.env.PERF_LOG) console.log(`decks(): ${dm.toFixed(1)} ms`);
    expect(dm).toBeLessThan(60);
  });
});
