import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { createEngine, type EngineImplementation } from './index';
import { isUnlocked, meaningText, newWordBudget, type Core } from './session';
import { clock, ev, FakeServer, local, packFetch, router, syntheticPack, uniqueDb, ACCESS_CODE } from './testutil';
import type { AnswerEvent, Card, CardId, CardType } from './types';

const DAY = 86_400_000;
const MIN = 60_000;
const engines: EngineImplementation[] = [];

afterEach(() => {
  for (const e of engines.splice(0)) e.dispose();
});

function seededRandom(seed = 42) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
}

async function makeEngine(
  o: { start?: number; server?: FakeServer | null; content?: typeof fetch; code?: string | null } = {},
) {
  const c = clock(o.start ?? local(2026, 12, 18, 10));
  const server = o.server === undefined ? new FakeServer() : o.server;
  const engine = createEngine({
    fetch: router(server, o.content),
    dbName: uniqueDb('engine'),
    now: c.now,
    random: seededRandom(),
    autoSync: false,
  });
  engines.push(engine);
  await engine.init();
  if (o.code !== null) await engine.setSettings({ accessCode: o.code ?? ACCESS_CODE });
  return { engine, clock: c, server };
}

function seedEvents(wordIds: string[], at: number, stability: number, due: number, type: CardType = 'recog'): AnswerEvent[] {
  return wordIds.map((w, i) =>
    ev({ id: `seed-${w}-${type}-${at}-${i}`, ts: at, cardId: `${w}:${type}` as CardId, kind: 'seed', data: { stability, difficulty: 5, due } }),
  );
}

function core(engine: EngineImplementation, now: () => number): Core {
  // Minimal Core view for pure helpers.
  return {
    srs: engine.internals.srs,
    pack: (engine as unknown as { pack: Core['pack'] }).pack,
    now,
    random: Math.random,
    settings: () => engine.settings(),
    status: () => null,
    answer: () => Promise.reject(new Error('n/a')),
    sessionFinished: () => undefined,
  };
}

describe('new words', () => {
  it('introduces at the frontier; learning steps come back in-session', async () => {
    const { engine, clock } = await makeEngine();
    await engine.setSettings({ newPerDay: 3 });
    const s = await engine.session('new');
    expect(s.total()).toBe(3);
    const c1 = (await s.next())!;
    expect(c1.kind).toBe('intro');
    expect(c1.word.id).toBe('w00001'); // level 0, first topic, first in list
    expect(await s.next()).toBe(c1); // idempotent until answered
    const r1 = await s.answer(c1, { kind: 'intro', known: false });
    expect(r1).toMatchObject({ grade: 3, interval: '10m', again: true, capped: false });

    const c2 = (await s.next())!;
    expect(c2.kind).toBe('intro');
    await s.answer(c2, { kind: 'intro', known: false });
    const c3 = (await s.next())!;
    await s.answer(c3, { kind: 'intro', known: false });

    // no intros left → learning cards within the learn-ahead window come back
    clock.advance(2 * MIN);
    const back = (await s.next())!;
    expect(back.kind).toBe('flip');
    expect(back.cardId).toBe(c1.cardId);
    if (back.kind === 'flip') expect(back.isNew).toBe(true);
    const r = await s.answer(back, { kind: 'flip', grade: 3, ms: 4000 });
    expect(r.again).toBe(false); // graduated
    expect(s.done()).toBe(4);
    const summary = s.finish();
    expect(summary).toMatchObject({ mode: 'new', answered: 4, newWords: 3 });
    expect(await s.next()).toBeNull();
  });

  it('"I know it" does not count toward newPerDay; at most 3 × newPerDay intros a day', async () => {
    const { engine } = await makeEngine();
    await engine.setSettings({ newPerDay: 2 });
    const s = await engine.session('new');
    // 2 known intros: still 2 new left
    for (let i = 0; i < 2; i++) await s.answer((await s.next())!, { kind: 'intro', known: true });
    expect((await engine.today()).newLeft).toBe(2);
    // known intros up to 3 × 2 = 6 total
    for (let i = 0; i < 4; i++) {
      const c = (await s.next())!;
      expect(c.kind).toBe('intro');
      await s.answer(c, { kind: 'intro', known: true });
    }
    const plan = await engine.today();
    expect(plan.newLeft).toBe(0);
    expect(await s.next()).toBeNull();
  });

  it('newPerDay counts "learn it" intros', async () => {
    const { engine } = await makeEngine();
    await engine.setSettings({ newPerDay: 2 });
    const s = await engine.session('new');
    await s.answer((await s.next())!, { kind: 'intro', known: false });
    expect((await engine.today()).newLeft).toBe(1);
    await s.answer((await s.next())!, { kind: 'intro', known: false });
    const plan = await engine.today();
    expect(plan.newLeft).toBe(0);
    expect(plan.steps.find((x) => x.id === 'new')).toMatchObject({ done: 2, total: 2, status: 'done' });
  });

  it('the daily budget resets at 04:00, not at midnight', async () => {
    const { engine, clock } = await makeEngine({ start: local(2026, 12, 18, 23, 30) });
    await engine.setSettings({ newPerDay: 1 });
    const s = await engine.session('new');
    await s.answer((await s.next())!, { kind: 'intro', known: false });
    expect((await engine.today()).newLeft).toBe(0);
    clock.set(local(2026, 12, 19, 3, 59));
    expect((await engine.today()).day).toBe('2026-12-18');
    expect((await engine.today()).newLeft).toBe(0);
    clock.set(local(2026, 12, 19, 4, 0));
    const plan = await engine.today();
    expect(plan.day).toBe('2026-12-19');
    expect(plan.newLeft).toBe(1);
  });

  it('throttles new words by tomorrow’s forecast: > 150 → 5, > 250 → 0', async () => {
    const syn = syntheticPack(600);
    const start = local(2026, 12, 18, 10);
    const yesterday = start - DAY;
    const tomorrowNoon = start + DAY + 2 * 3_600_000;

    const { engine } = await makeEngine({ start, content: packFetch(syn).fetch });
    const ids = syn.words.map((w) => w.id);
    engine.internals.srs.add(seedEvents(ids.slice(0, 150), yesterday, 10, tomorrowNoon));
    let b = newWordBudget(core(engine, () => start), start);
    expect(b.tomorrow).toBe(150);
    expect(b.left).toBe(20);
    engine.internals.srs.add(seedEvents(ids.slice(150, 151), yesterday, 10, tomorrowNoon));
    expect((await engine.today()).newLeft).toBe(5);
    engine.internals.srs.add(seedEvents(ids.slice(151, 251), yesterday, 10, tomorrowNoon));
    b = newWordBudget(core(engine, () => start), start);
    expect(b.tomorrow).toBe(251);
    const plan = await engine.today();
    expect(plan.newLeft).toBe(0);
    expect(plan.steps[1].note).toMatch(/Paused/);
  });
});

