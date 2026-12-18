// Reviewer attacks on sync: REAL /api/sync handler + MemoryStore bridged as fetch, REAL engine + fake IndexedDB.
// Run: npx vitest run --config review/vitest.config.ts review/sync
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEngine, type EngineImplementation } from '../src/engine';
import { SrsState } from '../src/engine/srs';
import { clock, local, uniqueDb } from '../src/engine/testutil';
import { fixtureFetch } from '../src/fixtures/pack';
import type { AnswerEvent } from '../src/engine/types';
import { handleSync } from '../api/sync';
import { handle } from '../api/_guard';
import { MemoryStore } from '../api/_store';
import { CODE } from '../api/_testutil';

let store = new MemoryStore();
const engines: EngineImplementation[] = [];
beforeEach(() => { vi.stubEnv('ACCESS_CODE', CODE); store = new MemoryStore(); });
afterEach(() => { vi.unstubAllEnvs(); for (const e of engines.splice(0)) e.dispose(); });

const content = fixtureFetch();
let rateNow = Date.UTC(2026, 11, 18, 12);
/** fetch that routes /api/sync to the REAL handler. */
const net: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.includes('/api/sync')) {
    rateNow += 61_000; // keep clear of the per-minute limit unless a test wants it
    return handle(() => handleSync(new Request('https://x.test/api/sync', { method: 'POST', headers: init!.headers as HeadersInit, body: init!.body as string }), store, rateNow));
  }
  if (url.includes('/api/')) return Response.json({ error: { code: 'not-configured', message: '' } }, { status: 503 });
  return content(input, init);
}) as typeof fetch;

async function device(c: ReturnType<typeof clock>) {
  const e = createEngine({ fetch: net, dbName: uniqueDb('rv'), now: c.now, autoSync: false, random: () => 0.5 });
  engines.push(e);
  await e.init();
  await e.setSettings({ accessCode: CODE });
  return e;
}
const learn = async (e: EngineImplementation, n: number) => {
  const s = await e.session('new');
  for (let i = 0; i < n; i++) { const c = await s.next(); if (!c) break; await s.answer(c, { kind: 'intro', known: false }); }
};

describe('events that pass one side but not the other', () => {
  it('server validator: every event kind the engine writes is accepted (incl. talk, peek, verify)', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(c);
    await learn(a, 3);
    await a.peek('w00001', 'reading');
    await a.recordTalk({ chatId: 'abc-123', scenario: 'ordering-bubble-tea', messages: 4, ms: 120_000 });
    const r = await a.sync();
    expect(r).toMatchObject({ ok: true });
    expect(r.pushed).toBeGreaterThanOrEqual(5);
  });

  it('ONE rejected event (HTTP 400) blocks every other pending event forever (no quarantine)', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(c); const b = await device(c);
    await learn(a, 2);
    // a row the server validator refuses (e.g. written by an older build, or storage corruption)
    await a.internals.db!.events.put({ id: 'zzbad-a-1', deviceId: a.internals.deviceId, ts: c.now(), cardId: 'w00001:recog', kind: 'review', grade: 0 as never, pending: 1 });
    // (adjusted after the fix: the bad event is now rejected on its own and the sync succeeds)
    for (let i = 0; i < 3; i++) { c.advance(40 * 60_000); expect(await a.sync()).toMatchObject({ ok: true }); }
    const got = await b.sync();
    expect(got.pulled).toBe(2); // FAILS: 0 — the two good answers never leave device A
  });

  it('server accepts ts = 1e16 (finite, ≥ 0) but the client replay throws → every device that pulls it cannot start', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(c);
    const bad: AnswerEvent = { id: 'zz-x-1', deviceId: 'x', ts: 1e16, cardId: 'w00001:recog', kind: 'review', grade: 3 };
    const r = await fetch2(a, [bad]);
    expect(r.status).toBe(200); // server stored it
    const s = new SrsState();
    expect(() => s.load([bad])).not.toThrow(); // FAILS: ts-fsrs throws on Invalid Date
  });

  it('clock skew: one device 1 year ahead permanently overrides the correct reviews of the same card', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(c);
    await learn(a, 1);
    const wordId = 'w00001';
    const real = new SrsState();
    const evs = [...a.internals.srs.allEvents()];
    real.load(evs);
    const dueBefore = real.card(wordId, 'recog')!.fsrs.due.getTime();
    // phone with a wrong date (+365 d) reviews the card once, then the date is corrected
    const future: AnswerEvent = { id: 'zz-skew-1', deviceId: 'phone', ts: c.now() + 365 * 86_400_000, cardId: `${wordId}:recog`, kind: 'review', grade: 3, ex: 'flip' };
    // correct-clock reviews on the next days
    const later: AnswerEvent[] = [1, 2, 3].map((d) => ({ id: `zz-ok-${d}`, deviceId: 'mac', ts: c.now() + d * 86_400_000, cardId: `${wordId}:recog`, kind: 'review', grade: 3, ex: 'flip' }));
    const withSkew = new SrsState(); withSkew.load([...evs, ...later, future]);
    const without = new SrsState(); without.load([...evs, ...later]);
    const dSkew = withSkew.card(wordId, 'recog')!.fsrs.due.getTime();
    const dOk = without.card(wordId, 'recog')!.fsrs.due.getTime();
    console.info(`due without skew event: +${((dOk - c.now()) / 86_400_000).toFixed(0)} d; with one +365 d event: +${((dSkew - c.now()) / 86_400_000).toFixed(0)} d (before: +${((dueBefore - c.now()) / 86_400_000).toFixed(1)} d)`);
    expect(dSkew - dOk).toBeLessThan(30 * 86_400_000); // FAILS: card disappears for > 1 year
  });
});

