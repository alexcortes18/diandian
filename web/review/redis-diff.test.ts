// The Lua scripts of RedisRestStore against a REAL Redis, compared step by step with MemoryStore.
// Skipped unless REDIS_REST_URL points at an Upstash-style REST endpoint for a THROWAWAY database
// (it runs FLUSHDB). Local recipe: `redis-server --port 6391`, then a REST shim on :8079, then
//   REDIS_REST_URL=http://localhost:8079 npx vitest run --config review/vitest.config.ts review/redis-diff
import { describe, expect, it } from 'vitest';
import { MemoryStore, RedisRestStore, type Store } from '../api/_store';

const URL_ = process.env.REDIS_REST_URL;

async function scenario(store: Store): Promise<unknown[]> {
  const out: unknown[] = [];
  const log = (label: string, v: unknown) => out.push([label, v]);
  const ev = (i: number) => ({ id: `e${i}`, value: JSON.stringify({ id: `e${i}`, n: i }) });
  const rec = (id: string, username: string, admin = false) =>
    JSON.stringify({ id, username, salt: 's', hash: 'h', created: 1, admin, ai: admin, lastSeen: 1 });
  const acct = (username: string, id: string, claim: boolean, maxUsers = 3) => ({
    username, id, record: rec(id, username), adminRecord: rec(id, username, true), maxUsers, claim, legacyLog: 'events', log: `u:${id}`,
  });

  // the old shared log, with an epoch, like production today
  log('legacy append', await store.appendLog('events', [ev(1), ev(2), ev(3), ev(4), ev(5)]));
  log('legacy head', await store.logHead('events', 'EPOCH1'));

  log('bob', await store.createAccount(acct('bob', 'B', false)));
  log('bob again', await store.createAccount(acct('bob', 'B2', false)));
  log('alex claims', await store.createAccount(acct('alex', 'A', true)));
  log('admin key', await store.get('admin'));
  log('alex record', await store.get('user:alex'));
  log('alex head (epoch kept)', await store.logHead('u:A', 'WRONG'));
  log('alex log', await store.readLog('u:A', 0, 10));
  log('legacy gone', await store.logLengths(['events']));
  log('legacy head fresh', await store.logHead('events', 'EPOCH2'));
  log('eve late claim', await store.createAccount(acct('eve', 'E', true)));
  log('eve record', await store.get('user:eve'));
  log('zed over cap', await store.createAccount(acct('zed', 'Z', false, 3)));
  log('users', (await store.smembers('users')).sort());
  log('userid map', await store.mget(['userid:A', 'userid:B', 'userid:E', 'userid:Z']));

  log('sess 1', await store.createSession('B', 'h1', '{"uid":"B"}', 100));
  log('sess 2', await store.createSession('B', 'h2', '{"uid":"B"}', 100));
  log('getex', await store.getex('sess:h1', 200));
  log('usess', (await store.smembers('usess:B')).sort());
  await store.endSessions('B', ['h1']);
  log('after end', [await store.get('sess:h1'), (await store.smembers('usess:B')).sort()]);

  const bob = (await store.get('user:bob'))!;
  log('cas wrong', await store.cas('user:bob', 'nope', 'x'));
  const bob2 = bob.replace('"lastSeen":1', '"lastSeen":2');
  log('cas right', await store.cas('user:bob', bob, bob2));
  log('cas result', await store.get('user:bob'));

  // §13 plain SET (sign-up mode) and SET NX (the first push subscription list)
  log('set', await store.set('signup-mode', 'open'));
  log('set again', await store.set('signup-mode', 'closed'));
  log('set nx taken', await store.set('signup-mode', 'approval', { nx: true }));
  log('set nx free', await store.set('push:A', '[]', { nx: true }));
  log('set values', await store.mget(['signup-mode', 'push:A']));
  log('cas after set nx', await store.cas('push:A', '[]', '[1]'));
  log('set over a set key', [await store.set('usess:B', 'x', { nx: true }), (await store.smembers('usess:B')).sort()]);

  log('cap append', await store.appendLog('u:B', [ev(10), ev(11), ev(12)], 2));
  log('dup append', await store.appendLog('u:B', [ev(10)], 2));
  log('lengths', await store.logLengths(['u:B', 'u:A', 'u:none']));

  log('delete admin', await store.deleteAccount({ username: 'alex', id: 'A', log: 'u:A', sessions: [] }));
  log('delete wrong id', await store.deleteAccount({ username: 'bob', id: 'A', log: 'u:B', sessions: ['h2'] }));
  log('delete bob', await store.deleteAccount({ username: 'bob', id: 'B', log: 'u:B', sessions: ['h2'] }));
  log('delete bob again', await store.deleteAccount({ username: 'bob', id: 'B', log: 'u:B', sessions: ['h2'] }));
  log('bob gone', [await store.get('user:bob'), await store.get('userid:B'), await store.get('sess:h2'), (await store.smembers('usess:B')).length, await store.logLengths(['u:B'])]);
  log('users after', (await store.smembers('users')).sort());
  log('room again', await store.createAccount(acct('zed', 'Z', false, 3)));

  // counters (existing scripts)
  const rules = [{ key: 'rl:t', limit: 2, ttlSec: 60 }];
  log('admit', [await store.admit(rules), await store.admit(rules), await store.admit(rules)]);
  log('reserve', [await store.reserve('ai:m', 5, 8, 60), await store.reserve('ai:m', 5, 8, 60)]);
  log('add', await store.add('ai:m', -2, 60));
  log('getNumber', await store.getNumber('ai:m'));
  return out;
}

describe.skipIf(!URL_)('RedisRestStore Lua scripts on a real Redis', () => {
  it('behave exactly like MemoryStore', async () => {
    const redis = new RedisRestStore(URL_!, 'local');
    await redis.command(['FLUSHDB']);
    const real = await scenario(redis);
    const mem = await scenario(new MemoryStore());
    for (let i = 0; i < mem.length; i++) expect(real[i], JSON.stringify(mem[i]).slice(0, 80)).toEqual(mem[i]);
    expect(real.length).toBe(mem.length);
  });
});
