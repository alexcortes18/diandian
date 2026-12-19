import { describe, expect, it, vi } from 'vitest';
import { APPEND_CHUNK, MemoryStore, RedisRestStore, type NewAccount } from './_store';

describe('MemoryStore', () => {
  it('admit increments all counters or none', async () => {
    const s = new MemoryStore(() => 0);
    const rules = [
      { key: 'a', limit: 2, ttlSec: 60 },
      { key: 'b', limit: 1, ttlSec: 60 },
    ];
    expect(await s.admit(rules)).toBeNull();
    expect(await s.admit(rules)).toBe(1); // b is full
    expect(await s.getNumber('a')).toBe(1); // a did not move on the refused call
  });
  it('counters expire', async () => {
    let t = 0;
    const s = new MemoryStore(() => t);
    await s.admit([{ key: 'k', limit: 1, ttlSec: 60 }]);
    expect(await s.admit([{ key: 'k', limit: 1, ttlSec: 60 }])).toBe(0);
    t = 61_000;
    expect(await s.admit([{ key: 'k', limit: 1, ttlSec: 60 }])).toBeNull();
  });
  it('reserve never passes the cap', async () => {
    const s = new MemoryStore();
    expect(await s.reserve('m', 60, 100, 60)).toEqual({ ok: true, total: 60 });
    expect(await s.reserve('m', 41, 100, 60)).toEqual({ ok: false, total: 60 });
    expect(await s.reserve('m', 40, 100, 60)).toEqual({ ok: true, total: 100 });
  });
  it('logHead keeps the first epoch for the life of the store', async () => {
    const s = new MemoryStore();
    expect(await s.logHead('events', 'e1')).toEqual({ epoch: 'e1', length: 0 });
    await s.appendLog('events', [{ id: 'a', value: '{}' }]);
    expect(await s.logHead('events', 'e2')).toEqual({ epoch: 'e1', length: 1 });
    expect((await new MemoryStore().logHead('events', 'e3')).epoch).toBe('e3');
  });
});

const account = (username: string, id: string, claim = false): NewAccount => ({
  username,
  id,
  record: JSON.stringify({ id, username, admin: false }),
  adminRecord: JSON.stringify({ id, username, admin: true }),
  maxUsers: 3,
  claim,
  legacyLog: 'events',
  log: `u:${id}`,
});

