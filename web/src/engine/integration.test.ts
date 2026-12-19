// Orchestrator additions after Wave 1: talk events, Session.skip, tokenize, Settings.name.
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanEvent } from '../../api/sync';
import { createEngine, type EngineImplementation } from './index';
import { clock, FakeServer, local, router, uniqueDb, ACCESS_CODE } from './testutil';

const engines: EngineImplementation[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose();
});

async function makeEngine(server = new FakeServer(), start = local(2026, 12, 18, 10)) {
  const c = clock(start);
  const engine = createEngine({ fetch: router(server), dbName: uniqueDb('integ'), now: c.now, autoSync: false });
  engines.push(engine);
  await engine.init();
  await engine.setSettings({ accessCode: ACCESS_CODE });
  return { engine, clock: c, server };
}

describe('talk events', () => {
  it('a recorded chat completes the Talk step, adds minutes and marks the day studied', async () => {
    const { engine } = await makeEngine();
    let plan = await engine.today();
    expect(plan.steps.find((s) => s.id === 'talk')!.done).toBe(0);
    await engine.recordTalk({ chatId: 'mj3k2abc-x1y2z', scenario: 'ordering-bubble-tea', messages: 6, ms: 9 * 60_000 });
    plan = await engine.today();
    expect(plan.steps.find((s) => s.id === 'talk')!.done).toBe(1);
    const p = await engine.progress();
    expect(p.minutesToday).toBe(9);
    expect(p.week.some(Boolean)).toBe(true);
    expect(p.reviewsToday).toBe(0);
  });

  it('rejects a chat id the log cannot carry', async () => {
    const { engine } = await makeEngine();
    await expect(engine.recordTalk({ chatId: 'has spaces', scenario: 'x', messages: 3, ms: 1 })).rejects.toThrow();
  });

  it('syncs to another device and passes the server validator', async () => {
    const server = new FakeServer();
    const a = await makeEngine(server);
    const b = await makeEngine(server);
    await a.engine.recordTalk({ chatId: 'abc123', scenario: 'night-market', messages: 4, ms: 5 * 60_000 });
    await a.engine.sync();
    await b.engine.sync();
    expect((await b.engine.today()).steps.find((s) => s.id === 'talk')!.done).toBe(1);
    const stored = server.log.map((x) => x.e).find((e) => e.kind === 'talk')!;
    expect(typeof cleanEvent(stored)).toBe('object');
    expect(cleanEvent({ ...stored, cardId: 'abc123:recog' })).toBe('bad cardId');
    expect(cleanEvent({ ...stored, kind: 'review', grade: 3, cardId: 'abc123:talk' })).toBe('bad cardId');
  });
});

describe('Session.skip', () => {
  it('moves past the served card without grading it', async () => {
    const { engine } = await makeEngine();
    const s = await engine.session('new');
    const first = (await s.next())!;
    expect(await s.next()).toBe(first); // still served until answered or skipped
    s.skip(first);
    const second = (await s.next())!;
    expect(second.cardId).not.toBe(first.cardId);
    expect(s.done()).toBe(0);
    expect(engine.wordState(first.word.id).cards).toHaveLength(0);
  });
});

describe('tokenize', () => {
  it('splits free text into list words, other Han characters and plain runs', async () => {
    const { engine } = await makeEngine();
    const t = engine.tokenize('我喜歡喝茶，你呢？OK');
    expect(t.map((x) => x.t).join('')).toBe('我喜歡喝茶，你呢？OK');
    const like = t.find((x) => x.t === '喜歡')!;
    expect(like.w).toBeDefined();
    expect(like.syl).toEqual(['xǐ', 'huān']);
    expect(like.tones).toEqual([3, 1]);
    const ne = t.find((x) => x.t === '呢')!; // not in the sample pack: no reading known, still a Han token
    expect(ne.w).toBeUndefined();
    expect(ne.syl).toHaveLength(1);
    expect(t.find((x) => x.t.includes('OK'))!.syl).toBeUndefined();
  });
});

