import { describe, expect, it } from 'vitest';
import type { AdminResponse, StatusResponse, SyncResponse } from '../src/engine/types';
import { ADMIN_PER_MIN, handleAdmin } from './admin';
import { handleAuth } from './auth';
import { handleSpeech } from './speech';
import { handleStatus } from './status';
import { handleSync } from './sync';
import type { PushSend } from './_push';
import { MemoryStore } from './_store';
import { CODE, FAKE_VAPID_ENV, fakePush, fakeSubscription, makeUser, recordOf, req } from './_testutil';
import { startSession, userLog } from './_users';

const NOW = Date.UTC(2026, 11, 19, 12);

type Body = AdminResponse & { error?: { code: string; message: string } };
const toRes = (e: { toResponse(): Response }) => e.toResponse();

async function admin(store: MemoryStore, token: string | null, body: unknown, now = NOW): Promise<{ status: number; body: Body; text: string }> {
  const res = await handleAdmin(req('/api/admin', { json: body, token }), { store, now }).catch(toRes);
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) as Body, text };
}
async function statusOf(store: MemoryStore, token: string) {
  const res = await handleStatus(req('/api/status', { token }), store, NOW).catch(toRes);
  return { status: res.status, body: (await res.json()) as StatusResponse };
}

async function world() {
  const store = new MemoryStore(() => NOW);
  const boss = await makeUser(store, { username: 'alex', admin: true, now: NOW - 3000 });
  const ann = await makeUser(store, { username: 'ann', now: NOW - 2000 });
  const bob = await makeUser(store, { username: 'bob', now: NOW - 1000, password: 'bob password' });
  await store.appendLog(userLog(ann.id), [{ id: 'e1', value: '{}' }, { id: 'e2', value: '{}' }]);
  return { store, boss, ann, bob };
}

describe('access', () => {
  it('401 without a session, 403 for a non-admin (before reading the body)', async () => {
    const { store, ann } = await world();
    expect((await admin(store, null, { action: 'list' })).status).toBe(401);
    const r = await admin(store, ann.token, { action: 'list' });
    expect(r.status).toBe(403);
    expect(r.body.error).toEqual({ code: 'forbidden', message: 'Admins only.' });
    expect((await admin(store, ann.token, { action: 'list', pad: 'x'.repeat(10_000) })).status).toBe(403);
  });
  it('400 for bad requests, 413 over 4 KB, 429 over the admin rate limit', async () => {
    const { store, boss } = await world();
    expect((await admin(store, boss.token, { action: 'nope' })).status).toBe(400);
    expect((await admin(store, boss.token, { action: 'delete' })).status).toBe(400);
    expect((await admin(store, boss.token, { action: 'delete', userId: 'short' })).status).toBe(400);
    expect((await admin(store, boss.token, { action: 'list', pad: 'x'.repeat(5000) })).status).toBe(413);
    // validation errors above didn't count
    for (let i = 0; i < ADMIN_PER_MIN; i++) expect((await admin(store, boss.token, { action: 'list' })).status).toBe(200);
    expect((await admin(store, boss.token, { action: 'list' })).status).toBe(429);
  });
});

describe('list', () => {
  it('all users newest first, with events, created and lastSeen; never salts or hashes', async () => {
    const { store, boss, ann, bob } = await world();
    const r = await admin(store, boss.token, { action: 'list' });
    expect(r.status).toBe(200);
    expect(r.body.users).toEqual([
      { id: bob.id, username: 'bob', admin: false, ai: false, status: 'active', created: NOW - 1000, lastSeen: NOW - 1000, events: 0 },
      { id: ann.id, username: 'ann', admin: false, ai: false, status: 'active', created: NOW - 2000, lastSeen: NOW - 2000, events: 2 },
      // lastSeen is written at most hourly: 3 s later it still shows the sign-up time
      { id: boss.id, username: 'alex', admin: true, ai: true, status: 'active', created: NOW - 3000, lastSeen: NOW - 3000, events: 0 },
    ]);
    const rec = (await recordOf(store, 'bob'))!;
    expect(r.text).not.toContain(rec.hash);
    expect(r.text).not.toContain('"salt"');
    expect(r.text).not.toContain('"hash"');
  });
});

