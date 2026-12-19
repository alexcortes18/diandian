// POST /api/talk — one learner message → one short reply + one gentle correction.
// Claude Haiku 5.5 on Azure Foundry. Guardrails (CONTRACTS §4, all enforced here on the server):
//   • A session (`Authorization: Bearer`, 401) of an account with `ai` (403, CONTRACTS §12).
//   • AI_ENABLED=false → 503. Missing keys or store → 503 (fail closed).
//   • ≤ 40 learner messages per chat (per user + chatId), ≤ 200 per day and ≤ 10 per minute
//     for all users together (the AI limits stay global, §12) → 429.
//   • Monthly cap AI_CAP_USD (default $2): before any call, the worst case of this message
//     (both calls, both possible attempts, every max_token used) is reserved atomically; if
//     spent + worst case would pass the cap → 402. After the calls, the reservation is
//     replaced by the real cost from `usage`. Parallel requests can therefore never overshoot.
//   • Exactly two calls per message (reply, correction), at most one retry each, only on
//     429/5xx/timeout. No tools, no streaming, no background work.
//   • A request that ends without a reply (402, 502, a crash) gives its message counters back;
//     the $ reservation is always settled (in a `finally`), at the worst case when usage is unknown.
import { AnthropicFoundry } from '@anthropic-ai/foundry-sdk';
import type { LevelIndex, TalkRequest, TalkResponse } from '../src/engine/types.js';
import { budgetInfo, capMicroFromEnv, costMicro, inputTokenBound, SPENT_TTL_SEC, spentKey, worstCaseMicro, type TokenUsage } from './_budget.js';
import { aiEnabled, talkKeys, type TalkConfig } from './_config.js';
import { BODY_LIMITS, HttpError, handle, minuteBucket, ok, readJsonLimited, utcDay } from './_guard.js';
import { correctionSystemPrompt, correctionUserText, parseCorrection, replySystemPrompt } from './_prompts.js';
import { retryOnce } from './_retry.js';
import { findScenario } from './_scenarios.js';
import { getStore, type Store } from './_store.js';
import { AI_OFF_MESSAGE, requireUser } from './_users.js';

export const REPLY_MAX_TOKENS = 300;
export const CORRECTION_MAX_TOKENS = 200;
export const CALL_TIMEOUT_MS = 12_000;

export interface TalkLimits {
  perChat: number;
  perDay: number;
  perMinute: number;
}
export const DEFAULT_LIMITS: TalkLimits = { perChat: 40, perDay: 200, perMinute: 10 };

const MAX_USER_TEXT = 300;
const MAX_ASSISTANT_TEXT = 600;
const MAX_TOTAL_CHARS = 12_000;
const CHAT_RE = /^[A-Za-z0-9_-]{1,64}$/;

/* ───────────── the one place that calls Claude ───────────── */

export interface ClaudeCall {
  system: string;
  messages: { role: 'user' | 'assistant'; content: string }[];
  max_tokens: number;
}
export interface ClaudeResult {
  text: string;
  usage: TokenUsage;
  stopReason: string | null;
}
export type Claude = (call: ClaudeCall) => Promise<ClaudeResult>;

/** Real client: Foundry SDK, SDK retries off (we retry once ourselves), thinking off. */
export function foundryClaude(cfg: TalkConfig): Claude {
  const isUrl = cfg.resource.startsWith('https://');
  const client = new AnthropicFoundry({
    apiKey: cfg.apiKey,
    ...(isUrl ? { baseURL: cfg.resource } : { resource: cfg.resource }),
    maxRetries: 0,
    timeout: CALL_TIMEOUT_MS,
  });
  return async (call) => {
    const msg = await client.messages.create({
      model: cfg.model,
      max_tokens: call.max_tokens,
      system: call.system,
      messages: call.messages,
      thinking: { type: 'disabled' },
    });
    const text = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
    return { text, usage: msg.usage, stopReason: msg.stop_reason };
  };
}

/* ───────────── request validation ───────────── */

interface CleanTalk {
  chatId: string;
  scenario: NonNullable<ReturnType<typeof findScenario>>;
  level: LevelIndex;
  targets: string[];
  messages: { role: 'user' | 'assistant'; text: string }[];
  userCount: number;
}

