// Reviewer attacks on the money guardrails. Run: npx vitest run --config review/vitest.config.ts review/money
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TalkRequest } from '../src/engine/types';
import { handleTalk, REPLY_MAX_TOKENS, reservationFor, callBound, type ClaudeCall, type ClaudeResult, type TalkDeps } from '../api/talk';
import { handleSpeech } from '../api/speech';
import { costMicro, spentKey, capMicroFromEnv } from '../api/_budget';
import { aiEnabled } from '../api/_config';
import { MemoryStore, type Store } from '../api/_store';
import { CODE, req } from '../api/_testutil';
import { handle } from '../api/_guard';

const NOW = Date.UTC(2026, 11, 18, 12);
const CAP = 2_000_000;
const body = (over: Partial<TalkRequest> = {}): TalkRequest => ({
  chatId: 'chat1', scenario: 'ordering-bubble-tea', level: 0, targets: ['珍珠奶茶'],
  messages: [{ role: 'assistant', text: '你好！' }, { role: 'user', text: '我要一杯珍珠奶茶。' }], ...over,
});
const okClaude = (usage = { input_tokens: 100, output_tokens: 20 }) => (): ((c: ClaudeCall) => Promise<ClaudeResult>) => async (c) =>
  ({ text: c.max_tokens === REPLY_MAX_TOKENS ? '好。' : 'null', usage, stopReason: 'end_turn' });
const mk = (over: Partial<TalkDeps> = {}) => {
  const store = new MemoryStore(() => NOW);
  const calls: ClaudeCall[] = [];
  const deps: TalkDeps = {
    store, keys: { resource: 'res', apiKey: 'k', model: 'm' }, enabled: true, capMicro: CAP, now: NOW,
    claude: () => async (c) => { calls.push(c); return okClaude()()(c); }, ...over,
  };
  const run = (b: unknown = body(), d: Partial<TalkDeps> = {}) =>
    handle(() => handleTalk(req('/api/talk', { json: b }), { ...deps, ...d }));
  return { store, calls, deps, run };
};
beforeEach(() => vi.stubEnv('ACCESS_CODE', CODE));
afterEach(() => vi.unstubAllEnvs());

/** A store wrapper that fails selected operations (Redis outage). */
function flaky(inner: MemoryStore, failOn: Set<keyof Store>): Store {
  return new Proxy(inner as unknown as Store, {
    get(t, p: string) {
      const v = (t as never)[p];
      if (typeof v !== 'function') return v;
      return (...a: unknown[]) => (failOn.has(p as keyof Store) ? Promise.reject(new Error('redis down')) : (v as (...x: unknown[]) => unknown).apply(t, a));
    },
  }) as Store;
}

describe('Redis failures fail CLOSED', () => {
  for (const op of ['admit', 'reserve'] as const) {
    it(`${op} throws → 502 and Claude is never called`, async () => {
      const t = mk(); const store = flaky(t.store, new Set([op]));
      const res = await t.run(body(), { store });
      expect(res.status).toBe(502);
      expect(t.calls).toHaveLength(0);
    });
  }
  it('settle (add) throws after the calls: reservation stays (over-counts), never under-counts', async () => {
    const t = mk(); const store = flaky(t.store, new Set(['add']));
    const res = await t.run(body(), { store });
    expect(res.status).toBe(502);
    expect(t.calls).toHaveLength(2); // the user paid for 2 calls and got an error
    expect(await t.store.getNumber(spentKey(NOW))).toBe(reservationFor(body())); // worst case kept
  });
});

describe('cost math vs real usage', () => {
  it('missing/odd usage fields do not corrupt the counter (NaN poisoning)', async () => {
    // Foundry/SDK returning usage without input_tokens (e.g. a proxy or error-shaped 200)
    const t = mk({ claude: () => async (c) => ({ text: '好', usage: { output_tokens: 5 } as never, stopReason: 'end_turn' }) });
    await t.run();
    const spent = await t.store.getNumber(spentKey(NOW));
    expect(Number.isNaN(spent)).toBe(false);
    // and a following request must still be capped, not waved through by NaN > cap === false
    const res2 = await t.run(body({ chatId: 'c2' }), { capMicro: 1 });
    expect(res2.status).toBe(402);
  });
});

describe('kill switch / cap env parsing', () => {
  it('AI_ENABLED typos fail OPEN (kill switch does not engage)', () => {
    const open = ['disabled', 'disable', 'n', 'of', 'FALSE.', 'off!', 'stop', '0.0'].filter((v) => aiEnabled({ AI_ENABLED: v } as never));
    expect(open).toEqual([]); // fails: every one of these leaves Talk ON
  });
  it('AI_CAP_USD garbage never means "unlimited"', () => {
    for (const v of ['abc', '-5', 'Infinity', 'NaN', '$2', '']) expect(capMicroFromEnv({ AI_CAP_USD: v } as never)).toBe(2_000_000);
    expect(capMicroFromEnv({ AI_CAP_USD: '1e9' } as never)).toBeLessThanOrEqual(50_000_000); // fails: 1e9 dollars accepted
  });
});