describe('cursor / store-reset edges', () => {
  it('after a store reset the history is NOT re-uploaded (acked events are never pending again)', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(c);
    await learn(a, 4);
    expect((await a.sync()).ok).toBe(true);
    store = new MemoryStore(); // Upstash database wiped / replaced
    expect((await a.sync()).ok).toBe(true);
    const fresh = await device(c); // new phone
    const r = await fresh.sync();
    expect(r.pulled).toBe(4); // FAILS: 0 — device A's history is gone from the cloud for good
  });

  it('cursor from before a reset, new events already past it → events silently skipped (no epoch in cursor)', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(c); const b = await device(c);
    await learn(a, 3); await a.sync(); await b.sync(); // b cursor = 3
    store = new MemoryStore();
    // a third device writes 5 events into the new store
    const x = await device(c);
    await learn(x, 5); await x.sync();
    const r = await b.sync();
    expect(r.pulled).toBe(5); // FAILS: 2 — b skips the first 3 (cursor 3 ≤ length 5)
  });

  it('a device offline for a month with 5,000 events to pull gets all of them (paging)', async () => {
    const a = await device(clock(local(2026, 12, 18, 9)));
    const evs: AnswerEvent[] = Array.from({ length: 5000 }, (_, i) => ({ id: `p${i}-x-${i}`, deviceId: 'x', ts: 1_700_000_000_000 + i * 1000, cardId: `w${String(i % 15 + 1).padStart(5, '0')}:recog`, kind: 'review', grade: 3 }));
    await store.appendLog('events', evs.map((e) => ({ id: e.id, value: JSON.stringify(e) })));
    const r = await a.sync();
    expect(r).toMatchObject({ ok: true, pulled: 5000 });
  });

  it('retried identical push stores nothing twice', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(c); await learn(a, 2);
    const evs = [...a.internals.srs.allEvents()];
    await fetch2(a, evs); await fetch2(a, evs);
    expect((await store.readLog('events', 0, 100)).length).toBe(2);
  });
});

async function fetch2(e: EngineImplementation, events: AnswerEvent[]) {
  rateNow += 61_000;
  return handle(() => handleSync(new Request('https://x.test/api/sync', { method: 'POST', headers: { 'x-access-code': CODE, 'content-type': 'application/json' }, body: JSON.stringify({ deviceId: 'zz', cursor: null, events }) }), store, rateNow));
}
