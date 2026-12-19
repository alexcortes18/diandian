import { describe, expect, it } from 'vitest';
import type { AnswerEvent, AuthResponse, StatusResponse, SyncResponse } from '../src/engine/types';
import { FAILS_PER_USER_15MIN, handleAuth, LOGIN_PER_IP_15MIN, SIGNUP_PER_DAY, SIGNUP_PER_IP_HOUR } from './auth';
import { handleStatus } from './status';
import { handleSync } from './sync';
import { MemoryStore } from './_store';
import { CODE, makeUser, recordOf, req } from './_testutil';
import { MAX_ACCOUNTS, SESSION_TTL_SEC, userLog } from './_users';

const NOW = Date.UTC(2026, 11, 19, 12);
const DAY = 86_400_000;
const ENV = { ACCESS_CODE: CODE };

interface Res<T = AuthResponse> {
  status: number;
  body: T & { error?: { code: string; message: string } };
  text: string;
}

function clockStore() {
  const clock = { t: NOW };
  return { store: new MemoryStore(() => clock.t), clock };
}

async function auth(store: MemoryStore, body: unknown, o: { token?: string | null; ip?: string; now?: number; env?: NodeJS.ProcessEnv; raw?: BodyInit } = {}): Promise<Res> {
  const r = o.raw
    ? req('/api/auth', { body: o.raw, token: o.token })
    : req('/api/auth', { json: body, token: o.token, headers: { 'x-forwarded-for': o.ip ?? '198.51.100.1' } });
  const res = await handleAuth(r, { store, now: o.now ?? NOW, env: o.env ?? ENV }).catch((e: { toResponse(): Response }) => e.toResponse());
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text };
}

async function status(store: MemoryStore | null, token: string | null, now = NOW) {
  const res = await handleStatus(req('/api/status', { token }), store, now).catch((e: { toResponse(): Response }) => e.toResponse());
  return { status: res.status, body: (await res.json()) as StatusResponse & { error?: { code: string } } };
}

const signup = (store: MemoryStore, username: string, password = 'correct horse', extra: Record<string, unknown> = {}, o: Parameters<typeof auth>[2] = {}) =>
  auth(store, { action: 'signup', username, password, ...extra }, o);
const login = (store: MemoryStore, username: string, password: string, o: Parameters<typeof auth>[2] = {}) => auth(store, { action: 'login', username, password }, o);