describe('unlocks and burying', () => {
  it('listen at recog S ≥ 2 d, cloze/speak at S ≥ 4 d (cloze needs a sentence)', async () => {
    const syn = syntheticPack(30);
    syn.words[5].sentences = [];
    const start = local(2026, 12, 18, 10);
    const { engine } = await makeEngine({ start, content: packFetch(syn).fetch });
    const cr = core(engine, () => start);
    const w = (i: number) => engine.word(syn.words[i].id)!;
    engine.internals.srs.add([
      ...seedEvents([syn.words[0].id], start - DAY, 1.99, start + DAY),
      ...seedEvents([syn.words[1].id], start - DAY, 2, start + DAY),
      ...seedEvents([syn.words[2].id], start - DAY, 3.99, start + DAY),
      ...seedEvents([syn.words[3].id, syn.words[5].id], start - DAY, 4, start + DAY),
    ]);
    expect(isUnlocked(cr, w(0), 'listen')).toBe(false);
    expect(isUnlocked(cr, w(1), 'listen')).toBe(true);
    expect(isUnlocked(cr, w(1), 'cloze')).toBe(false);
    expect(isUnlocked(cr, w(2), 'cloze')).toBe(false);
    expect(isUnlocked(cr, w(2), 'speak')).toBe(false);
    expect(isUnlocked(cr, w(3), 'cloze')).toBe(true);
    expect(isUnlocked(cr, w(3), 'speak')).toBe(true);
    expect(isUnlocked(cr, w(5), 'cloze')).toBe(false); // no sentence
    expect(isUnlocked(cr, w(5), 'speak')).toBe(true);
    expect(isUnlocked(cr, w(4), 'recog')).toBe(true);
    expect(isUnlocked(cr, w(2), 'recall')).toBe(false); // recall (Cards §10) at recog S ≥ 4 d
    expect(isUnlocked(cr, w(3), 'recall')).toBe(true);
    expect(isUnlocked(cr, w(3), 'write')).toBe(false);
  });

  it('after a review, sibling cards wait until the next study day', async () => {
    const syn = syntheticPack(30);
    const start = local(2026, 12, 18, 10);
    const { engine, clock } = await makeEngine({ start, content: packFetch(syn).fetch });
    const id = syn.words[0].id;
    engine.internals.srs.add([
      ...seedEvents([id], start - 10 * DAY, 10, start - 1000),
      ...seedEvents([id], start - 10 * DAY, 10, start - 1000, 'listen'),
    ]);
    let s = await engine.session('review');
    expect(s.total()).toBe(2);
    const first = (await s.next())!;
    await s.answer(first, first.kind === 'flip' ? { kind: 'flip', grade: 3, ms: 3000 } : { kind: 'choice', correct: true, ms: 4000 });
    expect(await s.next()).toBeNull(); // sibling buried
    expect((await engine.today()).due).toBe(0);
    clock.set(local(2026, 12, 19, 4, 1));
    s = await engine.session('review');
    const second = (await s.next())!;
    expect(second).not.toBeNull();
    expect(second.cardId).not.toBe(first.cardId);
  });
});

