// One small storage interface for sync, accounts and the guardrail counters.
//
// Why Redis and not Vercel Blob: Blob on Hobby includes only 2,000 advanced operations
// (every upload is one) and 10,000 simple operations per month, and going over locks Blob
// for 30 days. Syncing alone writes ~20–40 times a day, and the Talk/Speech guardrails need
// an atomic counter update on every call, so Blob cannot hold this safely. It also has no
// atomic increment, which a hard money cap needs when requests run in parallel.
// Upstash Redis (Vercel Marketplace, free plan: 500K commands/month, 256 MB) fits with a
// wide margin and is reached over its REST API with plain fetch (no new dependency).
//
// Implementations: MemoryStore (tests, local dev) and RedisRestStore (production).
// Every multi-step operation is atomic: one Lua script in Redis, one synchronous block in memory.
// Scripts only touch keys they are given in KEYS (no keys built inside Lua).
//
// Key layout (all under `dd:`; CONTRACTS §12, §13):
//   user:<username>  JSON record           userid:<id>   username        users  SET of usernames
//   admin            id of the admin       sess:<hash>   JSON session    usess:<id>  SET of session hashes
//   log:<name> LIST  ids:<name> SET        epoch:<name>  the log's epoch (sync; name = 'u:<id>', legacy 'events')
//   signup-mode      approval|open|closed  push:<id>     JSON list of the admin's push subscriptions
//   rl:…, talk:…, speech:…, ai:…           counters with a TTL

export interface CounterRule {
  key: string;
  limit: number;
  ttlSec: number;
}

/** Keys of §12, relative to the `dd:` prefix. */
export const KEYS = {
  user: (username: string) => `user:${username}`,
  userid: (id: string) => `userid:${id}`,
  users: 'users',
  admin: 'admin',
  sess: (hash: string) => `sess:${hash}`,
  usess: (id: string) => `usess:${id}`,
  log: (name: string) => `log:${name}`,
  ids: (name: string) => `ids:${name}`,
  epoch: (name: string) => `epoch:${name}`,
  /** §13 approval | open | closed (missing = approval). */
  signupMode: 'signup-mode',
  /** §13 JSON array of the admin's push subscriptions. */
  push: (id: string) => `push:${id}`,
} as const;

export interface NewAccount {
  username: string;
  id: string;
  /** The record's JSON as a normal account, and as the admin (the store picks one atomically). */
  record: string;
  adminRecord: string;
  /** Refuse ('full') when this many accounts exist already. A successful admin claim is exempt. */
  maxUsers: number;
  /** The legacy code was right: try `SET NX admin`; on success move the `legacyLog` into `log`. */
  claim: boolean;
  /** The old shared log ('events') and this account's log ('u:<id>'). */
  legacyLog: string;
  log: string;
}

export interface CreateAccountResult {
  status: 'ok' | 'taken' | 'full';
  admin: boolean;
  /** Events moved from the legacy log (its length after the move). */
  migrated: number;
}

export interface Store {
  readonly kind: 'memory' | 'redis';
  /**
   * Atomically: when every counter + 1 stays ≤ its limit, increments all of them and returns
   * null. Otherwise increments nothing and returns the index of the first rule that would pass
   * its limit.
   */
  admit(rules: CounterRule[]): Promise<number | null>;
  /** Atomically adds `amount` (integer) to `key` only if the new total stays ≤ `cap`. */
  reserve(key: string, amount: number, cap: number, ttlSec: number): Promise<{ ok: boolean; total: number }>;
  /** Atomic integer add (may be negative). Returns the new total. */
  add(key: string, amount: number, ttlSec: number): Promise<number>;
  /** Integer value of a counter, 0 when missing. */
  getNumber(key: string): Promise<number>;
  /**
   * Appends entries whose id was never seen before (atomic, idempotent). With `max`, a new entry
   * that would make the log longer than `max` is not stored; its id comes back in `full`.
   */
  appendLog(name: string, entries: { id: string; value: string }[], max?: number): Promise<{ added: number; length: number; full: string[] }>;
  /** Entries [from, from + count) of the log plus its current length. */
  readLog(name: string, from: number, count: number): Promise<{ items: string[]; length: number }>;
  /**
   * The log's epoch (a random id that lives exactly as long as the store does) plus its current
   * length. The epoch is created from `fresh` on first use (atomic, set-if-missing), so a wiped or
   * replaced store gets a new epoch and old cursors can be recognised as stale.
   */
  logHead(name: string, fresh: string): Promise<{ epoch: string; length: number }>;
  /** Lengths of several logs (0 when missing). */
  logLengths(names: string[]): Promise<number[]>;