describe('signup and login', () => {
  it('signup → token + account; the record keeps only a salted scrypt hash', async () => {
    const store = new MemoryStore();
    const r = await signup(store, '  Alex.Chen ', 'correct horse');
    expect(r.status).toBe(200);
    expect(r.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.body.account).toEqual({ id: expect.stringMatching(/^[A-Za-z0-9_-]{16}$/), username: 'alex.chen', admin: false, ai: false });
    expect(r.body.migrated).toBeUndefined();
    const rec = (await recordOf(store, 'alex.chen'))!;
    expect(rec).toMatchObject({ id: r.body.account!.id, username: 'alex.chen', admin: false, ai: false, created: NOW, lastSeen: NOW });
    expect(Buffer.from(rec.salt, 'base64url')).toHaveLength(16);
    expect(Buffer.from(rec.hash, 'base64url')).toHaveLength(32);
    expect(JSON.stringify(rec)).not.toContain('correct horse');
    expect(r.text).not.toContain(rec.hash);
    expect(r.text).not.toContain(rec.salt);
    // the token is stored only hashed
    expect(store.keys().join(' ')).not.toContain(r.body.token);
    expect(await store.smembers('users')).toEqual(['alex.chen']);
    expect(await store.get(`userid:${rec.id}`)).toBe('alex.chen');
  });

  it('400 for a bad username or password', async () => {
    const store = new MemoryStore();
    for (const u of ['ab', 'a'.repeat(25), 'al ex', 'álex', 'alex!', '', 42]) {
      const r = await signup(store, u as string);
      expect(r.status).toBe(400);
      expect(r.body.error!.message).toBe('Username: 3–24 characters, using a–z, 0–9, _ . -');
    }
    for (const p of ['1234567', 'x'.repeat(129), 12345678, undefined]) {
      const r = await auth(store, { action: 'signup', username: 'alex', password: p });
      expect(r.status).toBe(400);
      expect(r.body.error!.message).toBe('Password: 8–128 characters.');
    }
    expect((await signup(store, 'alex', '🐉'.repeat(8))).status).toBe(200); // 8 characters, 32 bytes
    expect((await signup(store, 'alex2', 'x'.repeat(128))).status).toBe(200);
  });

  it('409 when the username is taken (case and spaces do not matter)', async () => {
    const store = new MemoryStore();
    expect((await signup(store, 'mei')).status).toBe(200);
    const r = await signup(store, ' MEI ');
    expect(r.status).toBe(409);
    expect(r.body.error).toEqual({ code: 'conflict', message: 'That username is taken.' });
  });

  it('login → a new token; wrong password and unknown user get the same 401', async () => {
    const store = new MemoryStore();
    await signup(store, 'mei', 'correct horse');
    const ok = await login(store, 'MEI', 'correct horse');
    expect(ok.status).toBe(200);
    expect(ok.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(ok.body.account).toMatchObject({ username: 'mei', admin: false });

    const wrong = await login(store, 'mei', 'wrong horse');
    const unknown = await login(store, 'nobody', 'correct horse');
    const invalid = await login(store, 'x', 'correct horse');
    for (const r of [wrong, unknown, invalid]) {
      expect(r.status).toBe(401);
      expect(r.text).toBe(wrong.text);
    }
    expect(wrong.body.error).toEqual({ code: 'unauthorized', message: 'Wrong username or password' });
    expect((await login(store, 'mei', 'Correct horse')).status).toBe(401);
  });

  it('an unknown username still costs a full scrypt (no timing hint)', async () => {
    const store = new MemoryStore();
    await signup(store, 'mei', 'correct horse');
    const time = async (u: string) => {
      const t0 = performance.now();
      await login(store, u, 'wrong horse', { ip: `10.0.0.${u.length}` });
      return performance.now() - t0;
    };
    await time('mei'); // warm up
    const known = await time('mei');
    const unknown = await time('nobody');
    expect(unknown).toBeGreaterThan(known / 4);
    expect(unknown).toBeGreaterThan(5);
  });

  it('400 for a malformed body, an unknown action, or a missing password; 413 over 4 KB; 503 without a store', async () => {
    const store = new MemoryStore();
    expect((await auth(store, [])).status).toBe(400);
    expect((await auth(store, { action: 'nope' })).status).toBe(400);
    expect((await auth(store, { action: 'login', username: 'mei' })).status).toBe(400);
    expect((await auth(store, null, { raw: 'not json' })).status).toBe(400);
    expect((await auth(store, { action: 'signup', username: 'mei', password: 'x'.repeat(5000) })).status).toBe(413);
    const res = await handleAuth(req('/api/auth', { json: { action: 'me' } }), { store: null, now: NOW }).catch((e: { toResponse(): Response }) => e.toResponse());
    expect(res.status).toBe(503);
  });
});

describe('sessions', () => {
  it('me answers the account; logout ends only this session', async () => {
    const store = new MemoryStore();
    const a = (await signup(store, 'mei')).body.token!;
    const b = (await login(store, 'mei', 'correct horse')).body.token!;
    expect((await auth(store, { action: 'me' }, { token: a })).body.account).toMatchObject({ username: 'mei' });
    expect((await auth(store, { action: 'me' })).status).toBe(401);
    const out = await auth(store, { action: 'logout' }, { token: a });
    expect(out).toMatchObject({ status: 200, body: { account: null } });
    expect((await status(store, a)).status).toBe(401);
    expect((await status(store, b)).status).toBe(200);
    expect((await auth(store, { action: 'logout' }, { token: a })).status).toBe(401);
  });

  it('a session lasts 180 days from its last use, and each use renews it', async () => {
    const { store, clock } = clockStore();
    const { token } = await makeUser(store, { now: NOW });
    clock.t = NOW + 179 * DAY;
    expect((await status(store, token, clock.t)).status).toBe(200); // renewed here
    clock.t = NOW + 179 * DAY + (SESSION_TTL_SEC * 1000 - 1000);
    expect((await status(store, token, clock.t)).status).toBe(200);
    clock.t += SESSION_TTL_SEC * 1000 + 1000;
    const r = await status(store, token, clock.t);
    expect(r.status).toBe(401);
    expect(r.body.error!.code).toBe('unauthorized');
  });

  it('password change: checks the old one, keeps this session, ends the others', async () => {
    const store = new MemoryStore();
    const mine = (await signup(store, 'mei', 'old password')).body.token!;
    const other = (await login(store, 'mei', 'old password')).body.token!;

    const wrong = await auth(store, { action: 'password', oldPassword: 'not it', newPassword: 'new password' }, { token: mine });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error).toEqual({ code: 'forbidden', message: 'Wrong password.' });
    expect((await auth(store, { action: 'password', oldPassword: 'old password', newPassword: 'short' }, { token: mine })).status).toBe(400);

    const ok = await auth(store, { action: 'password', oldPassword: 'old password', newPassword: 'new password' }, { token: mine });
    expect(ok).toMatchObject({ status: 200, body: { account: { username: 'mei' } } });
    expect(ok.body.token).toBeUndefined();
    expect((await status(store, mine)).status).toBe(200);
    expect((await status(store, other)).status).toBe(401);
    expect((await login(store, 'mei', 'old password')).status).toBe(401);
    expect((await login(store, 'mei', 'new password')).status).toBe(200);
  });

  it('lastSeen is written at most once an hour', async () => {
    const { store, clock } = clockStore();
    const u = await makeUser(store, { now: NOW });
    clock.t = NOW + 30 * 60_000;
    await status(store, u.token, clock.t);
    expect((await recordOf(store, u.username))!.lastSeen).toBe(NOW);
    clock.t = NOW + 61 * 60_000;
    await status(store, u.token, clock.t);
    expect((await recordOf(store, u.username))!.lastSeen).toBe(clock.t);
  });
});