describe('review session', () => {
  it('serves lowest retrievability first', async () => {
    const syn = syntheticPack(30);
    const start = local(2026, 12, 18, 10);
    const { engine } = await makeEngine({ start, content: packFetch(syn).fetch });
    const [a, b, c] = syn.words.map((w) => w.id);
    engine.internals.srs.add([
      ...seedEvents([a], start - 5 * DAY, 5, start - 1000), // R ≈ 0.90
      ...seedEvents([b], start - 30 * DAY, 5, start - 1000), // much lower R
      ...seedEvents([c], start - 10 * DAY, 5, start - 1000),
    ]);
    const s = await engine.session('review');
    const order: string[] = [];
    let card: Card | null;
    while ((card = await s.next())) {
      order.push(card.word.id);
      expect(card.kind).toBe('verify'); // seeded, not yet verified
      await s.answer(card, { kind: 'verify', known: true });
    }
    expect(order).toEqual([b, c, a]);
  });

  it('peek caps the next grade at Hard and marks the event', async () => {
    const syn = syntheticPack(30);
    const start = local(2026, 12, 18, 10);
    const { engine, clock } = await makeEngine({ start, content: packFetch(syn).fetch });
    const id = syn.words[0].id;
    engine.internals.srs.add(seedEvents([id], start - 10 * DAY, 10, start - 1000));
    engine.internals.srs.add([ev({ ts: start - 900, id: 'v1', cardId: `${id}:recog`, kind: 'verify', grade: 3, data: { known: true } })]);
    // make it due again
    engine.internals.srs.add(seedEvents([id], start - 800, 10, start - 700).map((e) => ({ ...e, id: 'reseed' })));
    await engine.peek(id, 'test');
    await engine.peek(id, 'test'); // deduped (within 30 s)
    expect(engine.wordState(id).peeks7d).toBe(1);
    clock.advance(MIN);
    const s = await engine.session('review');
    const card = (await s.next())!;
    expect(card.word.id).toBe(id);
    if (card.kind === 'flip') expect(card.intervals[3]).toBe(card.intervals[2]);
    const r = await s.answer(card, card.kind === 'verify' ? { kind: 'verify', known: true } : { kind: 'flip', grade: 4, ms: 1000 });
    expect(r).toMatchObject({ grade: 2, capped: true });
    const last = engine.internals.srs.lastEvent!;
    expect(last.peeked).toBe(true);
    expect(last.grade).toBe(2);
    expect(engine.internals.srs.wordsRec.get(id)!.peekedSinceReview).toBe(false);
  });
});

describe('verify, support and word state', () => {
  it('verify session marks seeded cards verified → support none', async () => {
    const syn = syntheticPack(30);
    const start = local(2026, 12, 18, 10);
    const { engine } = await makeEngine({ start, content: packFetch(syn).fetch });
    const id = syn.words[0].id;
    engine.internals.srs.add(seedEvents([id], start - DAY, 8, start + 7 * DAY));
    expect(engine.supportFor(id)).toBe('faint');
    const s = await engine.session('verify');
    const card = (await s.next())!;
    expect(card.kind).toBe('verify');
    const r = await s.answer(card, { kind: 'verify', known: true });
    expect(r.grade).toBe(3);
    expect(r.faded).toBe(true);
    expect(engine.supportFor(id)).toBe('none');
    expect(engine.wordState(id)).toMatchObject({ support: 'none', cards: [{ type: 'recog', state: 'review' }] });
    await engine.setSettings({ readingMode: 'pinyin' });
    expect(engine.supportFor(id)).toBe('full');
    expect(engine.wordState(id).support).toBe('none'); // table value
    await engine.setSettings({ readingMode: 'hanzi' });
    expect(engine.supportFor(syn.words[9].id)).toBe('none');
  });
});

