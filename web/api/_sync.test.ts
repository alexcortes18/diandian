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
  it('400 for a malformed event, naming its index', async () => {
    const res = await sync(new MemoryStore(), 'A', null, [ev('A'), { ...ev('A'), cardId: 'nope' }]);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain('events[1]');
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

  it('a cursor past the end (store was reset) starts over', async () => {
    const store = new MemoryStore();
    await data(await sync(store, 'A', null, [ev('A')]));
    const r = await data(await sync(store, 'B', 'c1.999', []));
    expect(r.events).toHaveLength(1);
  });
});
