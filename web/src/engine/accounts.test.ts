// §12 Accounts on the client: bearer token, 401, data owner, signIn / signOut wipes, account refresh, daily goal.
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEngine, DEFAULT_SETTINGS, STATUS_TTL_MS, type EngineImplementation } from './index';
import { clock, FakeServer, local, router, TEST_ACCOUNT, TOKEN, uniqueDb } from './testutil';
import { PENDING_RETRY_MS } from './sync';
import type { Account, Card, Outcome } from './types';

const DAY = 86_400_000;
const engines: EngineImplementation[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose();
});

type Clock = ReturnType<typeof clock>;

const ALEX: Account = { id: 'u-alex', username: 'alex', admin: true, ai: true };
const BEA: Account = { id: 'u-bea', username: 'bea', admin: false, ai: false };

function serverFor(account: Account, token: string, c: Clock): FakeServer {
  const s = new FakeServer();
  s.token = token;
  s.account = { ...account };
  s.now = c.now;
  return s;
}

/** /content/* from the fixture pack; /api/* to the server whose token is in the Authorization header. */
function network(servers: FakeServer[], seen?: Headers[]): typeof fetch & { online: boolean } {
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes('/api/')) return router(null)(input, init);
    if (!f.online) throw new TypeError('offline');
    const headers = new Headers(init?.headers);
    seen?.push(headers);
    const srv = servers.find((s) => headers.get('Authorization') === `Bearer ${s.token}`) ?? servers[0];
    if (!srv) throw new TypeError('offline');
    return srv.fetch(input, init);
  }) as typeof fetch & { online: boolean };
  f.online = true;
  return f;
}

async function device(net: typeof fetch, c: Clock, dbName = uniqueDb('acct')) {
  const engine = createEngine({ fetch: net, dbName, now: c.now, autoSync: false, random: () => 0.5 });
  engines.push(engine);
  await engine.init();
  return engine;
}

async function learn(e: EngineImplementation, n: number, c?: Clock) {
  const s = await e.session('new');
  for (let i = 0; i < n; i++) {
    const card = await s.next();
    if (!card) break;
    await s.answer(card, { kind: 'intro', known: false });
    c?.advance(20_000);
  }
  s.finish();
}

const eventCount = (e: EngineImplementation) => e.internals.db!.events.count();

function answerFor(card: Card): Outcome {
  switch (card.kind) {
    case 'intro':
      return { kind: 'intro', known: false };
    case 'flip':
      return { kind: 'flip', grade: 3, ms: 30_000 };
    case 'verify':
      return { kind: 'verify', known: true };
    case 'speak':
      return { kind: 'speak', score: 80, tones: 1, ms: 3_000 };
    case 'tone':
      return { kind: 'tone', picked: card.word.tones, ms: 3_000 };
    case 'build':
      return { kind: 'build', correct: true, mistakes: 0, ms: 3_000 };
    default:
      return { kind: 'choice', correct: true, ms: 4_000 };
  }
}

describe('bearer token', () => {
  it('sync and status send Authorization: Bearer <token> and no access code', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(TEST_ACCOUNT, TOKEN, c);
    const seen: Headers[] = [];
    const e = await device(network([server], seen), c);
    await e.signIn({ token: TOKEN, account: TEST_ACCOUNT });
    await e.today(); // status
    await learn(e, 2);
    expect((await e.sync()).ok).toBe(true);
    const paths = server.calls.map((x) => x.path);
    expect(paths).toContain('/api/status');
    expect(paths).toContain('/api/sync');
    expect(seen.length).toBeGreaterThan(0);
    for (const h of seen) {
      expect(h.get('Authorization')).toBe(`Bearer ${TOKEN}`);
      expect(h.get('X-Access-Code')).toBeNull();
    }
  });

  it('no token → no server calls; sync reports unauthorized', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(TEST_ACCOUNT, TOKEN, c);
    const e = await device(network([server]), c);
    await e.setSettings({ accessCode: 'old-code', onboarded: true }); // legacy code: never sent
    await e.today();
    await learn(e, 1);
    expect(await e.sync()).toMatchObject({ ok: false, error: 'unauthorized' });
    expect(await e.internals.sync!.auto()).toBeNull();
    expect(server.calls).toHaveLength(0);
  });
});