describe('exercises', () => {
  it('cloze options: 4 words, plausible (level ±1, same POS), never a shared meaning', async () => {
    const syn = syntheticPack(80);
    // word 4 shares a meaning with word 0 → must never be a distractor for it
    syn.words[4].meanings = ['meaning 0'];
    // two words with identical meaning text → at most one of them
    syn.words[8].meanings = ['same thing'];
    syn.words[12].meanings = ['same thing'];
    const start = local(2026, 12, 18, 10);
    const { engine } = await makeEngine({ start, content: packFetch(syn).fetch });
    const target = syn.words[0];
    engine.internals.srs.add(seedEvents([target.id], start - 10 * DAY, 6, start + 10 * DAY));
    for (let round = 0; round < 15; round++) {
      const s = await engine.session('cloze');
      const card = (await s.next())!;
      expect(card.kind).toBe('cloze');
      if (card.kind !== 'cloze') return;
      expect(card.options).toHaveLength(4);
      expect(card.options.map((o) => o.id)).toContain(target.id);
      expect(card.sentence.tokens[card.blank].w).toBe(target.id);
      const ids = card.options.map((o) => o.id);
      expect(ids).not.toContain(syn.words[4].id);
      expect(ids.includes(syn.words[8].id) && ids.includes(syn.words[12].id)).toBe(false);
      const texts = card.options.map((o) => o.meanings[0]);
      expect(new Set(texts).size).toBe(4);
      for (const o of card.options) {
        expect(Math.abs(o.level - target.level)).toBeLessThanOrEqual(1);
        expect(o.pos).toBe(target.pos);
      }
      // distractors never come from the sentence itself
      const inSentence = card.sentence.tokens.map((t) => t.w).filter((x) => x && x !== target.id);
      for (const x of inSentence) expect(ids).not.toContain(x);
    }
  });

  it('listening options: 4 distinct English strings with the right answer index', async () => {
    const syn = syntheticPack(80);
    const start = local(2026, 12, 18, 10);
    const { engine } = await makeEngine({ start, content: packFetch(syn).fetch });
    const target = syn.words[0];
    engine.internals.srs.add(seedEvents([target.id], start - 10 * DAY, 6, start + 10 * DAY));
    const s = await engine.session('listening');
    const card = (await s.next())!;
    expect(card.kind).toBe('listen');
    if (card.kind !== 'listen') return;
    expect(card.options).toHaveLength(4);
    expect(new Set(card.options).size).toBe(4);
    expect(card.options[card.answer]).toBe(meaningText(target));
    expect(card.audioUrl).toBe(`/content/audio/w/${target.id}.m4a`);
    const r = await s.answer(card, { kind: 'choice', correct: true, ms: 2000, replays: 0 });
    expect(r.grade).toBe(4);
  });

  it('works on the fixture pack (cloze from real sentences)', async () => {
    const start = local(2026, 12, 18, 10);
    const { engine } = await makeEngine({ start });
    engine.internals.srs.add(seedEvents(['w00009', 'w00010', 'w00003', 'w00011'], start - 10 * DAY, 6, start + 10 * DAY));
    const s = await engine.session('cloze');
    const card = (await s.next())!;
    expect(card.kind).toBe('cloze');
    if (card.kind === 'cloze') {
      expect(card.options).toHaveLength(4);
      expect(new Set(card.options.map((o) => o.id)).size).toBe(4);
    }
  });
});