  /* ── plain values (accounts, §12) ── */
  get(key: string): Promise<string | null>;
  mget(keys: string[]): Promise<(string | null)[]>;
  /** GET that also resets the key's TTL to `ttlSec` (Redis GETEX … EX). */
  getex(key: string, ttlSec: number): Promise<string | null>;
  /** Sets `key` to `next` only while it still holds `expected` (TTL kept). */
  cas(key: string, expected: string, next: string): Promise<boolean>;
  /** Plain SET without a TTL (any old value and TTL are replaced). `nx`: only when the key is missing. True when written. */
  set(key: string, value: string, opts?: { nx?: boolean }): Promise<boolean>;
  smembers(key: string): Promise<string[]>;

  /* ── accounts (atomic) ── */
  /** Username uniqueness, the account cap, the admin claim and the legacy log move, in one step. */
  createAccount(a: NewAccount): Promise<CreateAccountResult>;
  /**
   * Deletes the record, the id map, the set member, the listed sessions, the session set and the
   * user's log. Refuses the admin ('admin'); 'missing' when `userid:<id>` doesn't name `username`.
   */
  deleteAccount(a: { username: string; id: string; log: string; sessions: string[] }): Promise<'ok' | 'missing' | 'admin'>;
  /** Stores a session (TTL) and adds its hash to the user's session set. Returns the set's size. */
  createSession(uid: string, hash: string, value: string, ttlSec: number): Promise<number>;
  /** Deletes these sessions and removes them from the user's session set. */
  endSessions(uid: string, hashes: string[]): Promise<void>;
}

const PREFIX = 'dd:';

/* ───────────── in-memory ───────────── */

type Entry =
  | { t: 'str'; v: string; exp: number }
  | { t: 'set'; v: Set<string>; exp: number }
  | { t: 'list'; v: string[]; exp: number };

/** Same key layout and semantics as Redis (TTLs included), in one Map. `exp` 0 = no TTL. */
export class MemoryStore implements Store {
  readonly kind = 'memory' as const;
  private data = new Map<string, Entry>();
  constructor(private now: () => number = Date.now) {}

  private live(key: string): Entry | undefined {
    const e = this.data.get(key);
    if (e && e.exp !== 0 && e.exp <= this.now()) {
      this.data.delete(key);
      return undefined;
    }
    return e;
  }
  private str(key: string): string | null {
    const e = this.live(key);
    if (!e) return null;
    if (e.t !== 'str') throw new Error('WRONGTYPE');
    return e.v;
  }
  private num(key: string): number {
    const n = Number(this.str(key) ?? 0);
    return Number.isFinite(n) ? n : 0;
  }
  /** INCRBY; a key without a TTL gets `ttlSec`, an existing TTL is kept. */
  private bump(key: string, by: number, ttlSec: number): number {
    const e = this.live(key);
    const next = (e ? this.num(key) : 0) + by;
    const exp = e && e.exp !== 0 ? e.exp : this.now() + ttlSec * 1000;
    this.data.set(key, { t: 'str', v: String(next), exp });
    return next;
  }
  private setOf(key: string, create: boolean): Set<string> | null {
    const e = this.live(key);
    if (e) {
      if (e.t !== 'set') throw new Error('WRONGTYPE');
      return e.v;
    }
    if (!create) return null;
    const s = new Set<string>();
    this.data.set(key, { t: 'set', v: s, exp: 0 });
    return s;
  }
  private list(key: string, create: boolean): string[] | null {
    const e = this.live(key);
    if (e) {
      if (e.t !== 'list') throw new Error('WRONGTYPE');
      return e.v;
    }
    if (!create) return null;
    const l: string[] = [];
    this.data.set(key, { t: 'list', v: l, exp: 0 });
    return l;
  }
  private del(key: string): void {
    this.data.delete(key);
  }
  /** Redis drops an empty set. */
  private dropIfEmpty(key: string): void {
    const e = this.data.get(key);
    if (e && e.t === 'set' && e.v.size === 0) this.data.delete(key);
  }

