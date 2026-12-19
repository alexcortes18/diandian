import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleSync } from '../../api/sync';
import { handle } from '../../api/_guard';
import { KEYS, MemoryStore, type Store } from '../../api/_store';
import { makeUser, type TestUser } from '../../api/_testutil';
import { LEGACY_LOG, SESSION_TTL_SEC, tokenHash, userLog } from '../../api/_users';
import { EngineDB } from './db';
import { createEngine, type EngineImplementation } from './index';
import type { SrsState } from './srs';
import { BACKOFF_BASE_MS } from './sync';
import { TOKEN, clock, ev, FakeServer, local, router, uniqueDb } from './testutil';
import type { Card, CardId, Outcome, SyncResponse } from './types';

const MIN = 60_000;
const DAY = 86_400_000;
const engines: EngineImplementation[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose();
});

async function device(server: FakeServer | null, c: ReturnType<typeof clock>, dbName = uniqueDb('dev'), autoSync = false) {
  let online = true;
  const net = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!online && url.includes('/api/')) throw new TypeError('offline');
    const res = await router(server)(input, init);
    // FakeServer stamps serverTime with the real clock; these tests run on a fake clock.
    if (!url.includes('/api/sync') || !res.ok) return res;
    const body = (await res.json()) as SyncResponse;
    return Response.json({ ...body, serverTime: c.now() });
  }) as typeof fetch;
  const engine = createEngine({ fetch: net, dbName, now: c.now, autoSync, random: () => 0.5 });
  engines.push(engine);
  await engine.init();
  await engine.setSettings({ token: TOKEN });
  return {
    engine,
    dbName,
    setOnline: (v: boolean) => {
      online = v;
    },
  };
}

function cardsSnapshot(s: SrsState) {
  return JSON.stringify(
    [...s.cards.values()]
      .map((c) => [c.id, c.fsrs.due.getTime(), c.fsrs.stability, c.fsrs.difficulty, c.fsrs.state, c.fsrs.reps, c.fsrs.lapses])
      .sort(),
  );
}

function answerFor(card: Card, i: number): Outcome {
  switch (card.kind) {
    case 'intro':
      return { kind: 'intro', known: i % 3 === 0 };
    case 'flip':
      return { kind: 'flip', grade: ((i % 4) + 1) as 1 | 2 | 3 | 4, ms: 3000 };
    case 'verify':
      return { kind: 'verify', known: true };
    case 'speak':
      return { kind: 'speak', score: 80, tones: 1, ms: 3000 };
    default:
      return { kind: 'choice', correct: i % 5 !== 0, ms: 4000 };
  }
}

