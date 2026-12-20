// §14 Own keys (BYOK) on /api/talk and /api/speech. Every upstream call is mocked: no real Anthropic or Azure request,
// no real key (the keys below are made up and only have the right shape).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KeyTestResponse, TalkRequest, TalkResponse } from '../src/engine/types';
import { encodeWavBytes } from '../src/voice/wav';
import { handleSpeech, speechSecondsKeys, tokenUrl, type SpeechDeps } from './speech';
import { anthropicDirect, CORRECTION_MAX_TOKENS, handleTalk, REPLY_MAX_TOKENS, talkChatKey, type ClaudeCall, type OwnAnthropic, type TalkDeps } from './talk';
import { spentKey } from './_budget';
import { anthropicKeyProblem, maskKey, OWN_KEY_HEADERS, regionProblem, scrub, speechKeyProblem } from './_keyshape';
import { OWN_LIMITS } from './_ownkeys';
import { MemoryStore, type CounterRule } from './_store';
import { errorCode, makeUser, req, type TestUser } from './_testutil';

const NOW = Date.UTC(2026, 11, 20, 12);
const CAP = 2_000_000;
/** Made-up keys with the right shape. */
const ANT_KEY = 'sk-ant-api03-FAKEfakeFAKEfakeFAKEfakeFAKEfake0123456789_-abcdEFGH';
const SPEECH_KEY = 'FakeSpeechKey0000000000000000000000000000000000000000000000000000000000000000000000';
const REGION = 'japaneast';

/** A MemoryStore that remembers every counter key it was asked to move (to prove the app's counters stay untouched). */
class SpyStore extends MemoryStore {
  touched = new Set<string>();
  override admit(rules: CounterRule[]) {
    rules.forEach((r) => this.touched.add(r.key));
    return super.admit(rules);
  }
  override reserve(key: string, amount: number, cap: number, ttlSec: number) {
    this.touched.add(key);
    return super.reserve(key, amount, cap, ttlSec);
  }
  override add(key: string, amount: number, ttlSec: number) {
    this.touched.add(key);
    return super.add(key, amount, ttlSec);
  }
}

const talkBody = (over: Partial<TalkRequest> = {}): TalkRequest => ({
  chatId: 'own1',
  scenario: 'ordering-bubble-tea',
  level: 0,
  targets: ['珍珠奶茶'],
  messages: [{ role: 'assistant', text: '你好！請問要喝什麼？' }, { role: 'user', text: '我要一杯珍珠奶茶。' }],
  ...over,
});