  /** Test helper: live keys without the prefix, sorted. */
  keys(): string[] {
    return [...this.data.keys()].filter((k) => this.live(k)).map((k) => k.slice(PREFIX.length)).sort();
  }
  /** Test helper: TTL left in seconds (-1 no TTL, -2 missing), like Redis TTL. */
  ttl(key: string): number {
    const e = this.live(PREFIX + key);
    if (!e) return -2;
    return e.exp === 0 ? -1 : Math.ceil((e.exp - this.now()) / 1000);
  }

  async admit(rules: CounterRule[]): Promise<number | null> {
    for (let i = 0; i < rules.length; i++) {
      if (this.num(PREFIX + rules[i].key) + 1 > rules[i].limit) return i;
    }
    for (const r of rules) this.bump(PREFIX + r.key, 1, r.ttlSec);
    return null;
  }
  async reserve(key: string, amount: number, cap: number, ttlSec: number) {
    const cur = this.num(PREFIX + key);
    if (cur + amount > cap) return { ok: false, total: cur };
    return { ok: true, total: this.bump(PREFIX + key, amount, ttlSec) };
  }
  async add(key: string, amount: number, ttlSec: number) {
    return this.bump(PREFIX + key, amount, ttlSec);
  }
  async getNumber(key: string) {
    return this.num(PREFIX + key);
  }
  async appendLog(name: string, entries: { id: string; value: string }[], max = -1) {
    if (entries.length === 0) return { added: 0, length: this.list(PREFIX + KEYS.log(name), false)?.length ?? 0, full: [] };
    const ids = this.setOf(PREFIX + KEYS.ids(name), true)!;
    const log = this.list(PREFIX + KEYS.log(name), true)!;
    const full: string[] = [];
    let added = 0;
    for (const e of entries) {
      if (ids.has(e.id)) continue;
      if (max >= 0 && log.length >= max) {
        full.push(e.id);
        continue;
      }
      ids.add(e.id);
      log.push(e.value);
      added++;
    }
    this.dropIfEmpty(PREFIX + KEYS.ids(name));
    if (log.length === 0) this.del(PREFIX + KEYS.log(name));
    return { added, length: log.length, full };
  }
  async readLog(name: string, from: number, count: number) {
    const log = this.list(PREFIX + KEYS.log(name), false);
    if (!log) return { items: [], length: 0 };
    return { items: log.slice(from, from + count), length: log.length };
  }
  async logHead(name: string, fresh: string) {
    const key = PREFIX + KEYS.epoch(name);
    let epoch = this.str(key);
    if (epoch === null) this.data.set(key, { t: 'str', v: (epoch = fresh), exp: 0 });
    return { epoch, length: this.list(PREFIX + KEYS.log(name), false)?.length ?? 0 };
  }
  async logLengths(names: string[]) {
    return names.map((n) => this.list(PREFIX + KEYS.log(n), false)?.length ?? 0);
  }

  async get(key: string) {
    return this.str(PREFIX + key);
  }
  async mget(keys: string[]) {
    return keys.map((k) => {
      const e = this.live(PREFIX + k);
      return e && e.t === 'str' ? e.v : null;
    });
  }
  async getex(key: string, ttlSec: number) {
    const e = this.live(PREFIX + key);
    if (!e || e.t !== 'str') return null;
    e.exp = this.now() + ttlSec * 1000;
    return e.v;
  }
  async cas(key: string, expected: string, next: string) {
    const e = this.live(PREFIX + key);
    if (!e || e.t !== 'str' || e.v !== expected) return false;
    e.v = next;
    return true;
  }
  async set(key: string, value: string, opts: { nx?: boolean } = {}) {
    if (opts.nx && this.live(PREFIX + key)) return false;
    this.data.set(PREFIX + key, { t: 'str', v: value, exp: 0 });
    return true;
  }
  async smembers(key: string) {
    return [...(this.setOf(PREFIX + key, false) ?? [])];
  }