describe('two devices', () => {
  it('answering offline, interleaved, then syncing → identical card states', async () => {
    const server = new FakeServer();
    const c = clock(local(2026, 12, 18, 9));
    const phone = await device(server, c);
    const mac = await device(server, c);
    phone.setOnline(false);
    mac.setOnline(false);

    // Interleaved offline answers on both devices over three days, sometimes the same words.
    for (let day = 0; day < 3; day++) {
      c.set(local(2026, 12, 18 + day, 9));
      for (const d of [phone, mac]) {
        const s = await d.engine.session(day === 0 ? 'new' : 'review');
        for (let i = 0; i < 6; i++) {
          const card = await s.next();
          if (!card) break;
          await s.answer(card, answerFor(card, i + day));
          c.advance(37_000);
        }
        s.finish();
        await d.engine.peek('w00003', 'reading');
        c.advance(3 * MIN);
      }
    }
    const r = await phone.engine.sync();
    expect(r.error).toBe('offline');
    expect(cardsSnapshot(phone.engine.internals.srs)).not.toBe(cardsSnapshot(mac.engine.internals.srs));

    phone.setOnline(true);
    mac.setOnline(true);
    const p1 = await phone.engine.sync();
    expect(p1).toMatchObject({ ok: true, pulled: 0 });
    expect(p1.pushed).toBeGreaterThan(0);
    const m1 = await mac.engine.sync();
    expect(m1.ok).toBe(true);
    expect(m1.pulled).toBe(p1.pushed);
    const p2 = await phone.engine.sync();
    expect(p2.pulled).toBe(m1.pushed);

    expect(phone.engine.internals.srs.size).toBe(mac.engine.internals.srs.size);
    expect(cardsSnapshot(phone.engine.internals.srs)).toBe(cardsSnapshot(mac.engine.internals.srs));
    // Mac's events interleave with phone's (earlier timestamps) → a full replay happened
    expect(phone.engine.internals.srs.fullReplays).toBeGreaterThan(1);

    // Nothing left to push; syncing again changes nothing.
    const p3 = await phone.engine.sync();
    expect(p3).toMatchObject({ ok: true, pushed: 0, pulled: 0 });
    expect(phone.engine.lastSync()).toMatchObject({ ok: true, at: c.now() });
  });

  it('duplicate deliveries are ignored', async () => {
    const server = new FakeServer();
    server.duplicate = true;
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(server, c);
    const b = await device(server, c);
    const s = await a.engine.session('new');
    for (let i = 0; i < 3; i++) await s.answer((await s.next())!, { kind: 'intro', known: false });
    await a.engine.sync();
    const r = await b.engine.sync();
    expect(r.pulled).toBe(3);
    expect(b.engine.internals.srs.size).toBe(3);
    // the server re-sends from an old cursor: still no duplicates
    const db = b.engine.internals.db!;
    await db.setMeta('syncCursor', null);
    const b2 = createEngine({ fetch: router(server), dbName: b.dbName, now: c.now, autoSync: false });
    engines.push(b2);
    b.engine.dispose();
    await b2.init();
    const r2 = await b2.sync();
    expect(r2.pulled).toBe(0);
    expect(b2.internals.srs.size).toBe(3);
    expect(await b2.internals.db!.events.count()).toBe(3);
  });

  it('incremental apply when synced events are later than the latest applied one', async () => {
    const server = new FakeServer();
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(server, c);
    const b = await device(server, c);
    const s = await a.engine.session('new');
    await s.answer((await s.next())!, { kind: 'intro', known: false });
    await a.engine.sync();
    const before = b.engine.internals.srs.fullReplays;
    await b.engine.sync();
    expect(b.engine.internals.srs.size).toBe(1);
    expect(b.engine.internals.srs.fullReplays).toBe(before);
  });
});