describe('MemoryStore: accounts and plain values (same semantics as the Lua scripts)', () => {
  it('appendLog with a cap stores up to the cap and reports the rest; known ids are never "full"', async () => {
    const s = new MemoryStore();
    const r = await s.appendLog('l', ['a', 'b', 'c'].map((id) => ({ id, value: id })), 2);
    expect(r).toEqual({ added: 2, length: 2, full: ['c'] });
    expect(await s.appendLog('l', [{ id: 'a', value: 'a' }], 2)).toEqual({ added: 0, length: 2, full: [] });
  });
  it('getex renews the TTL; values and sessions expire', async () => {
    let t = 0;
    const s = new MemoryStore(() => t);
    await s.createSession('u1', 'h1', '{"uid":"u1"}', 100);
    t = 90_000;
    expect(await s.getex('sess:h1', 100)).toBe('{"uid":"u1"}');
    t = 180_000; // 90 s after the renewal: still alive
    expect(await s.get('sess:h1')).toBe('{"uid":"u1"}');
    t = 191_000;
    expect(await s.getex('sess:h1', 100)).toBeNull();
    expect(await s.smembers('usess:u1')).toEqual(['h1']); // the set keeps the hash until pruned
  });
  it('cas swaps only from the expected value and keeps the TTL', async () => {
    let t = 0;
    const s = new MemoryStore(() => t);
    await s.createSession('u', 'h', 'v1', 100);
    expect(await s.cas('sess:h', 'nope', 'v2')).toBe(false);
    expect(await s.cas('sess:h', 'v1', 'v2')).toBe(true);
    expect(s.ttl('sess:h')).toBe(100);
    expect(await s.cas('missing', 'x', 'y')).toBe(false);
    t = 101_000;
    expect(await s.get('sess:h')).toBeNull();
  });
  it('createAccount: taken, full, and the record + id map + set member', async () => {
    const s = new MemoryStore();
    expect((await s.createAccount(account('ann', 'id1'))).status).toBe('ok');
    expect((await s.createAccount(account('ann', 'id9'))).status).toBe('taken');
    expect(await s.get('userid:id1')).toBe('ann');
    expect(await s.smembers('users')).toEqual(['ann']);
    await s.createAccount(account('bob', 'id2'));
    await s.createAccount(account('cat', 'id3'));
    expect((await s.createAccount(account('dan', 'id4'))).status).toBe('full');
    expect(await s.get('user:dan')).toBeNull();
  });
  it('createAccount claim: first one becomes admin and gets the legacy log (with its epoch); later claims are normal', async () => {
    const s = new MemoryStore();
    await s.appendLog('events', [{ id: 'e1', value: 'v1' }, { id: 'e2', value: 'v2' }]);
    const head = await s.logHead('events', 'EPOCH1');
    expect(await s.createAccount(account('alex', 'idA', true))).toEqual({ status: 'ok', admin: true, migrated: 2 });
    expect(await s.get('admin')).toBe('idA');
    expect(JSON.parse((await s.get('user:alex'))!).admin).toBe(true);
    expect((await s.readLog('u:idA', 0, 10)).items).toEqual(['v1', 'v2']);
    expect((await s.logHead('u:idA', 'other')).epoch).toBe(head.epoch);
    expect(s.keys().filter((k) => k.endsWith(':events'))).toEqual([]);
    // a second claim is just a normal account
    expect(await s.createAccount(account('eve', 'idE', true))).toEqual({ status: 'ok', admin: false, migrated: 0 });
    expect(await s.get('admin')).toBe('idA');
  });
  it('a claim works when the account cap is reached (the admin can always be claimed once)', async () => {
    const s = new MemoryStore();
    for (const [u, id] of [['a1', 'i1'], ['a2', 'i2'], ['a3', 'i3']]) await s.createAccount(account(u, id));
    expect((await s.createAccount(account('alex', 'idA', true))).admin).toBe(true);
  });
  it('deleteAccount removes every key of the user, never the admin', async () => {
    const s = new MemoryStore();
    await s.createAccount(account('alex', 'idA', true));
    await s.createAccount(account('bob', 'idB'));
    await s.createSession('idB', 'hb1', '{}', 100);
    await s.createSession('idB', 'hb2', '{}', 100);
    await s.appendLog('u:idB', [{ id: 'x', value: 'y' }]);
    await s.logHead('u:idB', 'E');
    const before = s.keys();
    expect(await s.deleteAccount({ username: 'bob', id: 'idB', log: 'u:idB', sessions: ['hb1', 'hb2'] })).toBe('ok');
    expect(before.filter((k) => !s.keys().includes(k)).sort()).toEqual(
      ['epoch:u:idB', 'ids:u:idB', 'log:u:idB', 'sess:hb1', 'sess:hb2', 'user:bob', 'userid:idB', 'usess:idB'].sort(),
    );
    expect(await s.smembers('users')).toEqual(['alex']);
    expect(await s.deleteAccount({ username: 'bob', id: 'idB', log: 'u:idB', sessions: [] })).toBe('missing');
    expect(await s.deleteAccount({ username: 'alex', id: 'idA', log: 'u:idA', sessions: [] })).toBe('admin');
  });
  it('endSessions deletes the sessions and their set members', async () => {
    const s = new MemoryStore();
    await s.createSession('u', 'h1', '{}', 100);
    expect(await s.createSession('u', 'h2', '{}', 100)).toBe(2);
    await s.endSessions('u', ['h1']);
    expect(await s.get('sess:h1')).toBeNull();
    expect(await s.smembers('usess:u')).toEqual(['h2']);
    await s.endSessions('u', ['h2']);
    expect(s.keys()).toEqual([]);
  });
  it('logLengths and mget', async () => {
    const s = new MemoryStore();
    await s.appendLog('a', [{ id: '1', value: '1' }]);
    expect(await s.logLengths(['a', 'b'])).toEqual([1, 0]);
    await s.createAccount(account('ann', 'id1'));
    expect(await s.mget(['userid:id1', 'nope', 'users'])).toEqual(['ann', null, null]);
  });
});