describe('client loops / many chat ids / boundaries', () => {
  it('a loop with a fresh chatId every call is stopped by the per-minute and per-day counters', async () => {
    const t = mk(); let ok = 0;
    for (let i = 0; i < 300; i++) if ((await t.run(body({ chatId: `x${i}` }), { now: NOW + i * 6_500 })).status === 200) ok++;
    expect(ok).toBe(200);
  });
  it('402/502 responses still burn the chat/day/minute counters (refused requests are not free)', async () => {
    const t = mk({ capMicro: 0 });
    for (let i = 0; i < 40; i++) await t.run(body(), { now: NOW + Math.floor(i / 10) * 60_000 });
    // chat1 is now dead for 30 days although Claude was never called
    expect(t.calls).toHaveLength(0);
    const res = await t.run(body(), { capMicro: CAP, now: NOW + 5 * 60_000 });
    expect(res.status).toBe(200); // fails → 429: a month-end 402 streak locks the chat
  });
  it('month boundary: spend is per UTC month; first request of the next month starts at 0', async () => {
    const t = mk(); const end = Date.UTC(2026, 11, 31, 23, 59, 59);
    await t.store.add(spentKey(end), CAP, 3600);
    expect((await t.run(body(), { now: end })).status).toBe(402);
    expect((await t.run(body({ chatId: 'n' }), { now: end + 2_000 })).status).toBe(200);
  });
  it('reservation leaks when the Claude client factory throws (misconfigured resource): budget drains with zero spend', async () => {
    const t = mk({ claude: () => { throw new Error('bad resource'); } });
    await t.run();
    expect(await t.store.getNumber(spentKey(NOW))).toBe(0); // fails: reserved amount stays
  });
  it('huge/malformed bodies: 64 KB cap, bad JSON, wrong types, never reach Claude', async () => {
    const t = mk();
    const bads: unknown[] = [null, [], 'x', { chatId: 1 }, body({ level: 7 as never }), body({ messages: [] }),
      body({ targets: Array(11).fill('a') }), body({ messages: [{ role: 'user', text: 'a'.repeat(301) }] }),
      body({ chatId: 'a'.repeat(65) }), { ...body(), pad: 'x'.repeat(70_000) }];
    for (const b of bads) expect([400, 413]).toContain((await t.run(b)).status);
    const raw = await handle(() => handleTalk(req('/api/talk', { body: '{not json', headers: { 'content-type': 'application/json' } }), t.deps));
    expect(raw.status).toBe(400);
    expect(t.calls).toHaveLength(0);
  });
  it('worst-case reservation per message is tiny but non-zero (12k-char chat)', () => {
    const msgs = Array.from({ length: 40 }, (_, i) => [{ role: 'assistant' as const, text: '好'.repeat(50) }, { role: 'user' as const, text: '你'.repeat(250) }]).flat();
    const r = reservationFor(body({ messages: msgs.slice(0, 80) }));
    console.info('reservation for a 12k-char chat (µ$):', r);
    expect(r).toBeLessThan(50_000);
  });
});

describe('/api/speech daily limits', () => {
  const wav = (seconds: number) => {
    const n = Math.round(seconds * 16000) * 2; const b = new Uint8Array(44 + n); const v = new DataView(b.buffer);
    b.set([82, 73, 70, 70], 0); v.setUint32(4, 36 + n, true); b.set([87, 65, 86, 69, 102, 109, 116, 32], 8); v.setUint32(16, 16, true);
    v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    b.set([100, 97, 116, 97], 36); v.setUint32(40, n, true); return b;
  };
  it('300 × 15 s calls are all accepted = 75 audio-minutes/day, ≈ 37 h/month; no seconds/spend cap exists', async () => {
    const store = new MemoryStore(() => NOW); let fetches = 0; let seconds = 0;
    const deps = { store, config: { key: 'k', region: 'eastus' }, now: NOW, fetch: (async () => { fetches++; seconds += 15; return Response.json({ RecognitionStatus: 'Success', DisplayText: 'x', NBest: [{}] }); }) as typeof fetch };
    let okN = 0;
    for (let i = 0; i < 300; i++) {
      const r = await handle(() => handleSpeech(req('/api/speech?mode=stt', { body: wav(15) }), { ...deps, now: NOW + i * 3_100 }));
      if (r.status === 200) okN++;
    }
    console.info(`speech: ${okN} calls, ${seconds / 60} audio-minutes in one day`);
    expect(seconds / 3600).toBeLessThan(0.5); // fails: 1.25 h/day accepted
  });
  it('a failing upstream is called TWICE per admitted request (retry is not counted against the daily limit)', async () => {
    const store = new MemoryStore(() => NOW); let fetches = 0;
    const deps = { store, config: { key: 'k', region: 'eastus' }, now: NOW, fetch: (async () => { fetches++; return new Response('x', { status: 503 }); }) as typeof fetch };
    for (let i = 0; i < 20; i++) await handle(() => handleSpeech(req('/api/speech?mode=stt', { body: wav(1) }), deps));
    expect(fetches).toBeLessThanOrEqual(20); // fails: 40
  });
});