describe('today plan', () => {
  it('step availability follows /api/status and settings', async () => {
    const server = new FakeServer();
    const { engine } = await makeEngine({ server, code: null });
    let plan = await engine.today();
    const step = (id: string) => plan.steps.find((s) => s.id === id)!;
    expect(plan.steps.map((s) => s.id)).toEqual(['review', 'new', 'speaking', 'talk']);
    expect(plan.minutesPlanned).toBe(60);
    expect(step('review')).toMatchObject({ minutes: 20, status: 'done', available: true });
    expect(step('new')).toMatchObject({ minutes: 15, total: 15, status: 'now' }); // fixture has 15 words
    expect(step('speaking')).toMatchObject({ available: false, note: 'Needs access code' });
    expect(step('talk')).toMatchObject({ available: false, note: 'Needs access code' });

    await engine.setSettings({ accessCode: ACCESS_CODE });
    plan = await engine.today();
    expect(step('speaking')).toMatchObject({ available: false, note: 'Needs speech key' });
    expect(step('talk')).toMatchObject({ available: false, note: 'Needs AI key' });

    server.configured = { sync: true, speech: true, talk: true };
    await engine.setSettings({ accessCode: null });
    await engine.setSettings({ accessCode: ACCESS_CODE });
    plan = await engine.today();
    expect(step('speaking').available).toBe(true);
    expect(step('talk').available).toBe(true);

    await engine.setSettings({ aiEnabled: false });
    plan = await engine.today();
    expect(step('talk')).toMatchObject({ available: false, note: 'AI is off' });
    expect(plan.week).toHaveLength(7);
  });

  it('counts minutes (capped at 60 s per answer) and marks the study day in the week', async () => {
    const start = local(2026, 12, 18, 10); // Friday
    const { engine } = await makeEngine({ start });
    const s = await engine.session('new');
    const c = (await s.next())!;
    await s.answer(c, { kind: 'intro', known: false }); // measured 0 ms
    const flipLike = { kind: 'flip', grade: 3, ms: 5 * MIN } as const;
    const s2 = await engine.session('new');
    const c2 = (await s2.next())!;
    await s2.answer({ ...c2 }, flipLike as never);
    const plan = await engine.today();
    expect(plan.minutesDone).toBe(1);
    expect(plan.week).toEqual([false, false, false, false, true, false, false]);
    const p = await engine.progress();
    expect(p.reviewsToday).toBe(2);
    expect(p.levels[0]).toMatchObject({ index: 0, name: 'Novice 1', total: 13 });
    expect(p.forecast).toHaveLength(7);
  });
});

describe('speaking session', () => {
  it('includes today’s learning words although their siblings were reviewed today', async () => {
    const server = new FakeServer();
    server.configured = { sync: true, speech: true, talk: false };
    const { engine } = await makeEngine({ server });
    const s = await engine.session('new');
    const c = (await s.next())!;
    await s.answer(c, { kind: 'intro', known: false });
    const sp = await engine.session('speaking');
    const card = (await sp.next())!;
    expect(card.kind).toBe('speak');
    if (card.kind === 'speak') expect(card.target).toBe(c.word.hanzi);
    const r = await sp.answer(card, { kind: 'speak', score: 95, tones: 1, ms: 3000 });
    expect(r.grade).toBe(4);
    const plan = await engine.today();
    expect(plan.steps[2]).toMatchObject({ available: true, done: 1, total: 1, status: 'done' });
  });
});

describe('performance (engine)', () => {
  it('an answer updates state in < 20 ms', async () => {
    const syn = syntheticPack(600);
    const start = local(2026, 12, 18, 10);
    const { engine } = await makeEngine({ start, content: packFetch(syn).fetch });
    engine.internals.srs.add(seedEvents(syn.words.slice(0, 500).map((w) => w.id), start - 10 * DAY, 10, start - 1000));
    const s = await engine.session('review');
    const times: number[] = [];
    for (let i = 0; i < 30; i++) {
      const card = (await s.next())!;
      const t0 = performance.now();
      await s.answer(card, card.kind === 'verify' ? { kind: 'verify', known: true } : { kind: 'flip', grade: 3, ms: 2000 });
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const median = times[Math.floor(times.length / 2)];
    console.info(`[perf] engine answer median ${median.toFixed(2)} ms, max ${times[times.length - 1].toFixed(2)} ms`);
    expect(median).toBeLessThan(20);
  });
});

describe('flip cards', () => {
  it('carry an interval text per grade', async () => {
    const { engine, clock } = await makeEngine();
    const s = await engine.session('new');
    const c = (await s.next())!;
    await s.answer(c, { kind: 'intro', known: false });
    clock.advance(11 * MIN);
    const flip = (await s.next())!;
    expect(flip.kind).toBe('flip');
    if (flip.kind === 'flip') expect(flip.intervals).toEqual({ 1: '1m', 2: '6m', 3: '2d', 4: '4d' });
  });
});

describe('peek', () => {
  it('a peek right after a review still counts (dedupe only within one reading)', async () => {
    const syn = syntheticPack(30);
    const start = local(2026, 12, 18, 10);
    const { engine, clock } = await makeEngine({ start, content: packFetch(syn).fetch });
    const id = syn.words[0].id;
    await engine.peek(id, 'a');
    const s = await engine.session('new');
    const c = (await s.next())!;
    expect(c.word.id).toBe(id);
    const r = await s.answer(c, { kind: 'intro', known: true });
    expect(r).toMatchObject({ grade: 2, capped: true }); // "I know it" after peeking → Hard
    clock.advance(1000);
    await engine.peek(id, 'b');
    expect(engine.internals.srs.wordsRec.get(id)!.peekedSinceReview).toBe(true);
    expect(engine.wordState(id).peeks7d).toBe(2);
  });
});