describe('RedisRestStore (Upstash REST shape)', () => {
  function fake(result: unknown) {
    const f = vi.fn(async (..._args: unknown[]) => Response.json(Array.isArray(result) && Array.isArray(result[0]) ? result : { result }));
    return f;
  }
  it('admit sends one EVAL with keys, limits and ttls', async () => {
    const f = fake(0);
    const s = new RedisRestStore('https://r.upstash.io/', 'tok', f as unknown as typeof fetch);
    expect(await s.admit([{ key: 'x', limit: 10, ttlSec: 120 }])).toBeNull();
    const [url, init] = f.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://r.upstash.io');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    const cmd = JSON.parse(init.body as string) as string[];
    expect(cmd[0]).toBe('EVAL');
    expect(cmd.slice(2)).toEqual(['1', 'dd:x', '10', '120']);
  });
  it('admit maps the failing index', async () => {
    const s = new RedisRestStore('https://r', 't', fake(2) as unknown as typeof fetch);
    expect(await s.admit([{ key: 'a', limit: 1, ttlSec: 1 }, { key: 'b', limit: 1, ttlSec: 1 }])).toBe(1);
  });
  it('reserve and appendLog parse array results', async () => {
    expect(await new RedisRestStore('https://r', 't', fake([1, 500]) as unknown as typeof fetch).reserve('m', 5, 10, 60)).toEqual({ ok: true, total: 500 });
    const f = fake([2, 7]);
    const s = new RedisRestStore('https://r', 't', f as unknown as typeof fetch);
    expect(await s.appendLog('events', [{ id: 'a', value: '{}' }, { id: 'b', value: '{}' }])).toEqual({ added: 2, length: 7, full: [] });
    const cmd = JSON.parse((f.mock.calls[0] as [string, RequestInit])[1].body as string) as string[];
    expect(cmd.slice(2)).toEqual(['2', 'dd:ids:events', 'dd:log:events', '-1', 'a', '{}', 'b', '{}']);
  });
  it(`appendLog sends at most ${APPEND_CHUNK} entries per request (2,000 → 4 scripts)`, async () => {
    let n = 0;
    const f = vi.fn(async (..._args: unknown[]) => Response.json({ result: [APPEND_CHUNK, (n += APPEND_CHUNK)] }));
    const s = new RedisRestStore('https://r', 't', f as unknown as typeof fetch);
    const entries = Array.from({ length: 2000 }, (_, i) => ({ id: `e${i}`, value: '{}' }));
    expect(await s.appendLog('events', entries)).toEqual({ added: 2000, length: 2000, full: [] });
    expect(f).toHaveBeenCalledTimes(4);
    for (const call of f.mock.calls) {
      const cmd = JSON.parse((call as [string, RequestInit])[1].body as string) as string[];
      expect(cmd.length).toBe(6 + 2 * APPEND_CHUNK);
    }
  });
  it('appendLog passes the cap and returns the ids refused as full', async () => {
    const f = fake([1, 300_000, 'b', 'c']);
    const s = new RedisRestStore('https://r', 't', f as unknown as typeof fetch);
    const entries = ['a', 'b', 'c'].map((id) => ({ id, value: '{}' }));
    expect(await s.appendLog('u:x', entries, 300_000)).toEqual({ added: 1, length: 300_000, full: ['b', 'c'] });
    const cmd = JSON.parse((f.mock.calls[0] as [string, RequestInit])[1].body as string) as string[];
    expect(cmd.slice(2, 6)).toEqual(['2', 'dd:ids:u:x', 'dd:log:u:x', '300000']);
  });
  it('logHead sets the epoch only if missing and reads the length', async () => {
    const f = fake(['old', 12]);
    const s = new RedisRestStore('https://r', 't', f as unknown as typeof fetch);
    expect(await s.logHead('events', 'new')).toEqual({ epoch: 'old', length: 12 });
    const cmd = JSON.parse((f.mock.calls[0] as [string, RequestInit])[1].body as string) as string[];
    expect(cmd[1]).toContain("'NX'");
    expect(cmd.slice(2)).toEqual(['2', 'dd:epoch:events', 'dd:log:events', 'new']);
  });
  it('readLog uses one pipeline', async () => {
    const f = vi.fn(async (..._args: unknown[]) => Response.json([{ result: ['{"id":"a"}'] }, { result: 1 }]));
    const s = new RedisRestStore('https://r', 't', f as unknown as typeof fetch);
    expect(await s.readLog('events', 0, 2000)).toEqual({ items: ['{"id":"a"}'], length: 1 });
    expect((f.mock.calls[0] as [string])[0]).toBe('https://r/pipeline');
  });
  it('createAccount sends one EVAL with every key it touches (no keys built inside Lua)', async () => {
    const f = fake([0, 1, 42]);
    const s = new RedisRestStore('https://r', 't', f as unknown as typeof fetch);
    expect(await s.createAccount(account('alex', 'idA', true))).toEqual({ status: 'ok', admin: true, migrated: 42 });
    const cmd = JSON.parse((f.mock.calls[0] as [string, RequestInit])[1].body as string) as string[];
    expect(cmd[0]).toBe('EVAL');
    expect(cmd.slice(2, 13)).toEqual([
      '10',
      'dd:user:alex',
      'dd:userid:idA',
      'dd:users',
      'dd:admin',
      'dd:log:events',
      'dd:ids:events',
      'dd:epoch:events',
      'dd:log:u:idA',
      'dd:ids:u:idA',
      'dd:epoch:u:idA',
    ]);
    expect(cmd.slice(13, 17)).toEqual(['alex', 'idA', '3', '1']);
    expect(cmd[1]).toContain("'RENAME'");
    expect((await new RedisRestStore('https://r', 't', fake([1, 0, 0]) as unknown as typeof fetch).createAccount(account('a', 'b'))).status).toBe('taken');
    expect((await new RedisRestStore('https://r', 't', fake([2, 0, 0]) as unknown as typeof fetch).createAccount(account('a', 'b'))).status).toBe('full');
  });
  it('deleteAccount lists the session keys; maps the result', async () => {
    const f = fake(0);
    const s = new RedisRestStore('https://r', 't', f as unknown as typeof fetch);
    expect(await s.deleteAccount({ username: 'bob', id: 'idB', log: 'u:idB', sessions: ['h1'] })).toBe('ok');
    const cmd = JSON.parse((f.mock.calls[0] as [string, RequestInit])[1].body as string) as string[];
    expect(cmd.slice(2)).toEqual(['9', 'dd:user:bob', 'dd:userid:idB', 'dd:users', 'dd:admin', 'dd:usess:idB', 'dd:log:u:idB', 'dd:ids:u:idB', 'dd:epoch:u:idB', 'dd:sess:h1', 'bob', 'idB']);
    expect(await new RedisRestStore('https://r', 't', fake(2) as unknown as typeof fetch).deleteAccount({ username: 'a', id: 'b', log: 'u:b', sessions: [] })).toBe('admin');
    expect(await new RedisRestStore('https://r', 't', fake(1) as unknown as typeof fetch).deleteAccount({ username: 'a', id: 'b', log: 'u:b', sessions: [] })).toBe('missing');
  });
  it('getex, mget, smembers, cas and sessions use the expected commands', async () => {
    const f = vi.fn(async (..._args: unknown[]) => Response.json({ result: 'v' }));
    const s = new RedisRestStore('https://r', 't', f as unknown as typeof fetch);
    const sent = () => JSON.parse((f.mock.calls.at(-1) as [string, RequestInit])[1].body as string) as string[];
    await s.getex('sess:h', 15_552_000);
    expect(sent()).toEqual(['GETEX', 'dd:sess:h', 'EX', '15552000']);
    f.mockImplementationOnce(async () => Response.json({ result: ['a', null] }));
    expect(await s.mget(['x', 'y'])).toEqual(['a', null]);
    expect(sent()).toEqual(['MGET', 'dd:x', 'dd:y']);
    f.mockImplementationOnce(async () => Response.json({ result: 1 }));
    expect(await s.cas('user:a', 'old', 'new')).toBe(true);
    expect(sent().slice(2)).toEqual(['1', 'dd:user:a', 'old', 'new']);
    expect(sent()[1]).toContain('KEEPTTL');
    f.mockImplementationOnce(async () => Response.json({ result: 2 }));
    expect(await s.createSession('u', 'h', '{}', 60)).toBe(2);
    expect(sent().slice(2)).toEqual(['2', 'dd:sess:h', 'dd:usess:u', '{}', '60', 'h']);
    await s.endSessions('u', ['h1', 'h2']);
    expect(sent().slice(2)).toEqual(['3', 'dd:usess:u', 'dd:sess:h1', 'dd:sess:h2', 'h1', 'h2']);
    const calls = f.mock.calls.length;
    await s.endSessions('u', []);
    expect(f.mock.calls.length).toBe(calls); // nothing to send
  });
  it('throws on a Redis error (callers fail closed)', async () => {
    const f = vi.fn(async () => Response.json({ error: 'ERR' }, { status: 400 }));
    await expect(new RedisRestStore('https://r', 't', f as unknown as typeof fetch).getNumber('x')).rejects.toThrow();
  });
});