/** Everything printed to the console during a test, to check that no key is ever logged. */
let printed: string[];
beforeEach(() => {
  printed = [];
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => { printed.push(args.map(String).join(' ')); });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const neverLogged = (...keys: string[]) => { for (const k of keys) expect(printed.join('\n')).not.toContain(k); };

/* ───────────── Talk ───────────── */

function talkSetup(opts: { ai?: boolean; status?: 'active' | 'pending'; over?: Partial<TalkDeps> } = {}) {
  const store = new SpyStore(() => NOW);
  const user: Promise<TestUser> = makeUser(store, { ai: opts.ai ?? false, status: opts.status ?? 'active', now: NOW });
  const ownCalls: ClaudeCall[] = [];
  const ownKeys: string[] = [];
  const appClaude = vi.fn();
  const fakeOwn = (key: string): OwnAnthropic => {
    ownKeys.push(key);
    return {
      claude: async (call) => {
        ownCalls.push(call);
        return call.max_tokens === REPLY_MAX_TOKENS
          ? { text: '好的！要大杯嗎？', usage: { input_tokens: 1000, output_tokens: 50 }, stopReason: 'end_turn' }
          : { text: 'null', usage: { input_tokens: 200, output_tokens: 4 }, stopReason: 'end_turn' };
      },
      check: async () => undefined,
    };
  };
  const deps: TalkDeps = {
    store,
    // The app's own Talk is OFF (no keys, AI_ENABLED=false): own keys must still work.
    keys: null,
    enabled: false,
    capMicro: CAP,
    claude: appClaude,
    now: NOW,
    own: fakeOwn,
    ...opts.over,
  };
  const run = async (b: unknown = talkBody(), headers: Record<string, string> = { [OWN_KEY_HEADERS.anthropicKey]: ANT_KEY }, path = '/api/talk', d: Partial<TalkDeps> = {}) =>
    handleTalk(req(path, { json: b, token: (await user).token, headers }), { ...deps, ...d }).catch((e: { toResponse?: () => Response }) => {
      if (!e.toResponse) throw e;
      return e.toResponse();
    });
  return { store, user, deps, run, ownCalls, ownKeys, appClaude };
}

describe('Talk with an own Anthropic key', () => {
  it('uses the learner’s key, not the app’s: works without app keys, with AI_ENABLED=false and without `ai`', async () => {
    const t = talkSetup();
    const res = await t.run();
    expect(res.status).toBe(200);
    const r = (await res.json()) as TalkResponse;
    expect(r.reply).toBe('好的！要大杯嗎？');
    expect(r.ownKey).toBe(true);
    expect(r.budget).toBeNull();
    expect(r.left).toBe(39);
    expect(t.ownKeys).toEqual([ANT_KEY]);
    expect(t.appClaude).not.toHaveBeenCalled();
    // same two calls as the app's Talk: reply (300) + correction (200), same prompts
    expect(t.ownCalls.map((c) => c.max_tokens).sort()).toEqual([CORRECTION_MAX_TOKENS, REPLY_MAX_TOKENS].sort());
    expect(t.ownCalls.find((c) => c.max_tokens === REPLY_MAX_TOKENS)!.system).toContain('Traditional Chinese');
    // list price, no Azure surcharge: 1000×0.1 + 50×0.5 + 200×0.1 + 4×0.5 = 147 µ$
    expect(r.usage).toEqual({ inputTokens: 1200, outputTokens: 54, costUsd: 0.000147 });
  });

  it('never touches the app’s budget or global Talk counters, even when the app’s month is at its cap', async () => {
    const t = talkSetup();
    await t.store.add(spentKey(NOW), CAP, 3600); // the app's budget is used up
    t.store.touched.clear();
    expect((await t.run()).status).toBe(200);
    expect(await t.store.getNumber(spentKey(NOW))).toBe(CAP);
    const touched = [...t.store.touched];
    expect(touched).not.toContain(spentKey(NOW));
    expect(touched.filter((k) => /^talk:(min|day):/.test(k))).toEqual([]);
    const { id } = await t.user;
    expect(touched.sort()).toEqual([talkChatKey(id, 'own1'), `talk:own:day:${id}:2026-12-20`, `talk:own:min:${id}:${Math.floor(NOW / 60_000)}`].sort());
  });

  it('403 `pending` for an account waiting for approval, without a call', async () => {
    const t = talkSetup({ status: 'pending' });
    const res = await t.run();
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe('pending');
    expect(t.ownKeys).toEqual([]);
  });

  it('401 without a session, even with a key', async () => {
    const t = talkSetup();
    const res = await handleTalk(req('/api/talk', { json: talkBody(), token: null, headers: { [OWN_KEY_HEADERS.anthropicKey]: ANT_KEY } }), t.deps)
      .catch((e) => e.toResponse());
    expect(res.status).toBe(401);
  });

  it.each([
    ['not a key', 'hello'],
    ['an admin key', 'sk-ant-admin01-FAKEfakeFAKEfakeFAKEfakeFAKEfake'],
    ['a key with a space', 'sk-ant-api03-FAKE fakeFAKEfakeFAKEfakeFAKEfake'],
    ['an empty value', ''],
    ['a very long value', `sk-ant-api03-${'a'.repeat(400)}`],
  ])('400 for %s, without echoing it and without a call', async (_label, value) => {
    const t = talkSetup();
    const res = await t.run(talkBody(), { [OWN_KEY_HEADERS.anthropicKey]: value });
    expect(res.status).toBe(400);
    const text = await res.text();
    if (value.length > 3) expect(text).not.toContain(value);
    expect(t.ownKeys).toEqual([]);
  });

  it('per-user limits (10 a minute) instead of the app’s; a refused or failed message gives its counters back', async () => {
    const t = talkSetup();
    for (let i = 0; i < OWN_LIMITS.talkPerMinute; i++) expect((await t.run(talkBody({ chatId: `c${i}` }))).status).toBe(200);
    const res = await t.run(talkBody({ chatId: 'c-last' }));
    expect(res.status).toBe(429);
    const { id } = await t.user;
    expect(await t.store.getNumber(talkChatKey(id, 'c-last'))).toBe(0);
  });

  it('shares the per-chat limit (40) with the app’s Talk', async () => {
    const t = talkSetup();
    const { id } = await t.user;
    await t.store.add(talkChatKey(id, 'own1'), 40, 3600);
    const res = await t.run();
    expect(res.status).toBe(429);
    expect(t.ownCalls).toHaveLength(0);
  });

  it('503 when OWN_KEYS_ENABLED=false on the server', async () => {
    const t = talkSetup({ over: { ownKeys: false } });
    const res = await t.run();
    expect(res.status).toBe(503);
    expect(t.ownCalls).toHaveLength(0);
  });

  it('a rejected key → 400 `key-rejected` (not 401, which would end the session); counters given back', async () => {
    const t = talkSetup({
      over: { own: () => ({ claude: async () => { throw Object.assign(new Error('401'), { status: 401 }); }, check: async () => undefined }) },
    });
    const res = await t.run();
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('key-rejected');
    const { id } = await t.user;
    expect(await t.store.getNumber(talkChatKey(id, 'own1'))).toBe(0);
  });

  it('without the header nothing changes: the app’s rules apply (403 without `ai`)', async () => {
    const t = talkSetup();
    const res = await t.run(talkBody(), {});
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe('forbidden');
  });
});

describe('Talk key test (?mode=test)', () => {
  it('checks the key and answers the model, without a body or a Claude call', async () => {
    const check = vi.fn(async () => undefined);
    const claude = vi.fn();
    const t = talkSetup({ over: { own: () => ({ claude, check }) } });
    const res = await t.run(undefined, undefined, '/api/talk?mode=test');
    expect(res.status).toBe(200);
    expect((await res.json()) as KeyTestResponse).toEqual({ ok: true, service: 'anthropic', detail: 'claude-haiku-5-5' });
    expect(check).toHaveBeenCalledTimes(1);
    expect(claude).not.toHaveBeenCalled();
  });

  it('at most 5 tests a minute per user', async () => {
    const t = talkSetup();
    for (let i = 0; i < OWN_LIMITS.testPerMinute; i++) expect((await t.run(undefined, undefined, '/api/talk?mode=test')).status).toBe(200);
    expect((await t.run(undefined, undefined, '/api/talk?mode=test')).status).toBe(429);
  });
});

/* ───────────── the real SDK client, with a mocked fetch ───────────── */

type Seen = { url: string; method: string; headers: Headers; body: unknown };
function mockAnthropic(answer: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    const s: Seen = { url: r.url, method: r.method, headers: r.headers, body: r.method === 'GET' ? null : await r.json() };
    seen.push(s);
    return answer(s);
  });
  return { fetch: f as unknown as typeof fetch, seen };
}
const message = (text: string) => Response.json({
  id: 'msg_fake', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
  content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
  usage: { input_tokens: 900, output_tokens: 30 },
});
const apiError = (status: number, type: string, msg: string) => Response.json({ type: 'error', error: { type, message: msg } }, { status });

