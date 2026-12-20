import { describe, expect, it } from 'vitest';
import type { AnswerEvent, SyncResponse } from '../src/engine/types';
import { cleanEvent, handleSync, LOG_CAP, PAGE, SYNC_GLOBAL_PER_MIN, SYNC_PER_MIN } from './sync';
import { MemoryStore } from './_store';
import { defaultUser, errorCode, makeUser, req } from './_testutil';
import { userLog } from './_users';

const NOW = Date.UTC(2026, 11, 18, 12);
let counter = 0;
function ev(deviceId: string, extra: Partial<AnswerEvent> = {}): AnswerEvent {
  counter++;
  return { id: `${(NOW + counter).toString(36)}-${deviceId}-${counter}`, deviceId, ts: NOW + counter, cardId: 'w00012:recog', kind: 'review', grade: 3, ms: 4200, ex: 'flip', ...extra };
}
/** Syncs as the store's default user unless `token` is given (null = no token). */
async function sync(store: MemoryStore | null, deviceId: string, cursor: string | null, events: unknown[], token?: string | null) {
  const t = token === undefined ? (store ? (await defaultUser(store)).token : 'A'.repeat(43)) : token;
  const res = await handleSync(req('/api/sync', { json: { deviceId, cursor, events }, token: t }), store, NOW).catch((e: { toResponse(): Response }) => e.toResponse());
  return res;
}
/** The default user's log. */
async function logOf(store: MemoryStore) {
  return userLog((await defaultUser(store)).id);
}
async function data(res: Response): Promise<SyncResponse> {
  expect(res.status).toBe(200);
  return (await res.json()) as SyncResponse;
}

describe('guards', () => {
  it('§13 403 `pending` for an account waiting for approval, before reading the body or writing anything', async () => {
    const store = new MemoryStore();
    const pat = await makeUser(store, { status: 'pending' });
    const before = store.keys();
    const res = await sync(store, 'A', null, [ev('A')], pat.token);
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe('pending');
    const big = await handleSync(req('/api/sync', { json: { deviceId: 'A', cursor: null, events: [], pad: 'x'.repeat(3_100_000) }, token: pat.token }), store, NOW).catch((e: { toResponse(): Response }) => e.toResponse());
    expect(big.status).toBe(403);
    expect(store.keys()).toEqual(before);
  });
  it('401 without a token or with an unknown one', async () => {
    expect((await sync(new MemoryStore(), 'A', null, [], null)).status).toBe(401);
    expect((await sync(new MemoryStore(), 'A', null, [], 'B'.repeat(43))).status).toBe(401);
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
    const store = new MemoryStore();
    const { token } = await defaultUser(store);
    const res = await handleSync(req('/api/sync', { json: big, token }), store, NOW).catch((e: { toResponse(): Response }) => e.toResponse());
    expect(res.status).toBe(413);
  });
  it('a malformed event is rejected on its own; the valid ones are stored', async () => {
    const store = new MemoryStore();
    const good = ev('A');
    const bad = { ...ev('A'), cardId: 'nope' };
    const r = await data(await sync(store, 'A', null, [good, bad, { junk: true }]));
    expect(r.accepted).toBe(1);
    expect(r.rejected).toEqual([{ id: bad.id, reason: 'bad cardId' }, { id: '', reason: 'bad id' }]);
    expect((await store.readLog(await logOf(store), 0, 10)).items.map((x) => JSON.parse(x).id)).toEqual([good.id]);
  });
  it('400 only when the body itself is malformed', async () => {
    const store = new MemoryStore();
    const { token } = await defaultUser(store);
    expect((await handleSync(req('/api/sync', { json: { deviceId: 'A', cursor: null, events: 'x' }, token }), store, NOW).catch((e: { toResponse(): Response }) => e.toResponse())).status).toBe(400);
    expect((await handleSync(req('/api/sync', { json: [], token }), store, NOW).catch((e: { toResponse(): Response }) => e.toResponse())).status).toBe(400);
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
    expect((await store.readLog(await logOf(store), 0, 10)).length).toBe(1);
  });
  it('400 for a bad cursor', async () => {
    expect((await sync(new MemoryStore(), 'A', 'garbage', [])).status).toBe(400);
  });
  it(`429 after ${SYNC_PER_MIN} syncs in a minute, per user`, async () => {
    const store = new MemoryStore(() => NOW);
    for (let i = 0; i < SYNC_PER_MIN; i++) expect((await sync(store, 'A', null, [])).status).toBe(200);
    expect((await sync(store, 'A', null, [])).status).toBe(429);
    // another user is not affected
    const other = await makeUser(store);
    expect((await sync(store, 'A', null, [], other.token)).status).toBe(200);
  });
  it(`429 for everyone after ${SYNC_GLOBAL_PER_MIN} syncs in a minute (global cap)`, async () => {
    const store = new MemoryStore(() => NOW);
    const users = await Promise.all(Array.from({ length: Math.ceil(SYNC_GLOBAL_PER_MIN / SYNC_PER_MIN) + 1 }, () => makeUser(store, { now: NOW })));
    let ok = 0;
    for (let i = 0; i < SYNC_GLOBAL_PER_MIN; i++) {
      const res = await sync(store, 'A', null, [], users[i % users.length].token);
      if (res.status === 200) ok++;
    }
    expect(ok).toBe(SYNC_GLOBAL_PER_MIN);
    const fresh = await makeUser(store, { now: NOW });
    const res = await sync(store, 'A', null, [], fresh.token);
    expect(res.status).toBe(429);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/busy/);
  });
});