describe('sync client', () => {
  it('pushes in batches of ≤ 2000 and pages pulls with `more`', async () => {
    const server = new FakeServer();
    server.pageSize = 700;
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(server, c);
    const db = a.engine.internals.db!;
    const base = c.now() - 10 * DAY;
    await db.events.bulkPut(
      Array.from({ length: 4500 }, (_, i) => ({
        ...ev({ id: `${(base + i).toString(36)}-a-${i}`, deviceId: 'a', ts: base + i * 1000, cardId: `w${String(i % 15 + 1).padStart(5, '0')}:recog` as CardId, kind: 'peek' }),
        pending: 1 as const,
      })),
    );
    const r = await a.engine.sync();
    expect(r).toMatchObject({ ok: true, pushed: 4500 });
    const sizes = server.calls.filter((x) => x.path === '/api/sync').map((x) => x.body!.events.length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(2000);
    expect(sizes.slice(0, 3)).toEqual([2000, 2000, 500]);
    expect(await db.events.where('pending').equals(1).count()).toBe(0);

    const b = await device(server, c);
    const rb = await b.engine.sync();
    expect(rb.pulled).toBe(4500);
    const pulls = server.calls.filter((x) => x.path === '/api/sync' && x.body!.deviceId === b.engine.internals.deviceId);
    expect(pulls.length).toBe(Math.ceil(4500 / 700));
  }, 20_000); // 5,000 events through fake IndexedDB: ~3 s alone, slower when every test file runs at once

  it('keeps the cursor in IndexedDB across restarts', async () => {
    const server = new FakeServer();
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(server, c);
    const b = await device(server, c);
    const s = await a.engine.session('new');
    await s.answer((await s.next())!, { kind: 'intro', known: false });
    await a.engine.sync();
    await b.engine.sync();
    const cursor = await b.engine.internals.db!.getMeta<string>('syncCursor');
    expect(cursor).toBe('1');
    b.engine.dispose();
    const b2 = createEngine({ fetch: router(server), dbName: b.dbName, now: c.now, autoSync: false });
    engines.push(b2);
    await b2.init();
    server.calls.length = 0;
    await b2.sync();
    expect(server.calls[0].body!.cursor).toBe('1');
    expect(b2.internals.deviceId).toBe(b.engine.internals.deviceId);
  });

  it('backs off exponentially on server errors and never throws', async () => {
    const server = new FakeServer();
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(server, c);
    const sc = a.engine.internals.sync!;
    server.failNext = { status: 500, count: 3 };
    const r1 = await a.engine.sync();
    expect(r1).toMatchObject({ ok: false, error: 'server' });
    expect(sc.retryAt).toBe(c.now() + BACKOFF_BASE_MS);
    const calls = server.calls.length;
    expect(await sc.auto()).toBeNull(); // within backoff → skipped
    expect(server.calls.length).toBe(calls);
    c.advance(BACKOFF_BASE_MS);
    expect((await sc.auto())!.error).toBe('server');
    expect(sc.retryAt).toBe(c.now() + 2 * BACKOFF_BASE_MS);
    c.advance(2 * BACKOFF_BASE_MS);
    await sc.auto();
    expect(sc.retryAt).toBe(c.now() + 4 * BACKOFF_BASE_MS);
    c.advance(4 * BACKOFF_BASE_MS);
    const ok = await sc.auto();
    expect(ok!.ok).toBe(true);
    expect(sc.retryAt).toBe(0);

    server.dropNext = 1;
    const off = await a.engine.sync();
    expect(off).toMatchObject({ ok: false, error: 'offline' });
    expect(off.at).toBe(ok!.at); // keeps the last success time

    server.failNext = { status: 503, count: 1 };
    expect((await a.engine.sync()).error).toBe('not-configured');
  });

  it('401: reports unauthorized, forgets the token, no automatic syncs until a new one is set', async () => {
    const server = new FakeServer();
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(server, c);
    await a.engine.setSettings({ token: 'wrong' });
    const r = await a.engine.sync();
    expect(r).toMatchObject({ ok: false, error: 'unauthorized' });
    expect(a.engine.settings().token).toBeNull();
    const n = server.calls.length;
    c.advance(DAY);
    expect(await a.engine.internals.sync!.auto()).toBeNull();
    expect(server.calls.length).toBe(n);
    await a.engine.setSettings({ token: TOKEN });
    expect((await a.engine.internals.sync!.auto())!.ok).toBe(true);

    await a.engine.setSettings({ token: null });
    expect((await a.engine.sync()).error).toBe('unauthorized');
  });

  it('never throws, even without a server or with garbage responses', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(null, c);
    expect((await a.engine.sync()).error).toBe('offline');
    const garbage = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/api/')) return new Response('<html>', { status: 200 });
      return router(null)(input, init);
    }) as typeof fetch;
    const e = createEngine({ fetch: garbage, dbName: uniqueDb('g'), now: c.now, autoSync: false });
    engines.push(e);
    await e.init();
    await e.setSettings({ token: 'x' });
    expect((await e.sync()).error).toBe('server');
    const plan = await e.today(); // status fetch fails quietly
    expect(plan.steps[2].available).toBe(false);
  });

  it('auto-syncs after 20 unsynced events and after a session', async () => {
    const server = new FakeServer();
    const c = clock(local(2026, 12, 18, 9));
    const a = await device(server, c, uniqueDb('auto'), true);
    const syncCalls = () => server.calls.filter((x) => x.path === '/api/sync').length;
    await vi.waitFor(() => expect(syncCalls()).toBeGreaterThanOrEqual(1), { timeout: 3000, interval: 5 }); // the start-up sync
    const startCalls = syncCalls();
    expect(startCalls).toBeGreaterThanOrEqual(1);
    await a.engine.setSettings({ newPerDay: 50 });
    const s = await a.engine.session('new');
    for (let i = 0; i < 19; i++) {
      const card = await s.next();
      if (!card) break;
      await s.answer(card, { kind: 'intro', known: true });
      c.advance(1000);
    }
    // fixture has only 15 words; add peeks to reach 20
    for (let i = 0; i < 5; i++) {
      await a.engine.peek(`w0000${i + 1}`, 'x');
    }
    // auto-sync runs in the background: wait for it (a busy machine may take longer than a few ms)
    await vi.waitFor(() => expect(syncCalls()).toBeGreaterThan(startCalls), { timeout: 3000, interval: 5 });
    await a.engine.sync(); // let that sync finish: a sync in flight absorbs the next trigger
    const afterBatch = syncCalls();
    s.finish();
    await vi.waitFor(() => expect(syncCalls()).toBeGreaterThan(afterBatch), { timeout: 3000, interval: 5 });
  });
});

