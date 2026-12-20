import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TalkRequest, TalkResponse } from '../src/engine/types';
import { callBound, CORRECTION_MAX_TOKENS, handleTalk, REPLY_MAX_TOKENS, reservationFor, talkChatKey, type ClaudeCall, type ClaudeResult, type TalkDeps } from './talk';
import { costMicro, spentKey, type TokenUsage } from './_budget';
import { MemoryStore } from './_store';
import { errorCode, makeUser, req, type TestUser } from './_testutil';

const NOW = Date.UTC(2026, 11, 18, 12);
const CAP = 2_000_000; // $2 in micro-USD

const body = (over: Partial<TalkRequest> = {}): TalkRequest => ({
  chatId: 'chat1',
  scenario: 'ordering-bubble-tea',
  level: 0,
  targets: ['珍珠奶茶', '半糖'],
  messages: [
    { role: 'assistant', text: '你好！請問要喝什麼？' },
    { role: 'user', text: '我要一杯珍珠奶茶，半糖去冰。' },
  ],
  ...over,
});

type Behaviour = (call: ClaudeCall, n: number) => Promise<ClaudeResult>;
const okReply: Behaviour = async (call) =>
  call.max_tokens === REPLY_MAX_TOKENS
    ? { text: '好的！要大杯還是中杯？', usage: { input_tokens: 1000, output_tokens: 50 }, stopReason: 'end_turn' }
    : { text: '{"original":"我要一杯珍珠奶茶，半糖去冰。","better":"我要一杯珍珠奶茶，半糖去冰。","note":""}', usage: { input_tokens: 200, output_tokens: 40 }, stopReason: 'end_turn' };

function setup(behaviour: Behaviour = okReply, over: Partial<TalkDeps> = {}, userOpts: { ai?: boolean } = { ai: true }) {
  const calls: ClaudeCall[] = [];
  let billed = 0;
  const store = new MemoryStore(() => NOW);
  /** The signed-in learner (Talk & Speaking allowed unless `userOpts.ai` is false). */
  const user: Promise<TestUser> = makeUser(store, { ...userOpts, now: NOW });
  const deps: TalkDeps = {
    store,
    keys: { resource: 'res', apiKey: 'secret-key', model: 'claude-haiku-5-5' },
    enabled: true,
    capMicro: CAP,
    now: NOW,
    claude: () => async (call) => {
      calls.push(call);
      const r = await behaviour(call, calls.length);
      billed += costMicro(r.usage);
      return r;
    },
    ...over,
  };
  const run = async (b: unknown = body(), d: Partial<TalkDeps> = {}) =>
    handleTalk(req('/api/talk', { json: b, token: (await user).token }), { ...deps, ...d }).catch((e: { toResponse?: () => Response }) => {
      if (!e.toResponse) throw e;
      return e.toResponse();
    });
  return { store, deps, calls, run, user, billed: () => billed };
}
const json = async (r: Response) => (await r.json()) as TalkResponse;
const spent = (s: MemoryStore) => s.getNumber(spentKey(NOW));
const httpError = (status: number) => Object.assign(new Error(`http ${status}`), { status });

afterEach(() => vi.unstubAllEnvs());

describe('configuration', () => {
  it('401 without a session', async () => {
    const { deps } = setup();
    const res = await handleTalk(req('/api/talk', { json: body(), token: null }), deps).catch((e) => e.toResponse());
    expect(res.status).toBe(401);
  });
  it('403 for an account without Talk & Speaking, with no call and no counter moved', async () => {
    const t = setup(okReply, {}, { ai: false });
    const res = await t.run();
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe('forbidden');
    expect(t.calls).toHaveLength(0);
    expect(await t.store.getNumber(talkChatKey((await t.user).id, 'chat1'))).toBe(0);
  });
  it('the per-chat counter is per user: the same chatId of two users does not add up', async () => {
    const t = setup();
    expect((await t.run()).status).toBe(200);
    const other = await makeUser(t.store, { ai: true, now: NOW });
    const res = await handleTalk(req('/api/talk', { json: body(), token: other.token }), t.deps);
    expect((await json(res)).left).toBe(39);
  });
  it('503 without keys or without a store', async () => {
    expect((await setup(okReply, { keys: null }).run()).status).toBe(503);
    expect((await setup(okReply, { store: null }).run()).status).toBe(503);
  });
  it('503 when AI_ENABLED=false, with no call made', async () => {
    const t = setup(okReply, { enabled: false });
    const res = await t.run();
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe('not-configured');
    expect(t.calls).toHaveLength(0);
  });
  it('413 for a body over 64 KB, 400 for an unknown scenario', async () => {
    const t = setup();
    expect((await t.run({ ...body(), pad: 'x'.repeat(70_000) })).status).toBe(413);
    expect((await t.run(body({ scenario: 'nope' }))).status).toBe(400);
  });
});