describe('accounts', () => {
  it('user A never sees user B’s events, in either direction', async () => {
    const store = new MemoryStore();
    const a = await makeUser(store);
    const b = await makeUser(store);
    const aEvents = [ev('A1'), ev('A1')];
    const bEvents = [ev('B1')];
    await data(await sync(store, 'A1', null, aEvents, a.token));
    await data(await sync(store, 'B1', null, bEvents, b.token));
    // a second device of each user only gets its own user's events
    const a2 = await data(await sync(store, 'A2', null, [], a.token));
    const b2 = await data(await sync(store, 'B2', null, [], b.token));
    expect(a2.events.map((e) => e.id)).toEqual(aEvents.map((e) => e.id));
    expect(b2.events.map((e) => e.id)).toEqual(bEvents.map((e) => e.id));
    expect((await store.readLog(userLog(a.id), 0, 10)).length).toBe(2);
    expect((await store.readLog(userLog(b.id), 0, 10)).length).toBe(1);
    expect((await store.readLog('events', 0, 10)).length).toBe(0);
  });

  it('the same event id from two users is stored for each (logs are separate)', async () => {
    const store = new MemoryStore();
    const a = await makeUser(store);
    const b = await makeUser(store);
    const e = ev('X');
    expect((await data(await sync(store, 'X', null, [e], a.token))).accepted).toBe(1);
    expect((await data(await sync(store, 'X', null, [e], b.token))).accepted).toBe(1);
    expect((await store.readLog(userLog(b.id), 0, 10)).length).toBe(1);
  });

  it(`a user's log holds at most ${LOG_CAP.toLocaleString('en')} events; the rest are rejected with "log full"`, async () => {
    const store = new MemoryStore();
    const log = await logOf(store);
    const filler = Array.from({ length: LOG_CAP - 1 }, (_, i) => ({ id: `f${i}`, value: '{}' }));
    await store.appendLog(log, filler);
    const [e1, e2, e3] = [ev('A'), ev('A'), ev('A')];
    const r = await data(await sync(store, 'A', null, [e1, e2]));
    expect(r.rejected).toEqual([{ id: e2.id, reason: 'log full' }]);
    expect(r.accepted).toBe(1);
    // a retry of a stored event is still fine; new ones are refused
    const again = await data(await sync(store, 'A', null, [e1, e3]));
    expect(again.rejected).toEqual([{ id: e3.id, reason: 'log full' }]);
    expect((await store.readLog(log, 0, 1)).length).toBe(LOG_CAP);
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
    expect((await store.readLog(await logOf(store), 0, 100)).length).toBe(3);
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
    expect((await store.readLog(await logOf(store), 0, 10)).length).toBe(2);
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
