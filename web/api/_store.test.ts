import { describe, expect, it, vi } from 'vitest';
import { APPEND_CHUNK, MemoryStore, RedisRestStore } from './_store';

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
    expect(await s.appendLog('events', [{ id: 'a', value: '{}' }, { id: 'b', value: '{}' }])).toEqual({ added: 2, length: 7 });
    const cmd = JSON.parse((f.mock.calls[0] as [string, RequestInit])[1].body as string) as string[];
    expect(cmd.slice(2)).toEqual(['2', 'dd:ids:events', 'dd:log:events', 'a', '{}', 'b', '{}']);
  });
  it(`appendLog sends at most ${APPEND_CHUNK} entries per request (2,000 → 4 scripts)`, async () => {
    let n = 0;
    const f = vi.fn(async (..._args: unknown[]) => Response.json({ result: [APPEND_CHUNK, (n += APPEND_CHUNK)] }));
    const s = new RedisRestStore('https://r', 't', f as unknown as typeof fetch);
    const entries = Array.from({ length: 2000 }, (_, i) => ({ id: `e${i}`, value: '{}' }));
    expect(await s.appendLog('events', entries)).toEqual({ added: 2000, length: 2000 });
    expect(f).toHaveBeenCalledTimes(4);
    for (const call of f.mock.calls) {
      const cmd = JSON.parse((call as [string, RequestInit])[1].body as string) as string[];
      expect(cmd.length).toBe(5 + 2 * APPEND_CHUNK);
    }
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
  it('throws on a Redis error (callers fail closed)', async () => {
    const f = vi.fn(async () => Response.json({ error: 'ERR' }, { status: 400 }));
    await expect(new RedisRestStore('https://r', 't', f as unknown as typeof fetch).getNumber('x')).rejects.toThrow();
  });
});