/* ───────────── the legacy claim ───────────── */

const OLD_EPOCH = 'oldEpoch123';
let n = 0;
function ev(deviceId: string): AnswerEvent {
  n++;
  return { id: `legacy-${deviceId}-${n}`, deviceId, ts: NOW - DAY + n, cardId: 'w00012:recog', kind: 'review', grade: 3, ms: 4000, ex: 'flip' };
}
/** The shared log as it was before accounts: 3 events, epoch OLD_EPOCH. */
async function seedLegacy(store: MemoryStore) {
  const events = [ev('mac'), ev('mac'), ev('phone')];
  await store.logHead('events', OLD_EPOCH);
  await store.appendLog(
    'events',
    events.map((e) => ({ id: e.id, value: JSON.stringify(e) })),
  );
  return events;
}
async function sync(store: MemoryStore, token: string, deviceId: string, cursor: string | null, events: AnswerEvent[] = []) {
  const res = await handleSync(req('/api/sync', { json: { deviceId, cursor, events }, token }), store, NOW).catch((e: { toResponse(): Response }) => e.toResponse());
  expect(res.status).toBe(200);
  return (await res.json()) as SyncResponse;
}

describe('legacy claim (the old access code on signup)', () => {
  it('the first right code makes the admin and moves the old log; old cursors keep working without a reset', async () => {
    const store = new MemoryStore();
    const old = await seedLegacy(store);
    const r = await signup(store, 'alex', 'correct horse', { legacyCode: CODE });
    expect(r.status).toBe(200);
    expect(r.body.account).toMatchObject({ username: 'alex', admin: true, ai: true });
    expect(r.body.migrated).toBe(3);
    const id = r.body.account!.id;
    expect(await store.get('admin')).toBe(id);
    expect((await store.readLog(userLog(id), 0, 10)).length).toBe(3);
    expect(store.keys().filter((k) => k.endsWith(':events'))).toEqual([]);

    // The Mac synced up to position 2 before the update (cursor c2.<old epoch>.2).
    const mac = await sync(store, r.body.token!, 'mac', `c2.${OLD_EPOCH}.2`, [ev('mac')]);
    expect(mac.reset).toBe(false);
    expect(mac.events.map((e) => e.id)).toEqual([old[2].id]); // the phone's event it hadn't seen
    expect(mac.cursor).toBe(`c2.${OLD_EPOCH}.4`);
    // A new device starts from null and gets everything.
    const ipad = await sync(store, r.body.token!, 'ipad', null);
    expect(ipad.events).toHaveLength(4);
  });

  it('a second claim attempt is a normal account; the admin and the log stay', async () => {
    const store = new MemoryStore();
    await seedLegacy(store);
    const first = await signup(store, 'alex', 'correct horse', { legacyCode: CODE });
    const second = await signup(store, 'mallory', 'correct horse', { legacyCode: CODE });
    expect(second.status).toBe(200);
    expect(second.body.account).toMatchObject({ admin: false, ai: false });
    expect(second.body.migrated).toBeUndefined();
    expect(await store.get('admin')).toBe(first.body.account!.id);
    expect((await sync(store, second.body.token!, 'x', null)).events).toEqual([]);
    expect((await store.readLog(userLog(first.body.account!.id), 0, 10)).length).toBe(3);
  });

  it('a wrong code (or no ACCESS_CODE on the server) → a normal account; the old log is untouched', async () => {
    const store = new MemoryStore();
    await seedLegacy(store);
    const r = await signup(store, 'eve', 'correct horse', { legacyCode: 'guess' });
    expect(r.body.account).toMatchObject({ admin: false });
    const r2 = await signup(store, 'eve2', 'correct horse', { legacyCode: CODE }, { env: {} });
    expect(r2.body.account).toMatchObject({ admin: false });
    expect(await store.get('admin')).toBeNull();
    expect((await store.readLog('events', 0, 10)).length).toBe(3);
    // the real owner can still claim it
    expect((await signup(store, 'alex', 'correct horse', { legacyCode: CODE })).body.migrated).toBe(3);
  });

  it('a claim with no old log is the admin with migrated 0', async () => {
    const store = new MemoryStore();
    const r = await signup(store, 'alex', 'correct horse', { legacyCode: CODE });
    expect(r.body).toMatchObject({ account: { admin: true }, migrated: 0 });
  });
});