describe('401', () => {
  it('from sync: clears the token, keeps the account and every answer, notifies', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(BEA, 'tok-bea', c);
    const e = await device(network([server]), c);
    await e.signIn({ token: 'tok-bea', account: BEA });
    await learn(e, 3);
    server.token = 'revoked'; // password changed elsewhere / admin reset
    let notified = 0;
    e.subscribe(() => notified++);
    const r = await e.sync();
    expect(r).toMatchObject({ ok: false, error: 'unauthorized' });
    expect(e.lastSync()).toMatchObject({ ok: false, error: 'unauthorized' });
    expect(notified).toBeGreaterThan(0);
    expect(e.settings()).toMatchObject({ token: null, account: BEA, onboarded: true });
    expect(e.internals.srs.size).toBe(3);
    expect(await eventCount(e)).toBe(3);
    expect(e.internals.owner).toBe(BEA.id);
    // persisted: a restart is still signed out of the server, with the data
    const n = server.calls.length;
    expect(await e.internals.sync!.auto()).toBeNull();
    expect(server.calls.length).toBe(n);
    const name = e.internals.db!.name;
    e.dispose();
    const e2 = await device(network([server]), c, name);
    expect(e2.settings()).toMatchObject({ token: null, account: BEA });
    expect(e2.internals.srs.size).toBe(3);
  });

  it('from status: clears the token too', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(BEA, 'tok-bea', c);
    const e = await device(network([server]), c);
    await e.signIn({ token: 'tok-bea', account: BEA });
    await e.today();
    server.token = 'revoked';
    c.advance(STATUS_TTL_MS + 1);
    await e.today(); // stale status → refresh in the background
    await vi.waitFor(() => expect(e.settings().token).toBeNull(), { timeout: 3000, interval: 5 });
    expect(e.settings().account).toEqual(BEA);
    const plan = await e.today();
    expect(plan.steps.find((s) => s.id === 'speaking')).toMatchObject({ available: false, note: 'Needs sign-in' });
  });
});