  async createAccount(a: NewAccount): Promise<CreateAccountResult> {
    const P = PREFIX;
    if (this.live(P + KEYS.user(a.username))) return { status: 'taken', admin: false, migrated: 0 };
    const claim = a.claim && !this.live(P + KEYS.admin);
    if (!claim && (this.setOf(P + KEYS.users, false)?.size ?? 0) >= a.maxUsers) return { status: 'full', admin: false, migrated: 0 };
    let migrated = 0;
    if (claim) {
      this.data.set(P + KEYS.admin, { t: 'str', v: a.id, exp: 0 });
      for (const k of [KEYS.log, KEYS.ids, KEYS.epoch]) {
        const e = this.live(P + k(a.legacyLog));
        if (e) {
          this.data.delete(P + k(a.legacyLog));
          this.data.set(P + k(a.log), e);
        }
      }
      migrated = this.list(P + KEYS.log(a.log), false)?.length ?? 0;
    }
    this.data.set(P + KEYS.user(a.username), { t: 'str', v: claim ? a.adminRecord : a.record, exp: 0 });
    this.data.set(P + KEYS.userid(a.id), { t: 'str', v: a.username, exp: 0 });
    this.setOf(P + KEYS.users, true)!.add(a.username);
    return { status: 'ok', admin: claim, migrated };
  }
  async deleteAccount(a: { username: string; id: string; log: string; sessions: string[] }) {
    const P = PREFIX;
    if (this.str(P + KEYS.admin) === a.id) return 'admin' as const;
    if (this.str(P + KEYS.userid(a.id)) !== a.username) return 'missing' as const;
    for (const h of a.sessions) this.del(P + KEYS.sess(h));
    for (const k of [KEYS.usess(a.id), KEYS.log(a.log), KEYS.ids(a.log), KEYS.epoch(a.log), KEYS.user(a.username), KEYS.userid(a.id)]) this.del(P + k);
    this.setOf(P + KEYS.users, false)?.delete(a.username);
    this.dropIfEmpty(P + KEYS.users);
    return 'ok' as const;
  }
  async createSession(uid: string, hash: string, value: string, ttlSec: number) {
    this.data.set(PREFIX + KEYS.sess(hash), { t: 'str', v: value, exp: this.now() + ttlSec * 1000 });
    const s = this.setOf(PREFIX + KEYS.usess(uid), true)!;
    s.add(hash);
    return s.size;
  }
  async endSessions(uid: string, hashes: string[]) {
    for (const h of hashes) this.del(PREFIX + KEYS.sess(h));
    const s = this.setOf(PREFIX + KEYS.usess(uid), false);
    if (s) for (const h of hashes) s.delete(h);
    this.dropIfEmpty(PREFIX + KEYS.usess(uid));
  }
}

/* ───────────── Upstash Redis over REST ───────────── */

// KEYS[i] = counter, ARGV[2i-1] = limit, ARGV[2i] = ttl
const LUA_ADMIT = `
for i = 1, #KEYS do
  local c = tonumber(redis.call('GET', KEYS[i]) or '0')
  if c + 1 > tonumber(ARGV[2 * i - 1]) then return i end
end
for i = 1, #KEYS do
  local c = redis.call('INCR', KEYS[i])
  if c == 1 then redis.call('EXPIRE', KEYS[i], ARGV[2 * i]) end
end
return 0`;

// KEYS[1] = counter, ARGV = amount, cap, ttl → {ok, total}
const LUA_RESERVE = `
local c = tonumber(redis.call('GET', KEYS[1]) or '0')
local a = tonumber(ARGV[1])
if c + a > tonumber(ARGV[2]) then return {0, c} end
local t = redis.call('INCRBY', KEYS[1], a)
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[3]) end
return {1, t}`;

