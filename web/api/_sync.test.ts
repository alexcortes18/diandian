import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnswerEvent, SyncResponse } from '../src/engine/types';
import { cleanEvent, handleSync, PAGE } from './sync';
import { MemoryStore } from './_store';
import { CODE, errorCode, req } from './_testutil';

const NOW = Date.UTC(2026, 11, 18, 12);
let counter = 0;
function ev(deviceId: string, extra: Partial<AnswerEvent> = {}): AnswerEvent {
  counter++;
  return { id: `${(NOW + counter).toString(36)}-${deviceId}-${counter}`, deviceId, ts: NOW + counter, cardId: 'w00012:recog', kind: 'review', grade: 3, ms: 4200, ex: 'flip', ...extra };
}
async function sync(store: MemoryStore | null, deviceId: string, cursor: string | null, events: unknown[], code?: string | null) {
  const res = await handleSync(req('/api/sync', { json: { deviceId, cursor, events }, code }), store, NOW).catch((e: { toResponse(): Response }) => e.toResponse());
  return res;
}
async function data(res: Response): Promise<SyncResponse> {
  expect(res.status).toBe(200);
  return (await res.json()) as SyncResponse;
}

beforeEach(() => vi.stubEnv('ACCESS_CODE', CODE));
afterEach(() => vi.unstubAllEnvs());

describe('guards', () => {
  it('401 without the code', async () => {
    expect((await sync(new MemoryStore(), 'A', null, [], null)).status).toBe(401);
  });
  it('503 when no store is configured', async () => {
    const res = await sync(null, 'A', null, []);
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe('not-configured');
  });
  it('413 for more than 2000 events', async () => {
    const events = Array.from({ length: 2001 }, () => ev('A'));
    const res = await sync(new MemoryStore(), 'A', null, events);
    expect(res.status).toBe(413);
  });
  it('413 for a body over 3 MB', async () => {
    const big = { deviceId: 'A', cursor: null, events: [], pad: 'x'.repeat(3_100_000) };
    const res = await handleSync(req('/api/sync', { json: big }), new MemoryStore(), NOW).catch((e: { toResponse(): Response }) => e.toResponse());
    expect(res.status).toBe(413);
  });
  it('a malformed event is rejected on its own; the valid ones are stored', async () => {
    const store = new MemoryStore();
    const good = ev('A');
    const bad = { ...ev('A'), cardId: 'nope' };
    const r = await data(await sync(store, 'A', null, [good, bad, { junk: true }]));
    expect(r.accepted).toBe(1);
    expect(r.rejected).toEqual([{ id: bad.id, reason: 'bad cardId' }, { id: '', reason: 'bad id' }]);
    expect((await store.readLog('events', 0, 10)).items.map((x) => JSON.parse(x).id)).toEqual([good.id]);
  });
  it('400 only when the body itself is malformed', async () => {
    expect((await handleSync(req('/api/sync', { json: { deviceId: 'A', cursor: null, events: 'x' } }), new MemoryStore(), NOW).catch((e: { toResponse(): Response }) => e.toResponse())).status).toBe(400);
    expect((await handleSync(req('/api/sync', { json: [] }), new MemoryStore(), NOW).catch((e: { toResponse(): Response }) => e.toResponse())).status).toBe(400);
  });
  it('rejects timestamps before 2026 or more than a day ahead of the server', async () => {
    const store = new MemoryStore();
    const old = ev('A', { ts: Date.UTC(2025, 11, 31) });
    const future = ev('A', { ts: NOW + 25 * 3_600_000 });
    const soon = ev('A', { ts: NOW + 23 * 3_600_000 });
    const huge = ev('A', { ts: 1e16 });
    const r = await data(await sync(store, 'A', null, [old, future, soon, huge]));
    expect(r.rejected.map((x) => x.id)).toEqual([old.id, future.id, huge.id]);
    expect(r.accepted).toBe(1);
    expect((await store.readLog('events', 0, 10)).length).toBe(1);
  });
  it('400 for a bad cursor', async () => {
    expect((await sync(new MemoryStore(), 'A', 'garbage', [])).status).toBe(400);
  });
  it('429 after 30 syncs in a minute', async () => {
    const store = new MemoryStore(() => NOW);
    for (let i = 0; i < 30; i++) expect((await sync(store, 'A', null, [])).status).toBe(200);
    expect((await sync(store, 'A', null, [])).status).toBe(429);
  });
});

describe('cleanEvent', () => {
  it('keeps known fields only and checks types', () => {
    const e = cleanEvent({ ...ev('A'), junk: 1, data: { score: 80 } });
    expect(typeof e).toBe('object');
    expect(e).not.toHaveProperty('junk');
    expect(cleanEvent({ ...ev('A'), grade: 5 })).toBe('bad grade');
    expect(cleanEvent({ ...ev('A'), kind: 'review', grade: undefined })).toBe('review without grade');
    expect(cleanEvent({ ...ev('A'), kind: 'peek', grade: undefined })).toMatchObject({ kind: 'peek' });
    expect(cleanEvent({ ...ev('A'), data: { big: 'x'.repeat(2000) } })).toBe('data over 1 KB');
  });
});