describe('delete', () => {
  it('removes every key of the user; their sessions end; the admin is never deleted', async () => {
    const { store, boss, ann } = await world();
    const before = store.keys();
    const r = await admin(store, boss.token, { action: 'delete', userId: ann.id });
    expect(r).toMatchObject({ status: 200, body: { ok: true } });
    const gone = before.filter((k) => !store.keys().includes(k));
    expect(gone.filter((k) => !k.startsWith('sess:')).sort()).toEqual([`ids:u:${ann.id}`, `log:u:${ann.id}`, 'user:ann', `userid:${ann.id}`, `usess:${ann.id}`].sort());
    expect(gone.filter((k) => k.startsWith('sess:'))).toHaveLength(1); // ann's one session
    expect(await store.smembers('users')).not.toContain('ann');
    expect((await statusOf(store, ann.token)).status).toBe(401);
    expect((await admin(store, boss.token, { action: 'list' })).body.users!.map((u) => u.username)).toEqual(['bob', 'alex']);

    expect((await admin(store, boss.token, { action: 'delete', userId: ann.id })).body.error).toEqual({ code: 'bad-request', message: 'No such user.' });
    const self = await admin(store, boss.token, { action: 'delete', userId: boss.id });
    expect(self.status).toBe(403);
    expect(self.body.error!.message).toBe("The admin account can't be deleted.");
    expect(await recordOf(store, 'alex')).not.toBeNull();
  });
});

describe('set-ai', () => {
  it('turns Talk & Speaking on and off; status shows it at once; speech follows it', async () => {
    const { store, boss, ann } = await world();
    const speech = async () =>
      (await handleSpeech(req('/api/speech?mode=stt', { body: new Uint8Array(10), token: ann.token }), { store, config: null, fetch, now: NOW }).catch(toRes)).status;
    expect(await speech()).toBe(403);
    expect((await admin(store, boss.token, { action: 'set-ai', userId: ann.id, ai: true })).body).toEqual({ ok: true });
    expect((await statusOf(store, ann.token)).body.account.ai).toBe(true);
    expect(await speech()).toBe(503); // allowed now; the speech key just isn't set in this test
    await admin(store, boss.token, { action: 'set-ai', userId: ann.id, ai: false });
    expect((await statusOf(store, ann.token)).body.account.ai).toBe(false);
    expect(await speech()).toBe(403);
  });
  it('400 for a non-boolean, an unknown user, or the admin itself', async () => {
    const { store, boss, ann } = await world();
    expect((await admin(store, boss.token, { action: 'set-ai', userId: ann.id, ai: 'yes' })).status).toBe(400);
    expect((await admin(store, boss.token, { action: 'set-ai', userId: 'AAAAAAAAAAAAAAAA', ai: true })).status).toBe(400);
    expect((await admin(store, boss.token, { action: 'set-ai', userId: boss.id, ai: false })).body.error!.message).toBe('The admin always has Talk & Speaking.');
  });
});

describe('reset-password', () => {
  it("sets a new password and ends that user's sessions", async () => {
    const { store, boss, bob } = await world();
    const login = async (u: string, password: string) =>
      (await handleAuth(req('/api/auth', { json: { action: 'login', username: u, password } }), { store, now: NOW, env: { ACCESS_CODE: CODE } }).catch(toRes)).status;
    expect(await login('bob', 'bob password')).toBe(200);
    expect((await admin(store, boss.token, { action: 'reset-password', userId: bob.id, password: 'short' })).status).toBe(400);
    expect((await admin(store, boss.token, { action: 'reset-password', userId: bob.id, password: 'brand new pw' })).body).toEqual({ ok: true });
    expect((await statusOf(store, bob.token)).status).toBe(401);
    expect(await store.smembers(`usess:${bob.id}`)).toEqual([]);
    expect(await login('bob', 'bob password')).toBe(401);
    expect(await login('bob', 'brand new pw')).toBe(200);
    // the admin's own session is untouched; their own password goes through Change password
    expect((await statusOf(store, boss.token)).status).toBe(200);
    expect((await admin(store, boss.token, { action: 'reset-password', userId: boss.id, password: 'brand new pw' })).status).toBe(400);
  });
});

it('a session made while the user was being deleted (login racing the delete) is refused and cleaned up', async () => {
  const { store, boss, ann } = await world();
  await admin(store, boss.token, { action: 'delete', userId: ann.id });
  const orphan = await startSession(store, ann.id, NOW);
  expect(store.keys().filter((k) => k.includes(ann.id))).toEqual([`usess:${ann.id}`]);
  expect((await statusOf(store, orphan)).status).toBe(401);
  expect(store.keys().filter((k) => k.includes(ann.id) || k.startsWith('sess:')).length).toBe(2); // only boss's and bob's sessions
  expect(store.keys().filter((k) => k.includes(ann.id))).toEqual([]);
});