// KEYS[1] = counter, ARGV = amount, ttl → total
const LUA_ADD = `
local t = redis.call('INCRBY', KEYS[1], ARGV[1])
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return t`;

// KEYS = ids set, log list; ARGV = max (-1 = none), id1, value1, id2, value2, …
// → {added, length, id of every new entry refused because the log is full…}
const LUA_APPEND = `
local max = tonumber(ARGV[1])
local len = redis.call('LLEN', KEYS[2])
local n = 0
local out = {0, 0}
for i = 2, #ARGV, 2 do
  if redis.call('SISMEMBER', KEYS[1], ARGV[i]) == 0 then
    if max >= 0 and len >= max then
      out[#out + 1] = ARGV[i]
    else
      redis.call('SADD', KEYS[1], ARGV[i])
      redis.call('RPUSH', KEYS[2], ARGV[i + 1])
      n = n + 1
      len = len + 1
    end
  end
end
out[1] = n
out[2] = len
return out`;

// KEYS = epoch key, log list; ARGV = fresh epoch → {epoch, length}
const LUA_HEAD = `
redis.call('SET', KEYS[1], ARGV[1], 'NX')
return {redis.call('GET', KEYS[1]), redis.call('LLEN', KEYS[2])}`;

// KEYS[1] = key; ARGV = expected, next → 1 when swapped
const LUA_CAS = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
return 1`;

// KEYS = user:<u>, userid:<id>, users, admin, log/ids/epoch of the legacy log, log/ids/epoch of the new log
// ARGV = username, id, maxUsers, claim (1/0), record, adminRecord → {status 0 ok / 1 taken / 2 full, admin, migrated}
const LUA_CREATE_ACCOUNT = `
if redis.call('EXISTS', KEYS[1]) == 1 then return {1, 0, 0} end
local claim = ARGV[4] == '1' and redis.call('EXISTS', KEYS[4]) == 0
if not claim and redis.call('SCARD', KEYS[3]) >= tonumber(ARGV[3]) then return {2, 0, 0} end
local admin = 0
local migrated = 0
if claim then
  redis.call('SET', KEYS[4], ARGV[2], 'NX')
  admin = 1
  for i = 0, 2 do
    if redis.call('EXISTS', KEYS[5 + i]) == 1 then redis.call('RENAME', KEYS[5 + i], KEYS[8 + i]) end
  end
  migrated = redis.call('LLEN', KEYS[8])
end
if admin == 1 then redis.call('SET', KEYS[1], ARGV[6]) else redis.call('SET', KEYS[1], ARGV[5]) end
redis.call('SET', KEYS[2], ARGV[1])
redis.call('SADD', KEYS[3], ARGV[1])
return {0, admin, migrated}`;

// KEYS = user:<u>, userid:<id>, users, admin, usess:<id>, log, ids, epoch, sess:<h>…; ARGV = username, id
// → 0 ok / 1 missing / 2 admin
const LUA_DELETE_ACCOUNT = `
if redis.call('GET', KEYS[4]) == ARGV[2] then return 2 end
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 1 end
for i = 5, #KEYS do redis.call('DEL', KEYS[i]) end
redis.call('DEL', KEYS[1], KEYS[2])
redis.call('SREM', KEYS[3], ARGV[1])
return 0`;

// KEYS = sess:<h>, usess:<id>; ARGV = value, ttl, hash → size of the session set
const LUA_SESSION = `
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
redis.call('SADD', KEYS[2], ARGV[3])
return redis.call('SCARD', KEYS[2])`;

// KEYS = usess:<id>, sess:<h1>, sess:<h2>…; ARGV = h1, h2…
const LUA_END_SESSIONS = `
for i = 2, #KEYS do redis.call('DEL', KEYS[i]) end
for i = 1, #ARGV do redis.call('SREM', KEYS[1], ARGV[i]) end
return #ARGV`;

/** Entries per append script: keeps one Upstash request well under its size limit (≤ 500 × 1.5 KB). */
export const APPEND_CHUNK = 500;

type RedisValue = string | number | null | RedisValue[];