function validate(body: unknown): CleanTalk {
  const bad = (m: string) => new HttpError('bad-request', m);
  if (typeof body !== 'object' || body === null) throw bad('Body must be a TalkRequest object.');
  const r = body as Partial<TalkRequest>;
  if (typeof r.chatId !== 'string' || !CHAT_RE.test(r.chatId)) throw bad('Bad chatId.');
  const scenario = typeof r.scenario === 'string' ? findScenario(r.scenario) : undefined;
  if (!scenario) throw bad('Unknown scenario.');
  if (typeof r.level !== 'number' || !Number.isInteger(r.level) || r.level < 0 || r.level > 6) throw bad('Bad level.');
  const targets = r.targets ?? [];
  if (!Array.isArray(targets) || targets.length > 10 || targets.some((t) => typeof t !== 'string' || t.length < 1 || t.length > 20)) {
    throw bad('targets: at most 10 words of 1–20 characters.');
  }
  if (!Array.isArray(r.messages) || r.messages.length === 0 || r.messages.length > 100) throw bad('messages: 1–100 items.');
  let total = 0;
  let userCount = 0;
  const messages = r.messages.map((m, i) => {
    if (typeof m !== 'object' || m === null || (m.role !== 'user' && m.role !== 'assistant') || typeof m.text !== 'string') {
      throw bad(`messages[${i}] must be {role, text}.`);
    }
    const text = m.text.trim();
    const max = m.role === 'user' ? MAX_USER_TEXT : MAX_ASSISTANT_TEXT;
    if (!text || text.length > max) throw bad(`messages[${i}]: 1–${max} characters.`);
    total += text.length;
    if (m.role === 'user') userCount++;
    return { role: m.role, text };
  });
  if (total > MAX_TOTAL_CHARS) throw new HttpError('too-large', 'This chat is too long; start a new one.');
  if (messages[messages.length - 1].role !== 'user') throw bad('The last message must be the learner\'s.');
  return { chatId: r.chatId, scenario, level: r.level as LevelIndex, targets: targets.map((t) => t.trim()), messages, userCount };
}

/** Chat → Claude messages: must start with a user turn; same-role neighbours are merged. */
function toClaudeMessages(msgs: CleanTalk['messages']): ClaudeCall['messages'] {
  const out: ClaudeCall['messages'] = [];
  if (msgs[0].role === 'assistant') out.push({ role: 'user', content: '（開始對話）' });
  for (const m of msgs) {
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += '\n' + m.text;
    else out.push({ role: m.role, content: m.text });
  }
  return out;
}

function callBound(call: ClaudeCall): number {
  return inputTokenBound([call.system, ...call.messages.map((m) => m.content)], call.messages.length);
}

/** Both calls of one learner message and their worst-case cost (built before anything is spent). */
function buildCalls(req: CleanTalk) {
  const reply: ClaudeCall = {
    system: replySystemPrompt(req.scenario, req.level, req.targets),
    messages: toClaudeMessages(req.messages),
    max_tokens: REPLY_MAX_TOKENS,
  };
  const learner = req.messages[req.messages.length - 1].text;
  const prevAssistant = [...req.messages].reverse().find((m) => m.role === 'assistant')?.text ?? null;
  const correction: ClaudeCall = {
    system: correctionSystemPrompt(req.level),
    messages: [{ role: 'user', content: correctionUserText(prevAssistant, learner) }],
    max_tokens: CORRECTION_MAX_TOKENS,
  };
  const worstReply = worstCaseMicro(callBound(reply), reply.max_tokens);
  const worstCorrection = worstCaseMicro(callBound(correction), correction.max_tokens);
  // Two attempts per call at most, each billed at its worst.
  const reserved = 2 * (worstReply + worstCorrection);
  return { reply, correction, worstReply, worstCorrection, reserved, learner };
}

/** Micro-USD reserved for this request before calling Claude (exported for tests). */
export function reservationFor(body: TalkRequest): number {
  return buildCalls(validate(body)).reserved;
}

/** Highest input-token count a call could be billed for (exported for tests). */
export { callBound };

/* ───────────── handler ───────────── */

/** Per-chat message counter; chat ids are the client's, so it is per user too. */
export const talkChatKey = (userId: string, chatId: string) => `talk:chat:${userId}:${chatId}`;

export interface TalkDeps {
  store: Store | null;
  keys: TalkConfig | null;
  enabled: boolean;
  capMicro: number;
  /** Builds the Claude caller (injected in tests). */
  claude: (keys: TalkConfig) => Claude;
  now: number;
  limits?: TalkLimits;
}

/** A failed attempt that may still have been billed (timeouts, 5xx) counts at its worst case. */
function failedAttemptCost(err: unknown, worst: number): number {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && status < 500) return 0; // 4xx incl. 429: refused, not billed
  return worst;
}