describe('against the real /api/sync handler', () => {
  /** A network whose /api/sync is the real handler over a swappable MemoryStore, with one real account (§12). */
  async function realServer(c: ReturnType<typeof clock>) {
    const store: Store = new MemoryStore();
    const user = await makeUser(store, { ai: true, now: c.now() });
    const srv = { store, user, skewMs: 0, calls: 0, forceReset: false };
    const net = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/sync')) {
        srv.calls++;
        if (srv.forceReset) return Response.json({ cursor: 'c2.x.0', events: [], more: false, accepted: 0, rejected: [], reset: true, serverTime: c.now() });
        // the engine's own headers (Authorization: Bearer <the session token>)
        const req = new Request('https://x.test/api/sync', { method: 'POST', headers: new Headers(init!.headers), body: init!.body as string });
        // fresh minute per call: stay clear of the 30/min sync limit
        return handle(() => handleSync(req, srv.store, c.now() + srv.skewMs + srv.calls * 61_000));
      }
      return router(null)(input, init);
    }) as typeof fetch;
    return { srv, net };
  }
  /** The same account and session in a new store whose logs are gone (Upstash wiped, accounts restored). */
  async function logsWiped(old: Store, user: TestUser, now: number): Promise<Store> {
    const store = new MemoryStore();
    const record = (await old.get(KEYS.user(user.username)))!;
    const made = await store.createAccount({
      username: user.username,
      id: user.id,
      record,
      adminRecord: record,
      maxUsers: 1_000,
      claim: false,
      legacyLog: LEGACY_LOG,
      log: userLog(user.id),
    });
    expect(made.status).toBe('ok');
    await store.createSession(user.id, tokenHash(user.token), JSON.stringify({ uid: user.id, created: now }), SESSION_TTL_SEC);
    return store;
  }
  async function dev(srv: { user: TestUser }, net: typeof fetch, c: ReturnType<typeof clock>) {
    const e = createEngine({ fetch: net, dbName: uniqueDb('real'), now: c.now, autoSync: false, random: () => 0.5 });
    engines.push(e);
    await e.init();
    await e.setSettings({ token: srv.user.token });
    return e;
  }
  async function learn(e: EngineImplementation, n: number) {
    const s = await e.session('new');
    for (let i = 0; i < n; i++) {
      const card = await s.next();
      if (!card) break;
      await s.answer(card, { kind: 'intro', known: false });
    }
    s.finish();
  }
  const pendingCount = (e: EngineImplementation) => e.internals.db!.events.where('pending').equals(1).count();

  it('stores per-event: a rejected event is marked sent (with a warning) and never blocks the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const c = clock(local(2026, 12, 18, 9));
    const { srv, net } = await realServer(c);
    const a = await dev(srv, net, c);
    const b = await dev(srv, net, c);
    await learn(a, 2);
    await a.internals.db!.events.put({ id: 'zzbad-a-1', deviceId: a.internals.deviceId, ts: c.now(), cardId: 'w00001:recog', kind: 'review', grade: 0 as never, pending: 1 });
    const r = await a.sync();
    expect(r).toMatchObject({ ok: true, pushed: 3 });
    expect(await pendingCount(a)).toBe(0);
    expect(warn.mock.calls.some((x) => String(x[0]).includes('rejected 1 event'))).toBe(true);
    const calls = srv.calls;
    expect((await a.sync()).pushed).toBe(0); // never retried
    expect(srv.calls).toBe(calls + 1);
    expect((await b.sync()).pulled).toBe(2);
    warn.mockRestore();
  });

  it('store reset: every device re-uploads its full history and they converge', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const c = clock(local(2026, 12, 18, 9));
    const { srv, net } = await realServer(c);
    const a = await dev(srv, net, c);
    const b = await dev(srv, net, c);
    await learn(a, 4);
    await learn(b, 2);
    await a.sync(); await b.sync(); await a.sync();
    expect(a.internals.srs.size).toBe(6);

    srv.store = await logsWiped(srv.store, srv.user, c.now()); // the account's log wiped (Upstash restored without it)
    // A third device writes into the new store first (its events sit past the old cursors).
    const x = await dev(srv, net, c);
    await learn(x, 7);
    await x.sync();

    const rb = await b.sync();
    expect(rb.ok).toBe(true);
    expect(rb.pulled).toBe(7); // x's events: not skipped by b's old cursor
    expect(rb.pushed).toBe(6); // b's own 2 + the 4 it had pulled from a
    expect(await pendingCount(b)).toBe(0);
    expect((await a.sync()).ok).toBe(true);

    const fresh = await dev(srv, net, c); // new phone
    expect((await fresh.sync()).pulled).toBe(13);
    for (const e of [a, b, x]) await e.sync();
    const snap = cardsSnapshot(fresh.internals.srs);
    for (const e of [a, b, x]) expect(cardsSnapshot(e.internals.srs)).toBe(snap);
    warn.mockRestore();
  });

  it('at most one reset per sync() call', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const c = clock(local(2026, 12, 18, 9));
    const { srv, net } = await realServer(c);
    const a = await dev(srv, net, c);
    srv.forceReset = true;
    expect(await a.sync()).toMatchObject({ ok: false, error: 'server' });
    expect(srv.calls).toBe(2);
    warn.mockRestore();
  });

  it('a server clock more than a day away surfaces as error "server" (events still sync)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const c = clock(local(2026, 12, 18, 9));
    const { srv, net } = await realServer(c);
    const a = await dev(srv, net, c);
    await learn(a, 2);
    srv.skewMs = -3 * DAY; // this device is 3 days ahead
    const r = await a.sync();
    expect(r).toMatchObject({ ok: false, error: 'server' });
    expect(warn.mock.calls.some((x) => String(x[0]).includes('clock'))).toBe(true);
    // its events are in the future for the server → rejected, kept locally, not retried
    expect(await pendingCount(a)).toBe(0);
    srv.skewMs = 0;
    expect((await a.sync()).ok).toBe(true);
    warn.mockRestore();
  });
});