describe('anthropicDirect (SDK request format, mocked fetch)', () => {
  it('sends Claude Haiku 5.5 with thinking off to api.anthropic.com with only the learner’s key, ignoring server env', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-api03-OWNERownerOWNERownerOWNERowner000');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'owner-token-should-not-be-used');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://elsewhere.example');
    const m = mockAnthropic(() => message('好！'));
    const own = anthropicDirect(ANT_KEY, m.fetch);
    const r = await own.claude({ system: 'sys', messages: [{ role: 'user', content: '你好' }], max_tokens: REPLY_MAX_TOKENS });
    expect(r).toEqual({ text: '好！', usage: expect.objectContaining({ input_tokens: 900, output_tokens: 30 }), stopReason: 'end_turn' });
    const s = m.seen[0];
    expect(s.url).toBe('https://api.anthropic.com/v1/messages');
    expect(s.body).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 300, system: 'sys', thinking: { type: 'disabled' }, messages: [{ role: 'user', content: '你好' }] });
    const auth = `${s.headers.get('x-api-key') ?? ''} ${s.headers.get('authorization') ?? ''}`;
    expect(auth).toContain(ANT_KEY);
    expect(auth).not.toContain('OWNER');
    expect(auth).not.toContain('owner-token');
    expect(s.headers.get('anthropic-version')).toBeTruthy();
  });

  it('the key check is a free model lookup (GET /v1/models/claude-haiku-5-5), no tokens', async () => {
    const m = mockAnthropic(() => Response.json({ id: 'claude-haiku-5-5', type: 'model', display_name: 'Claude Haiku 5.5', created_at: '2026-01-01T00:00:00Z' }));
    await anthropicDirect(ANT_KEY, m.fetch).check();
    expect(m.seen).toHaveLength(1);
    expect(m.seen[0].method).toBe('GET');
    expect(m.seen[0].url).toBe('https://api.anthropic.com/v1/models/claude-haiku-5-5');
  });

  it('end to end: a rejected key never appears in the response or the logs', async () => {
    const m = mockAnthropic(() => apiError(401, 'authentication_error', `invalid x-api-key ${ANT_KEY}`));
    const t = talkSetup({ over: { own: (k) => anthropicDirect(k, m.fetch) } });
    const res = await t.run();
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain('key-rejected');
    expect(text).not.toContain(ANT_KEY);
    neverLogged(ANT_KEY);
  });

  it('end to end: Anthropic’s own words come through (credit), with the key scrubbed out', async () => {
    const m = mockAnthropic(() => apiError(400, 'invalid_request_error', `Your credit balance is too low (key ${ANT_KEY}).`));
    const t = talkSetup({ over: { own: (k) => anthropicDirect(k, m.fetch) } });
    const res = await t.run(undefined, undefined, '/api/talk?mode=test');
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(res.status).toBe(400);
    expect(body.error.code).toBe('key-rejected');
    expect(body.error.message).toContain('credit balance is too low');
    expect(body.error.message).not.toContain(ANT_KEY);
    neverLogged(ANT_KEY);
  });

  it('end to end: a working chat returns the reply and nothing of the key', async () => {
    const m = mockAnthropic((s) => message((s.body as { max_tokens: number }).max_tokens === CORRECTION_MAX_TOKENS ? 'null' : '要大杯還是中杯？'));
    const t = talkSetup({ over: { own: (k) => anthropicDirect(k, m.fetch) } });
    const res = await t.run();
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text).reply).toBe('要大杯還是中杯？');
    expect(text).not.toContain(ANT_KEY);
    expect(m.seen).toHaveLength(2);
    neverLogged(ANT_KEY);
  });

  it('overloaded (529) → retried once, then 502 `upstream`', async () => {
    const m = mockAnthropic(() => apiError(529, 'overloaded_error', 'Overloaded'));
    const t = talkSetup({ over: { own: (k) => anthropicDirect(k, m.fetch) } });
    const res = await t.run();
    expect(res.status).toBe(502);
    expect(m.seen).toHaveLength(4); // reply ×2, correction ×2
  });
});

