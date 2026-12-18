// Know / Don't know marks (CONTRACTS §8): replay, frontier, peek cap, colors, the intro cap, sync.
import 'fake-indexeddb/auto';
import { State } from 'ts-fsrs';
import { afterEach, describe, expect, it } from 'vitest';
import { createEngine, DEFAULT_SETTINGS, type EngineImplementation } from './index';
import { ACCESS_CODE, clock, FakeServer, local, router, uniqueDb } from './testutil';
import type { SyncResponse } from './types';

const MIN = 60_000;
const DAY = 86_400_000;
const engines: EngineImplementation[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose();
});

async function device(c: ReturnType<typeof clock>, server: FakeServer | null = null) {
  const net = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await router(server)(input, init);
    if (!String(input).includes('/api/sync') || !res.ok) return res;
    const body = (await res.json()) as SyncResponse;
    return Response.json({ ...body, serverTime: c.now() });
  }) as typeof fetch;
  const engine = createEngine({ fetch: net, dbName: uniqueDb('marks'), now: c.now, autoSync: false, random: () => 0.5 });
  engines.push(engine);
  await engine.init();
  if (server) await engine.setSettings({ accessCode: ACCESS_CODE });
  return engine;
}

const recog = (e: EngineImplementation, wordId: string) => e.internals.srs.card(wordId, 'recog');
const marksOf = (e: EngineImplementation) => e.internals.srs.allEvents().filter((x) => x.kind === 'mark');