describe('merge between two devices', () => {
  it('each device gets only the other device’s events after its cursor', async () => {
    const store = new MemoryStore();
    const a1 = [ev('A'), ev('A')];
    const r1 = await data(await sync(store, 'A', null, a1));
    expect(r1).toMatchObject({ accepted: 2, events: [], more: false });

    const b1 = [ev('B')];
    const r2 = await data(await sync(store, 'B', null, b1));
    expect(r2.events.map((e) => e.id)).toEqual(a1.map((e) => e.id));
    expect(r2.accepted).toBe(1);

    const a2 = [ev('A')];
    const r3 = await data(await sync(store, 'A', r1.cursor, a2));
    expect(r3.events.map((e) => e.id)).toEqual(b1.map((e) => e.id));

    const r4 = await data(await sync(store, 'B', r2.cursor, []));
    expect(r4.events.map((e) => e.id)).toEqual(a2.map((e) => e.id));
    // Nothing new: an empty pull returns nothing and keeps the cursor moving forward.
    const r5 = await data(await sync(store, 'B', r4.cursor, []));
    expect(r5.events).toEqual([]);
    expect(r5.cursor).toBe(r4.cursor);
  });

  it('pages with `more` when more than one page is waiting', async () => {
    const store = new MemoryStore();
    const all = Array.from({ length: PAGE + 500 }, () => ev('A'));
    await data(await sync(store, 'A', null, all.slice(0, 2000)));
    await data(await sync(store, 'A', null, all.slice(2000)));
    const p1 = await data(await sync(store, 'B', null, []));
    expect(p1.events).toHaveLength(PAGE);
    expect(p1.more).toBe(true);
    const p2 = await data(await sync(store, 'B', p1.cursor, []));
    expect(p2.events).toHaveLength(500);
    expect(p2.more).toBe(false);
    expect([...p1.events, ...p2.events].map((e) => e.id)).toEqual(all.map((e) => e.id));
  });

  it('a retried push stores nothing twice', async () => {
    const store = new MemoryStore();
    const batch = [ev('A'), ev('A'), ev('A')];
    await data(await sync(store, 'A', null, batch));
    const again = await data(await sync(store, 'A', null, [...batch, batch[0]])); // retry + dup in one request
    expect(again.accepted).toBe(4);
    expect((await store.readLog('events', 0, 100)).length).toBe(3);
    const b = await data(await sync(store, 'B', null, []));
    expect(b.events).toHaveLength(3);
  });

});

describe('store epoch', () => {
  it('cursors carry the epoch; the same store keeps it', async () => {
    const store = new MemoryStore();
    const r1 = await data(await sync(store, 'A', null, [ev('A')]));
    expect(r1.cursor).toMatch(/^c2\.[A-Za-z0-9_-]+\.1$/);
    expect(r1.reset).toBe(false);
    const r2 = await data(await sync(store, 'A', r1.cursor, [ev('A')]));
    expect(r2.cursor.split('.')[1]).toBe(r1.cursor.split('.')[1]);
    expect(r2.reset).toBe(false);
  });

  it('a cursor from another epoch → reset, and the request events are NOT stored', async () => {
    const oldStore = new MemoryStore();
    const r1 = await data(await sync(oldStore, 'A', null, [ev('A')]));
    const store = new MemoryStore(); // wiped / replaced
    await data(await sync(store, 'B', null, [ev('B'), ev('B')]));
    const r = await data(await sync(store, 'A', r1.cursor, [ev('A')]));
    expect(r).toMatchObject({ reset: true, events: [], accepted: 0, rejected: [], more: false });
    expect((await store.readLog('events', 0, 10)).length).toBe(2);
    // starting over from null works and returns everything
    const again = await data(await sync(store, 'A', null, []));
    expect(again.reset).toBe(false);
    expect(again.events).toHaveLength(2);
  });

  it('old c1 cursors (no epoch) → reset', async () => {
    const store = new MemoryStore();
    await data(await sync(store, 'A', null, [ev('A')]));
    expect((await data(await sync(store, 'B', 'c1.0', []))).reset).toBe(true);
    expect((await data(await sync(store, 'B', 'c1.999', []))).reset).toBe(true);
  });

  it('a cursor past the end of the log (log lost, epoch kept) → reset', async () => {
    const store = new MemoryStore();
    const r = await data(await sync(store, 'A', null, [ev('A')]));
    const epoch = r.cursor.split('.')[1];
    expect((await data(await sync(store, 'B', `c2.${epoch}.999`, []))).reset).toBe(true);
  });
});