export class RedisRestStore implements Store {
  readonly kind = 'redis' as const;
  constructor(
    private url: string,
    private token: string,
    private fetchImpl: typeof fetch = fetch,
  ) {
    this.url = url.replace(/\/+$/, '');
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    const res = await this.fetchImpl(this.url + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const json = (await res.json().catch(() => null)) as unknown;
    if (!res.ok) throw new Error(`redis http ${res.status}`);
    return json;
  }

  /** One command: ["EVAL", script, numkeys, ...] → result. */
  async command(args: (string | number)[]): Promise<RedisValue> {
    const json = (await this.post('', args.map(String))) as { result?: RedisValue; error?: string } | null;
    if (!json || json.error !== undefined) throw new Error('redis command failed');
    return json.result ?? null;
  }

  async pipeline(cmds: (string | number)[][]): Promise<RedisValue[]> {
    const json = (await this.post('/pipeline', cmds.map((c) => c.map(String)))) as { result?: RedisValue; error?: string }[];
    if (!Array.isArray(json)) throw new Error('redis pipeline failed');
    return json.map((r) => {
      if (r.error !== undefined) throw new Error('redis command failed');
      return r.result ?? null;
    });
  }

  private evalScript(script: string, keys: string[], argv: (string | number)[]): Promise<RedisValue> {
    return this.command(['EVAL', script, keys.length, ...keys.map((k) => PREFIX + k), ...argv]);
  }

  async admit(rules: CounterRule[]): Promise<number | null> {
    if (rules.length === 0) return null;
    const keys = rules.map((r) => PREFIX + r.key);
    const argv = rules.flatMap((r) => [r.limit, r.ttlSec]);
    const res = Number(await this.command(['EVAL', LUA_ADMIT, keys.length, ...keys, ...argv]));
    return res === 0 ? null : res - 1;
  }
  async reserve(key: string, amount: number, cap: number, ttlSec: number) {
    const res = (await this.command(['EVAL', LUA_RESERVE, 1, PREFIX + key, Math.round(amount), Math.floor(cap), ttlSec])) as number[];
    return { ok: Number(res[0]) === 1, total: Number(res[1]) };
  }
  async add(key: string, amount: number, ttlSec: number) {
    return Number(await this.command(['EVAL', LUA_ADD, 1, PREFIX + key, Math.round(amount), ttlSec]));
  }
  async getNumber(key: string) {
    const v = await this.command(['GET', PREFIX + key]);
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? n : 0;
  }
  async appendLog(name: string, entries: { id: string; value: string }[], max = -1) {
    if (entries.length === 0) {
      return { added: 0, length: Number(await this.command(['LLEN', PREFIX + KEYS.log(name)])), full: [] };
    }
    // Each chunk is atomic and idempotent on its own (the id set), so a failure part-way leaves a
    // valid prefix that a retried push completes without duplicates.
    let added = 0;
    let length = 0;
    const full: string[] = [];
    for (let i = 0; i < entries.length; i += APPEND_CHUNK) {
      const argv = entries.slice(i, i + APPEND_CHUNK).flatMap((e) => [e.id, e.value]);
      const res = (await this.evalScript(LUA_APPEND, [KEYS.ids(name), KEYS.log(name)], [Math.floor(max), ...argv])) as RedisValue[];
      added += Number(res[0]);
      length = Number(res[1]);
      for (const id of res.slice(2)) full.push(String(id));
    }
    return { added, length, full };
  }
  async logHead(name: string, fresh: string) {
    const res = (await this.evalScript(LUA_HEAD, [KEYS.epoch(name), KEYS.log(name)], [fresh])) as RedisValue[];
    return { epoch: String(res[0] ?? ''), length: Number(res[1]) };
  }
  async readLog(name: string, from: number, count: number) {
    const key = PREFIX + KEYS.log(name);
    const [items, length] = await this.pipeline([
      ['LRANGE', key, from, from + count - 1],
      ['LLEN', key],
    ]);
    return { items: (items as string[] | null) ?? [], length: Number(length) };
  }
  async logLengths(names: string[]) {
    if (names.length === 0) return [];
    const res = await this.pipeline(names.map((n) => ['LLEN', PREFIX + KEYS.log(n)]));
    return res.map((v) => Number(v ?? 0));
  }

  async get(key: string) {
    const v = await this.command(['GET', PREFIX + key]);
    return v === null ? null : String(v);
  }
  async mget(keys: string[]) {
    if (keys.length === 0) return [];
    const res = (await this.command(['MGET', ...keys.map((k) => PREFIX + k)])) as RedisValue[] | null;
    return (res ?? []).map((v) => (v === null ? null : String(v)));
  }
  async getex(key: string, ttlSec: number) {
    const v = await this.command(['GETEX', PREFIX + key, 'EX', ttlSec]);
    return v === null ? null : String(v);
  }
  async cas(key: string, expected: string, next: string) {
    return Number(await this.evalScript(LUA_CAS, [key], [expected, next])) === 1;
  }
  async set(key: string, value: string, opts: { nx?: boolean } = {}) {
    // Upstash answers "OK", or null when NX found the key.
    return (await this.command(opts.nx ? ['SET', PREFIX + key, value, 'NX'] : ['SET', PREFIX + key, value])) !== null;
  }
  async smembers(key: string) {
    const res = (await this.command(['SMEMBERS', PREFIX + key])) as RedisValue[] | null;
    return (res ?? []).map(String);
  }

  async createAccount(a: NewAccount): Promise<CreateAccountResult> {
    const keys = [
      KEYS.user(a.username),
      KEYS.userid(a.id),
      KEYS.users,
      KEYS.admin,
      KEYS.log(a.legacyLog),
      KEYS.ids(a.legacyLog),
      KEYS.epoch(a.legacyLog),
      KEYS.log(a.log),
      KEYS.ids(a.log),
      KEYS.epoch(a.log),
    ];
    const res = (await this.evalScript(LUA_CREATE_ACCOUNT, keys, [a.username, a.id, a.maxUsers, a.claim ? 1 : 0, a.record, a.adminRecord])) as number[];
    const status = (['ok', 'taken', 'full'] as const)[Number(res[0])] ?? 'taken';
    return { status, admin: Number(res[1]) === 1, migrated: Number(res[2]) };
  }
  async deleteAccount(a: { username: string; id: string; log: string; sessions: string[] }) {
    const keys = [
      KEYS.user(a.username),
      KEYS.userid(a.id),
      KEYS.users,
      KEYS.admin,
      KEYS.usess(a.id),
      KEYS.log(a.log),
      KEYS.ids(a.log),
      KEYS.epoch(a.log),
      ...a.sessions.map(KEYS.sess),
    ];
    const res = Number(await this.evalScript(LUA_DELETE_ACCOUNT, keys, [a.username, a.id]));
    return res === 0 ? ('ok' as const) : res === 2 ? ('admin' as const) : ('missing' as const);
  }
  async createSession(uid: string, hash: string, value: string, ttlSec: number) {
    return Number(await this.evalScript(LUA_SESSION, [KEYS.sess(hash), KEYS.usess(uid)], [value, ttlSec, hash]));
  }
  async endSessions(uid: string, hashes: string[]) {
    if (hashes.length === 0) return;
    await this.evalScript(LUA_END_SESSIONS, [KEYS.usess(uid), ...hashes.map(KEYS.sess)], hashes);
  }
}

/* ───────────── selection ───────────── */

let override: Store | null | undefined;

/** Tests inject a MemoryStore (or null for "not configured"); `undefined` restores env selection. */
export function setStoreForTests(store: Store | null | undefined): void {
  override = store;
}

/**
 * The configured store, or null when no store env vars are set (every endpoint answers 503:
 * accounts live in the store; the AI/speech guardrails fail closed). The Upstash Marketplace
 * integration sets KV_REST_API_*; a directly created Upstash database uses UPSTASH_REDIS_REST_*.
 */
export function getStore(env: NodeJS.ProcessEnv = process.env): Store | null {
  if (override !== undefined) return override;
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token || !/^https:\/\//.test(url)) return null;
  return new RedisRestStore(url, token);
}