describe('signIn: whose data stays', () => {
  it('same account: kept (cursor too)', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(BEA, 'tok-1', c);
    const e = await device(network([server]), c);
    await e.signIn({ token: 'tok-1', account: BEA });
    await learn(e, 3);
    await e.sync();
    server.token = 'tok-2';
    await e.sync(); // 401 → token cleared
    expect(e.settings().token).toBeNull();
    await learn(e, 1); // practised while signed out of the server
    await e.signIn({ token: 'tok-2', account: BEA });
    expect(e.internals.srs.size).toBe(4);
    expect(e.settings()).toMatchObject({ token: 'tok-2', account: BEA, onboarded: true });
    expect(server.log).toHaveLength(4);
    const lastBody = server.calls.filter((x) => x.path === '/api/sync').pop()!.body!;
    expect(lastBody.cursor).not.toBeNull(); // kept its place in the log
  });

  it('offline practice: kept and uploaded into the account (owner set at start-up)', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(BEA, 'tok-bea', c);
    const net = network([server]);
    const dbName = uniqueDb('offline');
    const e = await device(net, c, dbName);
    await e.setSettings({ onboarded: true, name: 'Bea' }); // "Continue offline"
    await learn(e, 3);
    expect(e.internals.owner).toBeNull(); // decided at the next start
    e.dispose();
    const e2 = await device(net, c, dbName);
    expect(e2.internals.owner).toBe('offline');
    await e2.signIn({ token: 'tok-bea', account: BEA });
    expect(e2.internals.owner).toBe(BEA.id);
    expect(e2.internals.srs.size).toBe(3);
    expect(e2.settings().name).toBe('Bea'); // own settings kept
    expect(server.log).toHaveLength(3);
  });

  it('offline practice in this session (no owner yet): kept', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(BEA, 'tok-bea', c);
    const e = await device(network([server]), c);
    await learn(e, 2);
    await e.signIn({ token: 'tok-bea', account: BEA });
    expect(e.internals.srs.size).toBe(2);
    expect(server.log).toHaveLength(2);
  });

  it('a signed-out device with an old synced log: kept, re-uploaded from the start into the new account', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const old = serverFor(ALEX, 'tok-old', c);
    const server = serverFor(BEA, 'tok-bea', c);
    const e = await device(network([old, server]), c);
    await e.setSettings({ token: 'tok-old', onboarded: true });
    await learn(e, 2);
    expect((await e.sync()).ok).toBe(true); // pending 0, cursor set
    await e.setSettings({ token: null });
    // pretend this device never had an owner (data from before §12)
    await e.internals.db!.meta.delete('owner');
    const name = e.internals.db!.name;
    e.dispose();
    const e2 = await device(network([old, server]), c, name);
    expect(e2.internals.owner).toBe('offline');
    await e2.signIn({ token: 'tok-bea', account: BEA });
    expect(server.log).toHaveLength(2);
    expect(server.calls.find((x) => x.path === '/api/sync')!.body!.cursor).toBeNull();
  });

  it("legacy (old access-code) data: kept for the admin, the code is cleared", async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(ALEX, 'tok-alex', c);
    const net = network([server]);
    const dbName = uniqueDb('legacy');
    const e = await device(net, c, dbName);
    await e.setSettings({ accessCode: 'old-code', onboarded: true, newPerDay: 12 });
    await learn(e, 3);
    e.dispose();
    const e2 = await device(net, c, dbName);
    expect(e2.internals.owner).toBe('legacy');
    await e2.signIn({ token: 'tok-alex', account: ALEX });
    expect(e2.internals.srs.size).toBe(3);
    expect(e2.settings()).toMatchObject({ accessCode: null, token: 'tok-alex', account: ALEX, newPerDay: 12 });
    expect(e2.internals.owner).toBe(ALEX.id);
    expect(await e2.internals.db!.getMeta('owner')).toBe(ALEX.id);
  });

  it('legacy data and an account that is not the admin: wiped first', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(BEA, 'tok-bea', c);
    const e = await device(network([server]), c);
    await e.setSettings({ accessCode: 'old-code', onboarded: true, theme: 'mist', newPerDay: 12 });
    await learn(e, 3);
    await e.signIn({ token: 'tok-bea', account: BEA });
    expect(e.internals.srs.size).toBe(0);
    expect(await eventCount(e)).toBe(0);
    expect(server.log).toHaveLength(0); // nothing of the old data reached Bea's log
    expect(e.settings()).toMatchObject({ accessCode: null, token: 'tok-bea', account: BEA, theme: 'mist', newPerDay: 20 });
  });

  it("another account's data: wiped, then the new account's history is restored; consistent replay", async () => {
    const c = clock(local(2026, 12, 18, 9));
    const alexServer = serverFor(ALEX, 'tok-alex', c);
    const beaServer = serverFor(BEA, 'tok-bea', c);
    const net = network([alexServer, beaServer]);
    // Bea's history, from her other device
    const other = await device(net, c);
    await other.signIn({ token: 'tok-bea', account: BEA });
    await learn(other, 2, c);
    await other.sync();

    const e = await device(net, c);
    await e.signIn({ token: 'tok-alex', account: ALEX });
    await e.setSettings({ theme: 'night', name: 'Alex', dailyCards: 100 });
    await learn(e, 5, c);
    await e.sync();
    await e.peek('w00001', 'x');
    await e.mark('w00002', false, 'x');
    const placement = await e.placement();
    expect(placement).toBeTruthy();
    const deviceId = e.internals.deviceId;
    const before = (await e.today()).steps.find((s) => s.id === 'new')!.done;
    expect(before).toBe(5);

    let notified = 0;
    e.subscribe(() => notified++);
    await e.signIn({ token: 'tok-bea', account: BEA });
    expect(notified).toBeGreaterThan(0);
    expect(e.internals.owner).toBe(BEA.id);
    expect(e.internals.deviceId).toBe(deviceId);
    expect(e.settings()).toEqual({ ...DEFAULT_SETTINGS, theme: 'night', token: 'tok-bea', account: BEA, onboarded: true });
    // only Bea's 2 answers
    expect(e.internals.srs.size).toBe(2);
    expect(await eventCount(e)).toBe(2);
    expect(e.markOf('w00002')).toBeNull();
    expect(e.placementInProgress()).toBe(false);
    const plan = await e.today();
    expect(plan.steps.find((s) => s.id === 'new')!.done).toBe(2);
    expect(e.fun().cardsToday).toBe(2);
    expect(e.lastSync()).toMatchObject({ ok: true, pulled: 2 });
    // Alex's last answers (peek, mark) were pushed before the wipe; Bea's log never got any of his
    expect(alexServer.log).toHaveLength(7);
    expect(beaServer.log).toHaveLength(2);
  });

  it('a sync still running for the old account writes nothing after the wipe', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const alexServer = serverFor(ALEX, 'tok-alex', c);
    const beaServer = serverFor(BEA, 'tok-bea', c);
    // Alex's log has 3 answers from another device
    const other = await device(network([alexServer]), c);
    await other.signIn({ token: 'tok-alex', account: ALEX });
    await learn(other, 3, c);
    await other.sync();

    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let hold = false;
    const base = network([alexServer, beaServer]);
    const net = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('Authorization');
      if (hold && String(input).includes('/api/sync') && auth === 'Bearer tok-alex') await gate;
      return base(input, init);
    }) as typeof fetch;
    const e = await device(net, c);
    await e.setSettings({ token: 'tok-alex', account: ALEX, onboarded: true });
    hold = true;
    const slow = e.sync(); // Alex's pull waits at the gate
    await e.signIn({ token: 'tok-bea', account: BEA });
    release();
    await slow;
    await new Promise((r) => setTimeout(r, 20));
    expect(e.internals.srs.size).toBe(0);
    expect(await eventCount(e)).toBe(0);
    expect(e.settings().token).toBe('tok-bea');
    // Bea's cursor is Bea's
    expect(await e.internals.db!.getMeta('syncCursor')).toBe('0');
  });

  it('a device signed in before it had an owner belongs to that account', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(BEA, 'tok-bea', c);
    const dbName = uniqueDb('owner');
    const e = await device(network([server]), c, dbName);
    await e.setSettings({ token: 'tok-bea', account: BEA, onboarded: true });
    e.dispose();
    const e2 = await device(network([server]), c, dbName);
    expect(e2.internals.owner).toBe(BEA.id);
  });

  it('rejects a response without a token or account', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const e = await device(network([]), c);
    await expect(e.signIn({ token: ' ', account: BEA })).rejects.toThrow();
    await expect(e.signIn({ token: 't', account: { id: '', username: 'x' } as Account })).rejects.toThrow();
  });
});