/* ───────────── limits ───────────── */

describe('limits', () => {
  it(`sign-up: ${SIGNUP_PER_IP_HOUR} per IP per hour`, async () => {
    const store = new MemoryStore(() => NOW);
    for (let i = 0; i < SIGNUP_PER_IP_HOUR; i++) expect((await signup(store, `u${i}x`, 'password1', {}, { ip: '203.0.113.9' })).status).toBe(200);
    const r = await signup(store, 'u9x', 'password1', {}, { ip: '203.0.113.9' });
    expect(r.status).toBe(429);
    expect(r.body.error!.code).toBe('limit');
    expect((await signup(store, 'u9x', 'password1', {}, { ip: '203.0.113.10' })).status).toBe(200);
    expect((await signup(store, 'u10x', 'password1', {}, { ip: '203.0.113.9', now: NOW + 3_600_000 })).status).toBe(200);
  });

  it(`sign-up: ${SIGNUP_PER_DAY} per day overall (validation errors don't count)`, async () => {
    const store = new MemoryStore(() => NOW);
    for (let i = 0; i < 5; i++) expect((await signup(store, 'x')).status).toBe(400);
    const all = await Promise.all(Array.from({ length: SIGNUP_PER_DAY }, (_, i) => signup(store, `day${i}`, 'password1', {}, { ip: `10.1.0.${i}` })));
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect((await signup(store, 'late', 'password1', {}, { ip: '10.2.0.1' })).status).toBe(429);
  });

  it(`at most ${MAX_ACCOUNTS} accounts: then "Sign-ups are closed for now" (the admin claim still works)`, async () => {
    const store = new MemoryStore();
    for (let i = 0; i < MAX_ACCOUNTS; i++) await makeUser(store);
    const r = await signup(store, 'one.more');
    expect(r.status).toBe(429);
    expect(r.body.error).toEqual({ code: 'limit', message: 'Sign-ups are closed for now' });
    expect(await store.get('user:one.more')).toBeNull();
    const alex = await signup(store, 'alex', 'correct horse', { legacyCode: CODE }, { ip: '10.9.9.9' });
    expect(alex.body.account).toMatchObject({ admin: true });
  });

  it(`login: ${FAILS_PER_USER_15MIN} wrong passwords per username per 15 min, from any IP; a success gives one back`, async () => {
    const store = new MemoryStore(() => NOW);
    await signup(store, 'mei', 'correct horse');
    const wrong = (i: number) => login(store, 'mei', 'nope nope', { ip: `10.3.0.${i}` });
    for (let i = 0; i < FAILS_PER_USER_15MIN - 1; i++) expect((await wrong(i)).status).toBe(401);
    expect((await login(store, 'mei', 'correct horse')).status).toBe(200); // refunded
    expect((await wrong(50)).status).toBe(401); // the 10th failure
    const locked = await login(store, 'mei', 'correct horse', { ip: '10.4.0.1' });
    expect(locked.status).toBe(429);
    expect(locked.body.error!.message).toBe('Too many wrong passwords; wait 15 minutes.');
    // another username is not affected; the lock lifts in the next window
    expect((await login(store, 'nobody', 'x', { ip: '10.4.0.2' })).status).toBe(401);
    expect((await login(store, 'mei', 'correct horse', { now: NOW + 15 * 60_000 })).status).toBe(200);
  });

  it(`login: ${LOGIN_PER_IP_15MIN} attempts per IP per 15 min`, async () => {
    const store = new MemoryStore(() => NOW);
    const results = await Promise.all(Array.from({ length: LOGIN_PER_IP_15MIN }, (_, i) => login(store, `who${i}`, 'whatever1', { ip: '192.0.2.1' })));
    expect(results.every((r) => r.status === 401)).toBe(true);
    const r = await login(store, 'who99', 'whatever1', { ip: '192.0.2.1' });
    expect(r.status).toBe(429);
    expect(r.body.error!.message).toBe('Too many login attempts; wait 15 minutes.');
  });
});

