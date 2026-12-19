import { describe, expect, it } from 'vitest';
import { KEYS, MemoryStore } from './_store';
import { makeUser, recordOf, req } from './_testutil';
import {
  endAllSessions,
  hashPassword,
  newId,
  newToken,
  normalizeUsername,
  passwordOk,
  requireUser,
  startSession,
  tokenHash,
  updateUser,
  verifyPassword,
} from './_users';

const NOW = Date.UTC(2026, 11, 19, 12);

describe('usernames and passwords', () => {
  it('normalizeUsername trims, lowercases and checks ^[a-z0-9_.-]{3,24}$', () => {
    expect(normalizeUsername('  Mei_Lin.Wu-2 ')).toBe('mei_lin.wu-2');
    for (const bad of ['ab', 'x'.repeat(25), 'a b', 'ñandu', 'a@b', '', null, 7, 'x'.repeat(200)]) expect(normalizeUsername(bad)).toBeNull();
  });
  it('passwordOk: 8–128 characters (code points), never trimmed', () => {
    expect(passwordOk('12345678')).toBe(true);
    expect(passwordOk('1234567')).toBe(false);
    expect(passwordOk('       x')).toBe(true);
    expect(passwordOk('漢字'.repeat(4))).toBe(true);
    expect(passwordOk('😀'.repeat(7))).toBe(false); // 14 UTF-16 units, 7 characters
    expect(passwordOk('a'.repeat(128))).toBe(true);
    expect(passwordOk('a'.repeat(129))).toBe(false);
    expect(passwordOk(undefined)).toBe(false);
  });
  it('scrypt hash: salted, verifies only the right password, NFC-normalized', async () => {
    const a = await hashPassword('correct horse');
    const b = await hashPassword('correct horse');
    expect(a.hash).not.toBe(b.hash);
    expect(await verifyPassword('correct horse', a)).toBe(true);
    expect(await verifyPassword('correct horsE', a)).toBe(false);
    expect(await verifyPassword(undefined, a)).toBe(false);
    expect(await verifyPassword('correct horse', null)).toBe(false);
    const nfc = await hashPassword('café pass');
    expect(await verifyPassword('café pass', nfc)).toBe(true); // same text typed as e + combining accent
  });
  it('ids and tokens', () => {
    expect(newId()).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(newToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(tokenHash('abc')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('requireUser', () => {
  it('accepts "Bearer" in any case and refuses other schemes', async () => {
    const store = new MemoryStore();
    const u = await makeUser(store);
    expect((await requireUser(req('/x', { headers: { authorization: `bearer ${u.token}` } }), store, NOW)).username).toBe(u.username);
    await expect(requireUser(req('/x', { headers: { authorization: u.token } }), store, NOW)).rejects.toMatchObject({ code: 'unauthorized', message: 'Log in first.' });
    await expect(requireUser(req('/x', { token: 'x'.repeat(43) }), store, NOW)).rejects.toMatchObject({ code: 'unauthorized', message: 'Your session ended, log in again.' });
    await expect(requireUser(req('/x', { token: u.token }), null, NOW)).rejects.toMatchObject({ code: 'not-configured' });
  });
  it('the session key is the SHA-256 of the token, with a 180-day TTL', async () => {
    const store = new MemoryStore();
    const u = await makeUser(store);
    expect(store.ttl(KEYS.sess(tokenHash(u.token)))).toBe(180 * 86_400);
    expect(JSON.parse((await store.get(KEYS.sess(tokenHash(u.token))))!)).toMatchObject({ uid: u.id });
  });
});

describe('sessions', () => {
  it('endAllSessions keeps the one given', async () => {
    const store = new MemoryStore();
    const u = await makeUser(store);
    const second = await startSession(store, u.id, NOW);
    await endAllSessions(store, u.id, tokenHash(second));
    expect(await store.smembers(KEYS.usess(u.id))).toEqual([tokenHash(second)]);
    await expect(requireUser(req('/x', { token: u.token }), store, NOW)).rejects.toMatchObject({ code: 'unauthorized' });
    expect((await requireUser(req('/x', { token: second }), store, NOW)).id).toBe(u.id);
  });
  it('expired sessions are pruned from the session set once it grows past 20', async () => {
    const clock = { t: NOW };
    const store = new MemoryStore(() => clock.t);
    const u = await makeUser(store, { now: NOW });
    for (let i = 0; i < 19; i++) await startSession(store, u.id, clock.t);
    expect(await store.smembers(KEYS.usess(u.id))).toHaveLength(20);
    clock.t += 181 * 86_400_000; // all expired
    const fresh = await startSession(store, u.id, clock.t);
    expect(await store.smembers(KEYS.usess(u.id))).toEqual([tokenHash(fresh)]);
  });
});

describe('updateUser (compare-and-set)', () => {
  it('a concurrent write between read and write is retried, so neither change is lost', async () => {
    const store = new MemoryStore();
    const u = await makeUser(store);
    const realCas = store.cas.bind(store);
    let raced = false;
    store.cas = async (key, expected, next) => {
      if (!raced) {
        raced = true;
        // someone else (e.g. the lastSeen write) changes the record first
        const rec = JSON.parse(expected);
        await realCas(key, expected, JSON.stringify({ ...rec, lastSeen: 12345 }));
      }
      return realCas(key, expected, next);
    };
    const out = await updateUser(store, u.id, (r) => ({ ...r, ai: true }));
    expect(out).toMatchObject({ ai: true, lastSeen: 12345 });
    expect(await recordOf(store, u.username)).toMatchObject({ ai: true, lastSeen: 12345 });
  });
  it('null for an unknown user; gives up (502) after 5 lost races', async () => {
    const store = new MemoryStore();
    expect(await updateUser(store, newId(), (r) => r)).toBeNull();
    const u = await makeUser(store);
    store.cas = async () => false;
    await expect(updateUser(store, u.id, (r) => r)).rejects.toMatchObject({ code: 'upstream' });
  });
});