describe('signOut', () => {
  it('syncs first, then wipes everything but the theme and the device id', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(BEA, 'tok-bea', c);
    const e = await device(network([server]), c);
    await e.signIn({ token: 'tok-bea', account: BEA });
    await e.setSettings({ theme: 'night', name: 'Bea', newPerDay: 10, dailyCards: 30 });
    await learn(e, 3);
    await e.placement(); // an unfinished level test
    const deviceId = e.internals.deviceId;
    let notified = 0;
    e.subscribe(() => notified++);

    await e.signOut();
    expect(server.log).toHaveLength(3); // the last answers reached the account first
    expect(notified).toBeGreaterThan(0);
    expect(e.settings()).toEqual({ ...DEFAULT_SETTINGS, theme: 'night' });
    expect(e.internals.owner).toBeNull();
    expect(e.internals.deviceId).toBe(deviceId);
    expect(e.internals.srs.size).toBe(0);
    expect(await eventCount(e)).toBe(0);
    const meta = (await e.internals.db!.meta.toCollection().primaryKeys()).sort();
    expect(meta).toEqual(['counter', 'deviceId', 'settings']);
    expect(e.lastSync()).toBeNull();
    expect(e.placementInProgress()).toBe(false);
    const plan = await e.today();
    expect(plan.steps.find((s) => s.id === 'new')!.done).toBe(0);
    expect(e.fun()).toMatchObject({ cardsToday: 0, xpTotal: 0, streakDays: 0 });
    expect(e.decks().today.known).toBe(0);
    expect(await e.sync()).toMatchObject({ ok: false, error: 'unauthorized' });

    // a restart stays signed out and empty
    const name = e.internals.db!.name;
    e.dispose();
    const e2 = await device(network([server]), c, name);
    expect(e2.settings()).toEqual({ ...DEFAULT_SETTINGS, theme: 'night' });
    expect(e2.internals.srs.size).toBe(0);
    expect(e2.internals.owner).toBeNull();
    expect(e2.internals.deviceId).toBe(deviceId);
  });

  it('offline: does not wait more than ~2 s for the sync', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(BEA, 'tok-bea', c);
    const hang = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/api/')) return new Promise<Response>(() => undefined);
      return router(null)(input, init);
    }) as typeof fetch;
    const e = await device(hang, c);
    await e.setSettings({ token: 'tok-bea', account: BEA, onboarded: true });
    await learn(e, 1);
    const t0 = Date.now();
    await e.signOut();
    expect(Date.now() - t0).toBeLessThan(3_000);
    expect(e.internals.srs.size).toBe(0);
    expect(server.calls).toHaveLength(0);
  }, 10_000);
});