/* ───────────── Speaking ───────────── */

const wav = (seconds: number) => encodeWavBytes(new Float32Array(Math.round(seconds * 16000)).fill(0.1), 16000);
const AZURE_SCORE = {
  RecognitionStatus: 'Success',
  DisplayText: '你好。',
  NBest: [{ Confidence: 0.9, Display: '你好。', AccuracyScore: 88, FluencyScore: 90, CompletenessScore: 100, PronScore: 89, Words: [{ Word: '你', AccuracyScore: 95, ErrorType: 'None' }] }],
};
const ownSpeech = { [OWN_KEY_HEADERS.speechKey]: SPEECH_KEY, [OWN_KEY_HEADERS.speechRegion]: REGION };

async function speechSetup(opts: { status?: 'active' | 'pending'; answer?: (url: string) => Response; over?: Partial<SpeechDeps> } = {}) {
  const store = new SpyStore(() => NOW);
  const user = await makeUser(store, { ai: false, status: opts.status ?? 'active', now: NOW });
  const calls: { url: string; headers: Headers }[] = [];
  const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init);
    calls.push({ url: r.url, headers: r.headers });
    return opts.answer ? opts.answer(r.url) : Response.json(AZURE_SCORE);
  });
  // The app's own speech key is not set: own keys must still work.
  const deps: SpeechDeps = { store, config: null, fetch: f as unknown as typeof fetch, now: NOW, ...opts.over };
  const run = (path: string, headers: Record<string, string> = ownSpeech, body: BodyInit | undefined = wav(1.2)) =>
    handleSpeech(req(path, { body, token: user.token, headers, method: 'POST' }), deps).catch((e: { toResponse(): Response }) => e.toResponse());
  return { store, user, calls, run };
}
const scorePath = `/api/speech?mode=score&ref=${encodeURIComponent('你好')}`;