describe('marks', () => {
  it('wordColors defaults to on and is sanitized', async () => {
    expect(DEFAULT_SETTINGS.wordColors).toBe(true);
    const e = await device(clock(local(2026, 12, 18, 9)));
    expect(e.settings().wordColors).toBe(true);
    await e.setSettings({ wordColors: false });
    expect(e.settings().wordColors).toBe(false);
    await e.setSettings({ wordColors: 'yes' as unknown as boolean });
    expect(e.settings().wordColors).toBe(true);
  });

  it('char() returns chars.json entries', async () => {
    const e = await device(clock(local(2026, 12, 18, 9)));
    expect(e.char('你')?.syl).toEqual(['nǐ']);
    expect(e.char('x')).toBeUndefined();
  });

  it('Know on a word without a card = Easy intro, not counted toward newPerDay', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const e = await device(c);
    await e.mark('w00010', true, 'test');
    const card = recog(e, 'w00010')!;
    expect(card.fsrs.state).toBe(State.Review);
    expect(card.fsrs.due.getTime() - c.now()).toBeGreaterThanOrEqual(5 * DAY);
    expect(e.markOf('w00010')).toBe('known');
    expect(marksOf(e)[0].data).toMatchObject({ known: true, intro: true, context: 'test' });
    // counts as an "I know it" intro, not toward the daily "Learn it" budget
    const stat = [...e.internals.srs.days.values()][0];
    expect(stat).toMatchObject({ intros: 0, introsKnown: 1 });
    expect((await e.today()).steps.find((x) => x.id === 'new')!.done).toBe(0);
    // repeating the mark writes nothing
    await e.mark('w00010', true, 'test');
    expect(marksOf(e)).toHaveLength(1);
  });

  it('Know on a word with a card changes nothing in the schedule', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const e = await device(c);
    const s = await e.session('new');
    const intro = (await s.next())!;
    await s.answer(intro, { kind: 'intro', known: false });
    const wordId = intro.word.id;
    const snap = JSON.stringify(recog(e, wordId)!.fsrs);
    c.advance(MIN);
    await e.mark(wordId, true, 'test');
    expect(JSON.stringify(recog(e, wordId)!.fsrs)).toBe(snap);
    expect(e.markOf(wordId)).toBe('known');
  });

  it('Know respects the 3 × newPerDay intro cap (mark recorded, no card)', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const e = await device(c);
    await e.setSettings({ newPerDay: 1 });
    for (const id of ['w00001', 'w00002', 'w00003']) {
      await e.mark(id, true, 'test');
      c.advance(1000);
    }
    expect(recog(e, 'w00003')?.fsrs.state).toBe(State.Review);
    await e.mark('w00004', true, 'test');
    expect(recog(e, 'w00004')).toBeUndefined();
    expect(e.markOf('w00004')).toBe('known');
    expect(marksOf(e).at(-1)!.data?.intro).toBeUndefined();
    // next study day the cap allows it again: Know once more makes the card
    c.advance(DAY);
    await e.mark('w00004', true, 'test');
    expect(recog(e, 'w00004')?.fsrs.state).toBe(State.Review);
  });

  it("Don't know on words without a card: front of New words, latest mark first", async () => {
    const c = clock(local(2026, 12, 18, 9));
    const e = await device(c);
    await e.mark('w00012', false, 'test');
    c.advance(1000);
    await e.mark('w00015', false, 'test');
    expect(e.markOf('w00015')).toBe('unknown');
    expect(recog(e, 'w00015')).toBeUndefined();
    const s = await e.session('new');
    const first = (await s.next())!;
    expect(first.kind).toBe('intro');
    expect(first.word.id).toBe('w00015');
    await s.answer(first, { kind: 'intro', known: false });
    expect((await s.next())!.word.id).toBe('w00012');
    // "Learn it" keeps the word red; it says "I don't know it"
    expect(e.markOf('w00015')).toBe('unknown');
  });

  it("Don't know on a Review card: due now, next grade capped at Hard; green after a Good review", async () => {
    const c = clock(local(2026, 12, 18, 9));
    const e = await device(c);
    await e.mark('w00009', true, 'test'); // Easy intro → Review, due in days
    c.advance(DAY);
    expect((await e.session('review')).total()).toBe(0);

    await e.mark('w00009', false, 'review');
    expect(e.markOf('w00009')).toBe('unknown');
    expect(recog(e, 'w00009')!.fsrs.due.getTime()).toBe(c.now());
    const s = await e.session('review');
    const card = (await s.next())!;
    expect(card.word.id).toBe('w00009');
    const r = await s.answer(card, { kind: 'flip', grade: 4, ms: 2000 });
    expect(r).toMatchObject({ grade: 2, capped: true });
    expect(e.markOf('w00009')).toBe('unknown'); // the capped review was Hard
    // the next review graded Good turns it green
    c.set(r.due + MIN);
    const s2 = await e.session('review');
    const card2 = (await s2.next())!;
    expect(card2.word.id).toBe('w00009');
    const r2 = await s2.answer(card2, { kind: 'flip', grade: 3, ms: 2000 });
    expect(r2.capped).toBe(false);
    expect(e.markOf('w00009')).toBe('known');
  });

  it('a mark replays the same way after a full replay (events out of order)', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const e = await device(c);
    await e.mark('w00011', true, 'a');
    c.advance(DAY);
    await e.mark('w00011', false, 'b');
    const snap = JSON.stringify([recog(e, 'w00011')!.fsrs, e.markOf('w00011')]);
    e.internals.srs.load([...e.internals.srs.allEvents()].reverse());
    expect(JSON.stringify([recog(e, 'w00011')!.fsrs, e.markOf('w00011')])).toBe(snap);
  });

  it('marks sync to a second device', async () => {
    const server = new FakeServer();
    const c = clock(local(2026, 12, 18, 9));
    server.now = c.now;
    const a = await device(c, server);
    const b = await device(c, server);
    await a.mark('w00007', true, 'a');
    c.advance(1000);
    await a.mark('w00013', false, 'a');
    expect((await a.sync()).ok).toBe(true);
    expect((await b.sync()).ok).toBe(true);
    expect(b.markOf('w00007')).toBe('known');
    expect(b.markOf('w00013')).toBe('unknown');
    expect(recog(b, 'w00007')?.fsrs.state).toBe(State.Review);
    expect(JSON.stringify(recog(b, 'w00007')!.fsrs)).toBe(JSON.stringify(recog(a, 'w00007')!.fsrs));
    const s = await b.session('new');
    expect((await s.next())!.word.id).toBe('w00013');
  });
});