describe('account refresh from /api/status', () => {
  it('the admin turning on Talk & Speaking reaches settings.account and the plan', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(BEA, 'tok-bea', c);
    server.configured = { sync: true, speech: true, talk: true };
    const e = await device(network([server]), c);
    await e.signIn({ token: 'tok-bea', account: BEA });
    let plan = await e.today();
    const step = (id: string) => plan.steps.find((s) => s.id === id)!;
    expect(step('speaking')).toMatchObject({ available: false, note: 'Ask the admin to turn it on' });
    expect(step('talk')).toMatchObject({ available: false, note: 'Ask the admin to turn it on' });

    server.account = { ...BEA, ai: true };
    c.advance(STATUS_TTL_MS + 1);
    let notified = 0;
    e.subscribe(() => notified++);
    await e.today(); // stale → refreshed in the background
    await vi.waitFor(() => expect(e.settings().account?.ai).toBe(true), { timeout: 3000, interval: 5 });
    expect(notified).toBeGreaterThan(0);
    expect(await e.internals.db!.getMeta('settings')).toMatchObject({ account: { ...BEA, ai: true } });
    plan = await e.today();
    expect(step('speaking').available).toBe(true);
    expect(step('talk').available).toBe(true);
  });
});

describe('daily goal in cards', () => {
  it('fun().cardsToday counts answers today; minutesToday their time', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const e = await device(network([]), c);
    expect(e.fun()).toMatchObject({ cardsToday: 0, minutesToday: 0 });
    await learn(e, 4);
    const s = await e.session('cards', { deck: { kind: 'today' } });
    let answered = 0;
    for (let i = 0; i < 3; i++) {
      const card = await s.next();
      if (!card) break;
      await s.answer(card, answerFor(card));
      answered++;
    }
    s.finish();
    await e.peek('w00001', 'x'); // not an answer
    const plan = await e.today();
    const fun = e.fun();
    expect(fun.cardsToday).toBe(4 + answered);
    expect(fun.minutesToday).toBe(plan.minutesDone);
    expect((await e.progress()).reviewsToday).toBe(fun.cardsToday);
    c.advance(DAY);
    expect(e.fun()).toMatchObject({ cardsToday: 0, minutesToday: 0 });
  });
});

describe('settings sanitize (§12)', () => {
  it('dailyCards must be one of the choices; token trimmed; account shape-checked', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const e = await device(network([]), c);
    expect(e.settings()).toMatchObject({ dailyCards: 50, token: null, account: null });
    for (const v of [20, 30, 50, 75, 100, 150]) {
      await e.setSettings({ dailyCards: v });
      expect(e.settings().dailyCards).toBe(v);
    }
    for (const v of [0, 33, 1000, -5, NaN, '75' as unknown as number]) {
      await e.setSettings({ dailyCards: v });
      expect(e.settings().dailyCards).toBe(50);
    }
    await e.setSettings({ token: '  abc  ' });
    expect(e.settings().token).toBe('abc');
    await e.setSettings({ token: '   ' });
    expect(e.settings().token).toBeNull();
    await e.setSettings({ account: { id: 'u1', username: 'x', admin: 'yes', ai: 1, extra: 1 } as unknown as Account });
    expect(e.settings().account).toEqual({ id: 'u1', username: 'x', admin: false, ai: false });
    await e.setSettings({ account: { username: 'x' } as unknown as Account });
    expect(e.settings().account).toBeNull();
    await e.setSettings({ account: 'alex' as unknown as Account });
    expect(e.settings().account).toBeNull();
  });
});