describe('Speaking with an own Azure key', () => {
  it('scores with the learner’s key and region (no app key, no `ai` needed)', async () => {
    const t = await speechSetup();
    const res = await t.run(scorePath);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ mode: 'score', pron: 89 });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].url).toMatch(/^https:\/\/japaneast\.stt\.speech\.microsoft\.com\//);
    expect(t.calls[0].headers.get('Ocp-Apim-Subscription-Key')).toBe(SPEECH_KEY);
  });

  it('never touches the app’s call limits or audio minutes; uses per-user limits', async () => {
    const t = await speechSetup();
    expect((await t.run('/api/speech?mode=stt')).status).toBe(200);
    const keys = speechSecondsKeys(NOW);
    const touched = [...t.store.touched];
    expect(touched).not.toContain(keys.day);
    expect(touched).not.toContain(keys.month);
    expect(touched.filter((k) => k.startsWith('rl:speech:'))).toEqual([]);
    expect(touched.every((k) => k.startsWith(`rl:speech-own:u:${t.user.id}:`))).toBe(true);
    expect(await t.store.getNumber(keys.day)).toBe(0);
  });

  it('403 `pending` for an account waiting for approval, without a call', async () => {
    const t = await speechSetup({ status: 'pending' });
    const res = await t.run(scorePath);
    expect(res.status).toBe(403);
    expect(await errorCode(res)).toBe('pending');
    expect(t.calls).toHaveLength(0);
  });

  it.each([
    ['only the key', { [OWN_KEY_HEADERS.speechKey]: SPEECH_KEY }],
    ['only the region', { [OWN_KEY_HEADERS.speechRegion]: REGION }],
    ['a host instead of a region', { [OWN_KEY_HEADERS.speechKey]: SPEECH_KEY, [OWN_KEY_HEADERS.speechRegion]: 'evil.example.com/x' }],
    ['a region with a dot', { [OWN_KEY_HEADERS.speechKey]: SPEECH_KEY, [OWN_KEY_HEADERS.speechRegion]: 'eastus.attacker' }],
    ['a key with symbols', { [OWN_KEY_HEADERS.speechKey]: 'abc$%^&*()abc$%^&*()abc$%^&*()abc', [OWN_KEY_HEADERS.speechRegion]: REGION }],
    ['a short key', { [OWN_KEY_HEADERS.speechKey]: 'abc123', [OWN_KEY_HEADERS.speechRegion]: REGION }],
  ])('400 for %s, without a call', async (_label, headers) => {
    const t = await speechSetup();
    const res = await t.run(scorePath, headers);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain(SPEECH_KEY);
    expect(t.calls).toHaveLength(0);
  });

  it('a rejected key → 400 `key-rejected`; the key is in neither the response nor the logs', async () => {
    const t = await speechSetup({ answer: () => new Response(`Access denied for ${SPEECH_KEY}`, { status: 401 }) });
    const res = await t.run(scorePath);
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain('key-rejected');
    expect(text).toContain('japaneast');
    expect(text).not.toContain(SPEECH_KEY);
    neverLogged(SPEECH_KEY);
  });

  it('20 calls a minute per user, then 429', async () => {
    const t = await speechSetup();
    for (let i = 0; i < OWN_LIMITS.speechPerMinute; i++) expect((await t.run('/api/speech?mode=stt')).status).toBe(200);
    expect((await t.run('/api/speech?mode=stt')).status).toBe(429);
  });

  it('503 when OWN_KEYS_ENABLED=false', async () => {
    const t = await speechSetup({ over: { ownKeys: false } });
    expect((await t.run(scorePath)).status).toBe(503);
    expect((await t.run('/api/speech?mode=test', ownSpeech, undefined)).status).toBe(503);
    expect(t.calls).toHaveLength(0);
  });
});