describe('a normal message', () => {
  it('makes exactly two calls with thinking-free small budgets and returns the reply', async () => {
    const t = setup();
    const res = await t.run();
    expect(res.status).toBe(200);
    const r = await json(res);
    expect(t.calls.map((c) => c.max_tokens).sort()).toEqual([CORRECTION_MAX_TOKENS, REPLY_MAX_TOKENS].sort());
    expect(r.reply).toBe('好的！要大杯還是中杯？');
    expect(r.correction).toBeNull(); // "better" equals the original → no correction
    expect(r.left).toBe(39);
    // Opening line is the assistant's: a user turn is prepended so Claude's history starts with "user".
    const replyCall = t.calls.find((c) => c.max_tokens === REPLY_MAX_TOKENS)!;
    expect(replyCall.messages[0].role).toBe('user');
    expect(replyCall.system).toContain('Traditional Chinese');
    expect(replyCall.system).toContain('珍珠奶茶、半糖');
  });

  it('usage → cost math, and the reservation is replaced by the real cost', async () => {
    const t = setup();
    const r = await json(await t.run());
    // (1000 × 0.10 + 50 × 0.50) × 1.1 = 137.5 → 138 µ$; (200 × 0.10 + 40 × 0.50) × 1.1 = 44 µ$
    expect(r.usage).toEqual({ inputTokens: 1200, outputTokens: 90, costUsd: 0.000182 });
    expect(await spent(t.store)).toBe(182);
    expect(r.budget).toMatchObject({ month: '2026-12', spentUsd: 0.000182, capUsd: 2, warn: false, blocked: false });
  });

  it('returns a gentle correction when there is a real error', async () => {
    const t = setup(async (call) =>
      call.max_tokens === REPLY_MAX_TOKENS
        ? { text: '好！', usage: { input_tokens: 10, output_tokens: 5 }, stopReason: 'end_turn' }
        : { text: '```json\n{"original":"我要坐出租車","better":"我要坐計程車","note":"In Taiwan a taxi is 計程車."}\n```', usage: { input_tokens: 10, output_tokens: 5 }, stopReason: 'end_turn' },
    );
    const r = await json(await t.run(body({ messages: [{ role: 'user', text: '我要坐出租車' }] })));
    expect(r.correction).toEqual({ original: '我要坐出租車', better: '我要坐計程車', note: 'In Taiwan a taxi is 計程車.' });
  });
});

describe('budget cap', () => {
  it('402 when the month is already at the cap, without calling Claude', async () => {
    const t = setup();
    await t.store.add(spentKey(NOW), CAP, 3600);
    const res = await t.run();
    expect(res.status).toBe(402);
    expect(await errorCode(res)).toBe('budget-reached');
    expect(t.calls).toHaveLength(0);
  });

  it('402 when spent + this message’s worst case would pass the cap (pre-check)', async () => {
    const worst = reservationFor(body());
    expect(worst).toBeGreaterThan(0);
    const t = setup();
    await t.store.add(spentKey(NOW), CAP - worst + 1, 3600);
    expect((await t.run()).status).toBe(402);
    expect(t.calls).toHaveLength(0);

    const t2 = setup();
    await t2.store.add(spentKey(NOW), CAP - worst, 3600);
    expect((await t2.run()).status).toBe(200);
  });

  it('warns at 80%', async () => {
    const t = setup();
    await t.store.add(spentKey(NOW), 0.8 * CAP, 3600);
    const r = await json(await t.run());
    expect(r.budget!.warn).toBe(true);
    expect(r.budget!.blocked).toBe(false);
  });
});