describe('engine init', () => {
  it('replays a stored log of 100k events', async () => {
    const name = uniqueDb('big');
    const db = new EngineDB(name);
    const base = local(2026, 1, 1, 9);
    const rows = Array.from({ length: 100_000 }, (_, i) => ({
      id: `${(base + i * 300_000).toString(36)}-d-${i}`,
      deviceId: 'd',
      ts: base + i * 300_000,
      cardId: `w${String((i % 15) + 1).padStart(5, '0')}:${(['recog', 'listen', 'cloze'] as const)[i % 3]}` as CardId,
      kind: 'review' as const,
      grade: ((i % 4) + 1) as 1 | 2 | 3 | 4,
      ex: 'flip' as const,
      ms: 4000,
      pending: 0 as const,
    }));
    await db.events.bulkPut(rows);
    db.close();
    const c = clock(local(2026, 12, 18, 9));
    const e = createEngine({ fetch: router(null), dbName: name, now: c.now, autoSync: false });
    engines.push(e);
    const t0 = performance.now();
    await e.init();
    const total = performance.now() - t0;
    const t1 = performance.now();
    e.internals.srs.load([...e.internals.srs.allEvents()]);
    const replay = performance.now() - t1;
    console.info(`[perf] init with 100k stored events: ${total.toFixed(0)} ms (replay alone ${replay.toFixed(0)} ms)`);
    expect(e.internals.srs.size).toBe(100_000);
    expect(replay).toBeLessThan(1500);
    expect(total).toBeLessThan(3000); // includes reading 100k rows from (fake) IndexedDB
  }, 60_000);
});