/* ───────────── §13 waiting for approval ───────────── */

describe('§13 a pending account', () => {
  const PAT: Account = { id: 'u-pat', username: 'pat', admin: false, ai: false, status: 'pending' };

  it('practises on the device; sync keeps every event pending (no wipe, no sign-out); after approval the next sync uploads all', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(PAT, 'tok-pat', c);
    const e = await device(network([server]), c);
    await e.signIn({ token: 'tok-pat', account: PAT });
    expect(e.settings().account).toEqual(PAT);
    await learn(e, 3, c);
    const n = await eventCount(e);
    expect(n).toBeGreaterThan(0);

    const r = await e.sync();
    expect(r).toMatchObject({ ok: false, error: 'pending', pushed: 0 });
    expect(e.lastSync()).toMatchObject({ error: 'pending' });
    expect(e.settings().token).toBe('tok-pat'); // still signed in
    expect(await eventCount(e)).toBe(n); // nothing wiped
    expect(await e.internals.db!.events.where('pending').equals(1).count()).toBe(n);
    expect(server.log).toHaveLength(0);

    // automatic syncs wait for the normal cadence, not a growing failure backoff
    const sc = e.internals.sync!;
    expect(sc.retryAt).toBe(c.now() + PENDING_RETRY_MS);
    expect(await sc.auto()).toBeNull();
    c.advance(PENDING_RETRY_MS + 1);
    expect(await sc.auto()).toMatchObject({ error: 'pending' });
    expect(sc.retryAt).toBe(c.now() + PENDING_RETRY_MS);

    // the admin approves; the status refresh brings the fresh account and the next sync uploads everything
    server.account = { ...PAT, status: 'active' };
    c.advance(STATUS_TTL_MS + 1);
    await e.today();
    await vi.waitFor(() => expect(e.settings().account?.status).toBe('active'), { timeout: 3000, interval: 5 });
    expect(sc.retryAt).toBe(0); // approval lifts the wait
    const up = await e.sync();
    expect(up).toMatchObject({ ok: true, pushed: n });
    expect(server.log).toHaveLength(n);
    expect(await e.internals.db!.events.where('pending').equals(1).count()).toBe(0);
  });

  it('a sync that goes through while the device still thinks it is pending refreshes the account', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor({ ...PAT, status: 'active' }, 'tok-pat', c);
    const e = await device(network([server]), c);
    await e.signIn({ token: 'tok-pat', account: PAT });
    await vi.waitFor(() => expect(e.settings().account?.status).toBe('active'), { timeout: 3000, interval: 5 });
  });

  it('another 403 is a plain server failure (backoff), not pending', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const server = serverFor(BEA, 'tok-bea', c);
    const e = await device(network([server]), c);
    await e.signIn({ token: 'tok-bea', account: BEA });
    server.failNext = { status: 403, count: 1 };
    expect(await e.sync()).toMatchObject({ ok: false, error: 'server' });
    expect(e.settings().token).toBe('tok-bea');
  });

  it('settings keep the account status (and drop anything else)', async () => {
    const c = clock(local(2026, 12, 18, 9));
    const e = await device(network([]), c);
    await e.setSettings({ account: { ...PAT, extra: 1 } as unknown as Account });
    expect(e.settings().account).toEqual(PAT);
    await e.setSettings({ account: { ...PAT, status: 'banned' } as unknown as Account });
    expect(e.settings().account).toEqual({ id: 'u-pat', username: 'pat', admin: false, ai: false });
  });
});