/* ───────────── §13 approval, sign-up mode, push ───────────── */

describe('§13 approve and reject', () => {
  it('list shows the status; approve makes the account active and its next sync uploads', async () => {
    const { store, boss } = await world();
    const pat = await makeUser(store, { username: 'pat', status: 'pending', now: NOW - 500 });
    const listed = (await admin(store, boss.token, { action: 'list' })).body.users!;
    expect(listed.find((u) => u.username === 'pat')).toMatchObject({ status: 'pending', ai: false });
    expect(listed.find((u) => u.username === 'ann')).toMatchObject({ status: 'active' });

    const syncPat = async () => {
      const ev = { id: 'p1', deviceId: 'phone', ts: NOW - 1000, cardId: 'w00012:recog', kind: 'review', grade: 3 };
      const res = await handleSync(req('/api/sync', { json: { deviceId: 'phone', cursor: null, events: [ev] }, token: pat.token }), store, NOW).catch(toRes);
      return { status: res.status, body: (await res.json()) as SyncResponse & { error?: { code: string } } };
    };
    expect((await syncPat()).body.error!.code).toBe('pending');
    expect((await admin(store, boss.token, { action: 'approve', userId: pat.id })).body).toEqual({ ok: true });
    expect((await recordOf(store, 'pat'))!.status).toBe('active');
    expect((await statusOf(store, pat.token)).body.account.status).toBe('active');
    const after = await syncPat();
    expect(after.status).toBe(200);
    expect(after.body.accepted).toBe(1);
    expect(await store.logLengths([userLog(pat.id)])).toEqual([1]);
    // approving again is fine; an unknown id is not
    expect((await admin(store, boss.token, { action: 'approve', userId: pat.id })).status).toBe(200);
    expect((await admin(store, boss.token, { action: 'approve', userId: 'AAAAAAAAAAAAAAAA' })).body.error!.message).toBe('No such user.');
    expect((await admin(store, boss.token, { action: 'approve' })).status).toBe(400);
  });

  it('reject = delete: the pending account and its sessions are gone', async () => {
    const { store, boss } = await world();
    const pat = await makeUser(store, { username: 'pat', status: 'pending' });
    expect((await admin(store, boss.token, { action: 'delete', userId: pat.id })).status).toBe(200);
    expect(await recordOf(store, 'pat')).toBeNull();
    expect((await statusOf(store, pat.token)).status).toBe(401);
  });

  it('Talk & Speaking can only be allowed after approval', async () => {
    const { store, boss } = await world();
    const pat = await makeUser(store, { username: 'pat', status: 'pending' });
    const r = await admin(store, boss.token, { action: 'set-ai', userId: pat.id, ai: true });
    expect(r.status).toBe(400);
    expect(r.body.error!.message).toBe('Approve the account first.');
    expect((await recordOf(store, 'pat'))!.ai).toBe(false);
    await admin(store, boss.token, { action: 'approve', userId: pat.id });
    expect((await admin(store, boss.token, { action: 'set-ai', userId: pat.id, ai: true })).status).toBe(200);
    expect((await statusOf(store, pat.token)).body.account).toMatchObject({ ai: true, status: 'active' });
  });
});

describe('§13 sign-up mode', () => {
  it('set-signup-mode stores approval | open | closed; status reports it to the admin only', async () => {
    const { store, boss, ann } = await world();
    expect((await statusOf(store, boss.token)).body.admin!.signupMode).toBe('approval');
    for (const mode of ['open', 'closed', 'approval'] as const) {
      expect((await admin(store, boss.token, { action: 'set-signup-mode', mode })).body).toEqual({ ok: true, signupMode: mode });
      expect(await store.get('signup-mode')).toBe(mode);
      expect((await statusOf(store, boss.token)).body.admin!.signupMode).toBe(mode);
    }
    expect((await admin(store, boss.token, { action: 'set-signup-mode', mode: 'everyone' })).status).toBe(400);
    expect((await admin(store, ann.token, { action: 'set-signup-mode', mode: 'open' })).status).toBe(403);
    expect((await statusOf(store, ann.token)).body.admin).toBeUndefined();
  });
});