export async function handleTalk(request: Request, deps: TalkDeps): Promise<Response> {
  const user = await requireUser(request, deps.store, deps.now);
  if (!user.ai) throw new HttpError('forbidden', AI_OFF_MESSAGE);
  const body = await readJsonLimited(request, BODY_LIMITS.talk);
  if (!deps.enabled) throw new HttpError('not-configured', 'Talk is turned off on the server (AI_ENABLED=false).');
  if (!deps.keys || !deps.store) throw new HttpError('not-configured', 'Talk needs the AI key.');
  const store = deps.store;
  const limits = deps.limits ?? DEFAULT_LIMITS;
  const req = validate(body);

  // 429: per chat, per minute, per day. Atomic: either all counters move or none.
  if (req.userCount > limits.perChat) throw new HttpError('limit', `A chat has at most ${limits.perChat} learner messages.`);
  const chatKey = talkChatKey(user.id, req.chatId);
  const rules = [
    { key: chatKey, limit: limits.perChat, ttlSec: 30 * 86_400, message: `A chat has at most ${limits.perChat} learner messages.` },
    { key: `talk:min:${minuteBucket(deps.now)}`, limit: limits.perMinute, ttlSec: 120, message: `At most ${limits.perMinute} messages per minute.` },
    { key: `talk:day:${utcDay(deps.now)}`, limit: limits.perDay, ttlSec: 2 * 86_400, message: `At most ${limits.perDay} messages per day.` },
  ];
  const failed = await store.admit(rules);
  if (failed !== null) throw new HttpError('limit', rules[failed].message);

  // From here on, a request that ends without a reply (402, 502, a crash) gives its message
  // counters back, so refusals never lock a chat or eat the daily allowance. The $ counter is
  // handled separately below and always reflects possible spend.
  let answered = false;
  try {
    const response = await talkWithBudget(req, deps, store, limits, chatKey);
    answered = true;
    return ok(response);
  } finally {
    if (!answered) await refund(store, rules);
  }
}

/** Takes back one admitted message from every counter (best effort: never masks the real error). */
async function refund(store: Store, rules: { key: string; ttlSec: number }[]): Promise<void> {
  for (const r of rules) await store.add(r.key, -1, r.ttlSec).catch(() => undefined);
}

/** Usage counts we can trust: every field present is a finite, non-negative number. */
function usageOk(u: unknown): u is TokenUsage {
  if (typeof u !== 'object' || u === null) return false;
  const x = u as Record<string, unknown>;
  const fin = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const opt = (v: unknown) => v === undefined || v === null || fin(v);
  return fin(x.input_tokens) && fin(x.output_tokens) && opt(x.cache_creation_input_tokens) && opt(x.cache_read_input_tokens);
}

async function talkWithBudget(req: CleanTalk, deps: TalkDeps, store: Store, limits: TalkLimits, chatKey: string): Promise<TalkResponse> {
  const { reply, correction, worstReply, worstCorrection, reserved, learner } = buildCalls(req);

  // 402: reserve the worst case atomically; refuse if it would pass the cap.
  const key = spentKey(deps.now);
  const res = await store.reserve(key, reserved, deps.capMicro, SPENT_TTL_SEC);
  if (!res.ok) {
    throw new HttpError('budget-reached', `Monthly AI budget of $${(deps.capMicro / 1e6).toFixed(2)} reached; Talk is off until next month.`);
  }

  let actual = 0;
  let inTok = 0;
  let outTok = 0;
  /** A call answered without usable usage: its cost is unknown, so the whole reservation stays. */
  let usageUnknown = false;
  let outcome: PromiseSettledResult<ClaudeResult>[] = [];
  let spent: number;
  try {
    const claude = deps.claude(deps.keys!);
    const metered = (call: ClaudeCall, worst: number) =>
      retryOnce(
        async () => {
          const r = await claude(call);
          if (usageOk(r.usage)) {
            actual += costMicro(r.usage);
            inTok += r.usage.input_tokens + (r.usage.cache_creation_input_tokens ?? 0) + (r.usage.cache_read_input_tokens ?? 0);
            outTok += r.usage.output_tokens;
          } else {
            usageUnknown = true;
          }
          return r;
        },
        (err) => {
          actual += failedAttemptCost(err, worst);
        },
      );
    outcome = await Promise.allSettled([metered(reply, worstReply), metered(correction, worstCorrection)]);
  } finally {
    // Always settle: replace the reservation with the real cost (or keep it whole when the cost
    // is unknown). Runs even if building the client throws, so no reservation ever leaks.
    actual = usageUnknown || !Number.isFinite(actual) ? reserved : actual;
    spent = await store.add(key, actual - reserved, SPENT_TTL_SEC);
  }

  const [replyOut, corrOut] = outcome;
  if (replyOut.status === 'rejected') throw new HttpError('upstream', 'The AI service failed; please try again.');
  const r = replyOut.value;
  const replyText =
    r.stopReason === 'refusal' || !r.text ? '不好意思，我們回到練習吧。你剛剛想說什麼？' : r.text.slice(0, 400);
  const corr = corrOut.status === 'fulfilled' ? parseCorrection(corrOut.value.text, learner) : null;

  const used = await store.getNumber(chatKey);
  return {
    reply: replyText,
    correction: corr,
    left: Math.max(0, limits.perChat - used),
    usage: { inputTokens: inTok, outputTokens: outTok, costUsd: actual / 1e6 },
    budget: budgetInfo(Math.max(0, spent), deps.capMicro, deps.now),
  };
}

export function POST(request: Request): Promise<Response> {
  return handle(() =>
    handleTalk(request, {
      store: getStore(),
      keys: talkKeys(),
      enabled: aiEnabled(),
      capMicro: capMicroFromEnv(),
      claude: foundryClaude,
      now: Date.now(),
    }),
  );
}