describe('settings.name', () => {
  it('defaults to null, trims and clears', async () => {
    const { engine } = await makeEngine();
    expect(engine.settings().name).toBeNull();
    await engine.setSettings({ name: '  Alex ' });
    expect(engine.settings().name).toBe('Alex');
    await engine.setSettings({ name: '' });
    expect(engine.settings().name).toBeNull();
  });
});

describe('Cards follow-ups (orchestrator)', () => {
  it('practice decks keep introducing words after the daily new-word cap', async () => {
    const { engine } = await makeEngine();
    await engine.setSettings({ newPerDay: 1 });
    const today = await engine.session('cards', { deck: { kind: 'today' } });
    const first = (await today.next())!;
    expect(first.kind).toBe('intro');
    await today.answer(first, { kind: 'intro', known: false });
    today.finish();
    const again = await engine.session('cards', { deck: { kind: 'today' } });
    const n = await again.next();
    expect(n === null || n.kind !== 'intro').toBe(true); // today's budget is used up
    const level = await engine.session('cards', { deck: { kind: 'level', level: 0 } });
    // The word just learned may come back first (learning step); after it, the deck still teaches new words.
    const kinds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const c = await level.next();
      if (!c) break;
      kinds.push(c.kind);
      if (c.kind === 'intro') break;
      level.skip(c);
    }
    expect(kinds).toContain('intro');
  });

  it('a right-but-slow answer keeps the combo and earns right-answer XP', async () => {
    const { engine } = await makeEngine();
    const s = await engine.session('cards', { deck: { kind: 'today' } });
    let card = (await s.next())!;
    let combo = 0;
    for (let i = 0; i < 12 && card; i++) {
      if (card.kind === 'intro') await s.answer(card, { kind: 'intro', known: true });
      else if (card.kind === 'flip') { await s.answer(card, { kind: 'flip', grade: 3, ms: 2000 }); combo++; }
      else if ('options' in card) {
        const r = await s.answer(card, { kind: 'choice', correct: true, ms: 15_000 }); // slow → Hard
        expect(r.grade).toBe(2);
        combo++;
      } else s.skip(card);
      card = (await s.next())!;
    }
    expect(s.finish().bestCombo).toBe(combo);
  });
});

describe('decks() (§11)', () => {
  it('counts words per level and topic, follows the plan for today, and tracks learning, red and due', async () => {
    const { engine } = await makeEngine();
    let d = engine.decks();
    const plan = await engine.today();
    expect(d.today.due).toBe(plan.due);
    expect(d.today.fresh).toBe(plan.newLeft);
    const levelWords = d.levels.reduce((n, l) => n + l.words, 0);
    expect(d.today.words).toBe(levelWords);
    expect(d.levels[0].words).toBeGreaterThan(0);
    expect(d.levels[0].fresh).toBe(d.levels[0].words);
    expect(d.levels[0].next.length).toBeGreaterThan(0);
    for (const t of d.topics) expect(t.en).toBeTruthy();

    // learn one new word → it moves from fresh to learning and comes back as due
    const s = await engine.session('cards', { deck: { kind: 'level', level: 0 }, size: 3 });
    const c = (await s.next())!;
    expect(c.kind).toBe('intro');
    await s.answer(c, { kind: 'intro', known: false, ms: 2000 });
    d = engine.decks();
    expect(d.levels[0].learning).toBe(1);
    expect(d.levels[0].fresh).toBe(d.levels[0].words - 1);
    expect(d.levels[0].due).toBeGreaterThanOrEqual(1);
    expect(d.levels[0].next[0]).toBe(c.word.hanzi);

    // Don't know mark → red deck
    const other = engine.words(1)[0];
    await engine.mark(other.id, false, 'test');
    d = engine.decks();
    expect(d.red.words).toBe(1);
    expect(d.red.next).toContain(other.hanzi);
  });

  it('theme setting defaults to paper and rejects unknown values', async () => {
    const { engine } = await makeEngine();
    expect(engine.settings().theme).toBe('paper');
    await engine.setSettings({ theme: 'night' });
    expect(engine.settings().theme).toBe('night');
    await engine.setSettings({ theme: 'neon' as never });
    expect(engine.settings().theme).toBe('paper');
  });
});