describe('§13 push', () => {
  const env = { ACCESS_CODE: CODE, ...FAKE_VAPID_ENV };
  async function adminP(store: MemoryStore, token: string, body: unknown, o: { env?: NodeJS.ProcessEnv; push?: PushSend } = {}) {
    const res = await handleAdmin(req('/api/admin', { json: body, token }), { store, now: NOW, env: o.env ?? env, push: o.push }).catch(toRes);
    return { status: res.status, body: (await res.json()) as Body };
  }

  it('subscribe validates the subscription, keeps one entry per device and at most 5 devices', async () => {
    const { store, boss, ann } = await world();
    const sub = fakeSubscription(1);
    expect((await adminP(store, boss.token, { action: 'push-subscribe', subscription: sub }, { env: {} })).status).toBe(503);
    expect((await adminP(store, ann.token, { action: 'push-subscribe', subscription: sub })).status).toBe(403);
    const bad = [
      null,
      { ...sub, endpoint: 'http://web.push.apple.com/x' },
      { ...sub, endpoint: 'https://127.0.0.1/x' },
      { ...sub, endpoint: 'https://localhost/x' },
      { ...sub, endpoint: `https://web.push.apple.com/${'x'.repeat(1100)}` },
      { ...sub, keys: { p256dh: 'short', auth: sub.keys.auth } },
      { ...sub, keys: { p256dh: sub.keys.p256dh, auth: 'AAAA' } },
      { endpoint: sub.endpoint },
    ];
    for (const subscription of bad) expect((await adminP(store, boss.token, { action: 'push-subscribe', subscription })).status).toBe(400);

    expect((await adminP(store, boss.token, { action: 'push-subscribe', subscription: sub })).body).toEqual({ ok: true, devices: 1 });
    expect((await adminP(store, boss.token, { action: 'push-subscribe', subscription: sub })).body.devices).toBe(1);
    for (let i = 2; i <= 6; i++) await adminP(store, boss.token, { action: 'push-subscribe', subscription: fakeSubscription(i) });
    const stored = JSON.parse((await store.get(`push:${boss.id}`))!) as { endpoint: string; keys: unknown; added: number }[];
    expect(stored.map((s) => s.endpoint.slice(-5))).toEqual(['sub-2', 'sub-3', 'sub-4', 'sub-5', 'sub-6']); // the oldest went
    expect(stored[0]).toEqual({ endpoint: fakeSubscription(2).endpoint, keys: fakeSubscription(2).keys, added: NOW });
    expect((await statusOf(store, boss.token)).body.admin!.push.devices).toBe(5);

    expect((await adminP(store, boss.token, { action: 'push-unsubscribe', endpoint: fakeSubscription(3).endpoint })).body).toEqual({ ok: true, devices: 4 });
    expect((await adminP(store, boss.token, { action: 'push-unsubscribe', endpoint: 'https://nope.example/x' })).body.devices).toBe(4);
    expect((await adminP(store, boss.token, { action: 'push-unsubscribe' })).status).toBe(400);
  });

  it('push-test sends to every device, reports how many accepted it and drops the gone ones', async () => {
    const { store, boss } = await world();
    expect((await adminP(store, boss.token, { action: 'push-test' }, { env: {} })).status).toBe(503);
    const push = fakePush((e) => (e.endsWith('sub-2') ? 404 : 201));
    expect((await adminP(store, boss.token, { action: 'push-test' }, { push: push.send })).body).toEqual({ ok: true, sent: 0, devices: 0 });
    for (const i of [1, 2, 3]) await adminP(store, boss.token, { action: 'push-subscribe', subscription: fakeSubscription(i) });
    const r = await adminP(store, boss.token, { action: 'push-test' }, { push: push.send });
    expect(r.body).toEqual({ ok: true, sent: 2, devices: 2 });
    expect(push.calls.map((c) => c.payload)).toEqual(Array(3).fill({ title: '點點 · Test', body: 'Notifications work on this device.', url: '#/settings', tag: 'test' }));
  });

  it('status gives the admin the public key (null without keys) and the device count', async () => {
    const { store, boss } = await world();
    const statusEnv = async (e: NodeJS.ProcessEnv) => ((await (await handleStatus(req('/api/status', { token: boss.token }), store, NOW, e)).json()) as StatusResponse).admin!;
    expect(await statusEnv({})).toEqual({ pendingCount: 0, signupMode: 'approval', push: { publicKey: null, devices: 0 } });
    await makeUser(store, { status: 'pending' });
    await makeUser(store, { status: 'pending' });
    expect(await statusEnv(env)).toEqual({ pendingCount: 2, signupMode: 'approval', push: { publicKey: FAKE_VAPID_ENV.VAPID_PUBLIC_KEY, devices: 0 } });
  });
});