describe('Speaking key test (?mode=test)', () => {
  it('asks Azure for a free token in the region; the token is not returned', async () => {
    const t = await speechSetup({ answer: () => new Response('eyJ-a-fake-token') });
    const res = await t.run('/api/speech?mode=test', ownSpeech, undefined);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text) as KeyTestResponse).toEqual({ ok: true, service: 'speech', detail: REGION });
    expect(text).not.toContain('eyJ');
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].url).toBe(tokenUrl(REGION));
    expect(t.calls[0].headers.get('Ocp-Apim-Subscription-Key')).toBe(SPEECH_KEY);
  });

  it('a wrong key or region → 400 `key-rejected`, not retried', async () => {
    const t = await speechSetup({ answer: () => new Response('', { status: 401 }) });
    const res = await t.run('/api/speech?mode=test', ownSpeech, undefined);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('key-rejected');
    expect(t.calls).toHaveLength(1);
  });

  it('a region that does not exist (network error) → 502 with a hint about the region', async () => {
    const t = await speechSetup({ answer: () => { throw new TypeError('fetch failed'); } });
    const res = await t.run('/api/speech?mode=test', ownSpeech, undefined);
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/region/);
  });
});

/* ───────────── shapes, masking, scrubbing (shared with the app) ───────────── */

describe('key shapes', () => {
  it('accepts real-looking keys and regions, rejects the rest', () => {
    expect(anthropicKeyProblem(ANT_KEY)).toBeNull();
    expect(anthropicKeyProblem('sk-ant-admin01-xxxxxxxxxxxxxxxxxxxxxxxx')).toMatch(/Admin/);
    expect(anthropicKeyProblem('sk-proj-abc')).not.toBeNull();
    expect(speechKeyProblem('0123456789abcdef0123456789abcdef')).toBeNull(); // 32 hex (older resources)
    expect(speechKeyProblem(SPEECH_KEY)).toBeNull(); // 84 characters (newer)
    expect(speechKeyProblem('short')).not.toBeNull();
    for (const r of ['eastasia', 'westus2', 'germanywestcentral', ' East Asia ']) expect(regionProblem(r)).toBeNull();
    for (const r of ['', 'x', 'east-us', 'evil.com', 'westus22']) expect(regionProblem(r)).not.toBeNull();
  });
  it('masks and scrubs', () => {
    expect(maskKey(ANT_KEY)).toBe('sk-ant-…EFGH');
    expect(maskKey(SPEECH_KEY)).toBe('••••0000');
    expect(scrub(`bad key ${ANT_KEY} here`, [ANT_KEY])).toBe('bad key [key] here');
    expect(scrub(`x ${SPEECH_KEY}`, [])).toBe('x [key]');
  });
});
