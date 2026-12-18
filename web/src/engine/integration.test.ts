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
