// One small storage interface for sync and the guardrail counters.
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

export interface CounterRule {
  key: string;
  limit: number;
  ttlSec: number;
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
  /** Appends entries whose id was never seen before (atomic, idempotent). */
  appendLog(name: string, entries: { id: string; value: string }[]): Promise<{ added: number; length: number }>;
  /** Entries [from, from + count) of the log plus its current length. */
  readLog(name: string, from: number, count: number): Promise<{ items: string[]; length: number }>;
  /**
   * The log's epoch (a random id that lives exactly as long as the store does) plus its current
   * length. The epoch is created from `fresh` on first use (atomic, set-if-missing), so a wiped or
   * replaced store gets a new epoch and old cursors can be recognised as stale.
   */
  logHead(name: string, fresh: string): Promise<{ epoch: string; length: number }>;
}

const PREFIX = 'dd:';

/* ───────────── in-memory ───────────── */

export class MemoryStore implements Store {
  readonly kind = 'memory' as const;
  private counters = new Map<string, { value: number; expires: number }>();
  private logs = new Map<string, { ids: Set<string>; items: string[] }>();
  private epochs = new Map<string, string>();
  constructor(private now: () => number = Date.now) {}

  private read(key: string): number {
    const c = this.counters.get(key);
    if (!c) return 0;
    if (c.expires <= this.now()) {
      this.counters.delete(key);
      return 0;
    }
    return c.value;
  }
  private write(key: string, value: number, ttlSec: number): void {
    const existing = this.counters.get(key);
    const expires = existing && existing.expires > this.now() ? existing.expires : this.now() + ttlSec * 1000;
    this.counters.set(key, { value, expires });
  }

  async admit(rules: CounterRule[]): Promise<number | null> {
    for (let i = 0; i < rules.length; i++) {
      if (this.read(PREFIX + rules[i].key) + 1 > rules[i].limit) return i;
    }
    for (const r of rules) this.write(PREFIX + r.key, this.read(PREFIX + r.key) + 1, r.ttlSec);
    return null;
  }
  async reserve(key: string, amount: number, cap: number, ttlSec: number) {
    const cur = this.read(PREFIX + key);
    if (cur + amount > cap) return { ok: false, total: cur };
    this.write(PREFIX + key, cur + amount, ttlSec);
    return { ok: true, total: cur + amount };
  }
  async add(key: string, amount: number, ttlSec: number) {
    const next = this.read(PREFIX + key) + amount;
    this.write(PREFIX + key, next, ttlSec);
    return next;
  }
  async getNumber(key: string) {
    return this.read(PREFIX + key);
  }
  async appendLog(name: string, entries: { id: string; value: string }[]) {
    let log = this.logs.get(name);
    if (!log) this.logs.set(name, (log = { ids: new Set(), items: [] }));
    let added = 0;
    for (const e of entries) {
      if (log.ids.has(e.id)) continue;
      log.ids.add(e.id);
      log.items.push(e.value);
      added++;
    }
    return { added, length: log.items.length };
  }
  async readLog(name: string, from: number, count: number) {
    const log = this.logs.get(name);
    if (!log) return { items: [], length: 0 };
    return { items: log.items.slice(from, from + count), length: log.items.length };
  }
  async logHead(name: string, fresh: string) {
    let epoch = this.epochs.get(name);
    if (epoch === undefined) this.epochs.set(name, (epoch = fresh));
    return { epoch, length: this.logs.get(name)?.items.length ?? 0 };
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

// KEYS = ids set, log list; ARGV = id1, value1, id2, value2, … → {added, length}
const LUA_APPEND = `
local n = 0
for i = 1, #ARGV, 2 do
  if redis.call('SADD', KEYS[1], ARGV[i]) == 1 then
    redis.call('RPUSH', KEYS[2], ARGV[i + 1])
    n = n + 1
  end
end
return {n, redis.call('LLEN', KEYS[2])}`;

// KEYS = epoch key, log list; ARGV = fresh epoch → {epoch, length}
const LUA_HEAD = `
redis.call('SET', KEYS[1], ARGV[1], 'NX')
return {redis.call('GET', KEYS[1]), redis.call('LLEN', KEYS[2])}`;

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
  async appendLog(name: string, entries: { id: string; value: string }[]) {
    if (entries.length === 0) {
      return { added: 0, length: Number(await this.command(['LLEN', `${PREFIX}log:${name}`])) };
    }
    // Each chunk is atomic and idempotent on its own (the id set), so a failure part-way leaves a
    // valid prefix that a retried push completes without duplicates.
    let added = 0;
    let length = 0;
    for (let i = 0; i < entries.length; i += APPEND_CHUNK) {
      const argv = entries.slice(i, i + APPEND_CHUNK).flatMap((e) => [e.id, e.value]);
      const res = (await this.command(['EVAL', LUA_APPEND, 2, `${PREFIX}ids:${name}`, `${PREFIX}log:${name}`, ...argv])) as number[];
      added += Number(res[0]);
      length = Number(res[1]);
    }
    return { added, length };
  }
  async logHead(name: string, fresh: string) {
    const res = (await this.command(['EVAL', LUA_HEAD, 2, `${PREFIX}epoch:${name}`, `${PREFIX}log:${name}`, fresh])) as RedisValue[];
    return { epoch: String(res[0] ?? ''), length: Number(res[1]) };
  }
  async readLog(name: string, from: number, count: number) {
    const key = `${PREFIX}log:${name}`;
    const [items, length] = await this.pipeline([
      ['LRANGE', key, from, from + count - 1],
      ['LLEN', key],
    ]);
    return { items: (items as string[] | null) ?? [], length: Number(length) };
  }
}

/* ───────────── selection ───────────── */

let override: Store | null | undefined;

/** Tests inject a MemoryStore (or null for "not configured"); `undefined` restores env selection. */
export function setStoreForTests(store: Store | null | undefined): void {
  override = store;
}

/**
 * The configured store, or null when no store env vars are set (sync answers 503 and the
 * AI/speech guardrails fail closed). The Upstash Marketplace integration sets KV_REST_API_*;
 * a directly created Upstash database uses UPSTASH_REDIS_REST_*.
 */
export function getStore(env: NodeJS.ProcessEnv = process.env): Store | null {
  if (override !== undefined) return override;
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token || !/^https:\/\//.test(url)) return null;
  return new RedisRestStore(url, token);
}