describe('message limits', () => {
  it('429 at the 41st learner message of a chat (server count)', async () => {
    const t = setup();
    for (let i = 0; i < 40; i++) {
      const res = await t.run(body(), { now: NOW + Math.floor(i / 10) * 60_000 });
      expect(res.status).toBe(200);
      if (i === 39) expect((await json(res)).left).toBe(0);
    }
    const res = await t.run(body(), { now: NOW + 10 * 60_000 });
    expect(res.status).toBe(429);
    expect(await errorCode(res)).toBe('limit');
    // A new chat still works.
    expect((await t.run(body({ chatId: 'chat2' }), { now: NOW + 11 * 60_000 })).status).toBe(200);
  });

  it('429 when the request itself carries more than 40 learner messages', async () => {
    const messages = Array.from({ length: 41 }, (_, i) => ({ role: 'user' as const, text: `第${i}句` }));
    expect((await setup().run(body({ messages }))).status).toBe(429);
  });

  it('429 for the 11th message in one minute', async () => {
    const t = setup();
    for (let i = 0; i < 10; i++) expect((await t.run(body({ chatId: `c${i}` }))).status).toBe(200);
    expect((await t.run(body({ chatId: 'c10' }))).status).toBe(429);
  });

  it('429 after 200 messages in a day', async () => {
    const t = setup();
    for (let i = 0; i < 200; i++) {
      expect((await t.run(body({ chatId: `d${i}` }), { now: NOW + Math.floor(i / 10) * 60_000 })).status).toBe(200);
    }
    expect((await t.run(body({ chatId: 'd200' }), { now: NOW + 30 * 60_000 })).status).toBe(429);
  });
});

describe('retries', () => {
  it('retries a 5xx exactly once, then 502; the failed attempts count at their worst case', async () => {
    const t = setup(async (call) => {
      if (call.max_tokens === REPLY_MAX_TOKENS) throw httpError(529);
      return okReply(call, 0);
    });
    const res = await t.run();
    expect(res.status).toBe(502);
    expect(t.calls.filter((c) => c.max_tokens === REPLY_MAX_TOKENS)).toHaveLength(2);
    expect(t.calls.filter((c) => c.max_tokens === CORRECTION_MAX_TOKENS)).toHaveLength(1);
    expect(await spent(t.store)).toBeGreaterThan(0);
    expect(await spent(t.store)).toBeLessThanOrEqual(reservationFor(body()));
  });

  it('retries a timeout once and succeeds', async () => {
    let n = 0;
    const t = setup(async (call) => {
      if (call.max_tokens === REPLY_MAX_TOKENS && n++ === 0) {
        const e = new Error('Request timed out.');
        e.name = 'APIConnectionTimeoutError';
        throw e;
      }
      return okReply(call, 0);
    });
    expect((await t.run()).status).toBe(200);
    expect(t.calls.filter((c) => c.max_tokens === REPLY_MAX_TOKENS)).toHaveLength(2);
  });

  it('does not retry a 400', async () => {
    const t = setup(async (call) => {
      if (call.max_tokens === REPLY_MAX_TOKENS) throw httpError(400);
      return okReply(call, 0);
    });
    expect((await t.run()).status).toBe(502);
    expect(t.calls.filter((c) => c.max_tokens === REPLY_MAX_TOKENS)).toHaveLength(1);
  });

  it('a failed correction call still returns the reply, with no correction', async () => {
    const t = setup(async (call) => {
      if (call.max_tokens === CORRECTION_MAX_TOKENS) throw httpError(500);
      return okReply(call, 0);
    });
    const r = await json(await t.run());
    expect(r.reply).toBeTruthy();
    expect(r.correction).toBeNull();
  });
});