/* ───────────── delete-me ───────────── */

describe('delete-me', () => {
  it('checks the password, then removes every key of the account; the username is free again', async () => {
    const store = new MemoryStore();
    const keysBefore = store.keys();
    const { body } = await signup(store, 'mei', 'correct horse');
    const token = body.token!;
    await sync(store, token, 'phone', null, [ev('phone'), ev('phone')]);
    const second = (await login(store, 'mei', 'correct horse')).body.token!;

    const wrong = await auth(store, { action: 'delete-me', password: 'nope nope' }, { token });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error!.message).toBe('Wrong password.');

    const ok = await auth(store, { action: 'delete-me', password: 'correct horse' }, { token });
    expect(ok).toMatchObject({ status: 200, body: { account: null } });
    expect(store.keys().filter((k) => !k.startsWith('rl:'))).toEqual(keysBefore);
    expect((await status(store, token)).status).toBe(401);
    expect((await status(store, second)).status).toBe(401);
    expect((await login(store, 'mei', 'correct horse')).status).toBe(401);
    expect((await signup(store, 'mei', 'another one')).status).toBe(200);
  });

  it('the admin cannot delete itself (403)', async () => {
    const store = new MemoryStore();
    const { body } = await signup(store, 'alex', 'correct horse', { legacyCode: CODE });
    const r = await auth(store, { action: 'delete-me', password: 'correct horse' }, { token: body.token });
    expect(r.status).toBe(403);
    expect(r.body.error).toEqual({ code: 'forbidden', message: "The admin account can't be deleted." });
    expect(await recordOf(store, 'alex')).not.toBeNull();
  });
});