describe('runaway client', () => {
  // Worst possible billing: every call uses every input token it could and all max_tokens.
  const worstBilling: Behaviour = async (call) => {
    const usage: TokenUsage = { input_tokens: callBound(call), output_tokens: call.max_tokens };
    return { text: call.max_tokens === REPLY_MAX_TOKENS ? '好。' : 'null', usage, stopReason: 'max_tokens' };
  };

  it('500 parallel requests with the message limits lifted: spend never passes the cap', async () => {
    const cap = 50_000; // $0.05, so the cap (not the message limits) is what stops it
    const t = setup(worstBilling, { capMicro: cap, limits: { perChat: 1e6, perDay: 1e6, perMinute: 1e6 } });
    const results = await Promise.all(Array.from({ length: 500 }, (_, i) => t.run(body({ chatId: `r${i}` }))));
    const codes = results.map((r) => r.status);
    const okCount = codes.filter((c) => c === 200).length;
    const refused = codes.filter((c) => c === 402).length;
    expect(okCount + refused).toBe(500);
    expect(okCount).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
    expect(t.billed()).toBeLessThanOrEqual(cap); // what Azure would really bill
    expect(await spent(t.store)).toBe(t.billed()); // the counter matches it exactly
    console.info(`runaway (cap $0.05): ${okCount} answered, ${refused} refused with 402, billed $${(t.billed() / 1e6).toFixed(6)}`);
  });

  it('500 parallel requests with the default limits: only 10 get through (per-minute limit)', async () => {
    const t = setup(worstBilling);
    const results = await Promise.all(Array.from({ length: 500 }, (_, i) => t.run(body({ chatId: `q${i}` }))));
    expect(results.filter((r) => r.status === 200)).toHaveLength(10);
    expect(results.filter((r) => r.status === 429)).toHaveLength(490);
    expect(t.calls).toHaveLength(20);
    expect(t.billed()).toBeLessThanOrEqual(CAP);
  });

  it('500 sequential requests over a whole day at the defaults stay under $2', async () => {
    const t = setup(worstBilling);
    let ok = 0;
    for (let i = 0; i < 500; i++) {
      const r = await t.run(body({ chatId: `s${Math.floor(i / 40)}` }), { now: NOW + i * 7_000 });
      if (r.status === 200) ok++;
    }
    expect(ok).toBe(200); // the daily limit
    expect(t.billed()).toBeLessThanOrEqual(CAP);
  });
});

describe('refunds and settling', () => {
  const chatCount = async (t: { store: MemoryStore; user: Promise<TestUser> }) => t.store.getNumber(talkChatKey((await t.user).id, 'chat1'));

  it('402 gives the message counters back (a month-end streak never locks a chat)', async () => {
    const t = setup(okReply, { capMicro: 0 });
    for (let i = 0; i < 45; i++) expect((await t.run(body(), { now: NOW + i * 60_000 })).status).toBe(402);
    expect(await chatCount(t)).toBe(0);
    expect(t.calls).toHaveLength(0);
    expect((await t.run(body(), { capMicro: CAP })).status).toBe(200);
    expect(await chatCount(t)).toBe(1);
  });

  it('502 after retries gives the message counters back; the $ counter keeps the possible spend', async () => {
    const t = setup(async () => {
      throw httpError(500);
    });
    expect((await t.run()).status).toBe(502);
    expect(await chatCount(t)).toBe(0);
    expect(await spent(t.store)).toBeGreaterThan(0);
  });

  it('a throwing client factory releases the whole reservation and the counters', async () => {
    const t = setup(okReply, {
      claude: () => {
        throw new Error('bad resource');
      },
    });
    await expect(t.run()).rejects.toThrow('bad resource'); // `handle` turns this into a 502
    expect(await spent(t.store)).toBe(0);
    expect(await chatCount(t)).toBe(0);
  });

  it('missing or non-finite usage settles at the reserved worst case, never NaN', async () => {
    for (const usage of [{ output_tokens: 5 }, { input_tokens: Number.NaN, output_tokens: 5 }, { input_tokens: 1, output_tokens: Infinity }]) {
      const t = setup(async () => ({ text: '好', usage: usage as never, stopReason: 'end_turn' }));
      const r = await json(await t.run());
      expect(await spent(t.store)).toBe(reservationFor(body()));
      expect(Number.isFinite(r.usage.costUsd)).toBe(true);
      expect(Number.isFinite(r.usage.inputTokens)).toBe(true);
    }
  });
});
