// Money math for /api/talk: prices, cost of real usage, worst case of a request, and the
// monthly budget counter. All amounts are stored as integer micro-dollars (1 USD = 1,000,000).
import type { BudgetInfo } from '../src/engine/types.js';
import { utcMonth } from './_guard.js';
import type { Store } from './_store.js';

/**
 * Claude Haiku 5.5 prices in USD per million tokens.
 * Source: https://platform.claude.com/docs/en/about-claude/pricing ("Model pricing", read 2026-12-18).
 * Claude in Microsoft Foundry bills these standard API rates (same page, "Claude in Microsoft
 * Foundry pricing"); a US Data Zone deployment adds 1.1×, which we always apply so the counter
 * can only over-estimate. Prompts over 100,000 tokens use the higher row for the whole request.
 */
export const HAIKU_PRICING = {
  model: 'claude-haiku-5-5',
  longPromptThreshold: 100_000,
  standard: { input: 0.1, output: 0.5, cacheWrite5m: 0.125, cacheRead: 0.01 },
  longPrompt: { input: 0.5, output: 2.5, cacheWrite5m: 0.625, cacheRead: 0.05 },
  multiplier: 1.1,
} as const;

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

/** Cost of one call's real usage, in micro-USD (rounded up). `multiplier` 1 = Anthropic's own API (§14 own keys). */
export function costMicro(u: TokenUsage, multiplier: number = HAIKU_PRICING.multiplier): number {
  const cw = u.cache_creation_input_tokens ?? 0;
  const cr = u.cache_read_input_tokens ?? 0;
  const prompt = u.input_tokens + cw + cr;
  const p = prompt > HAIKU_PRICING.longPromptThreshold ? HAIKU_PRICING.longPrompt : HAIKU_PRICING.standard;
  // price per MTok in USD = price per token in micro-USD
  const micro = u.input_tokens * p.input + cw * p.cacheWrite5m + cr * p.cacheRead + u.output_tokens * p.output;
  // Small epsilon so float noise (44.000000000000004) doesn't round up a whole micro-dollar.
  return Math.max(0, Math.ceil(micro * multiplier - 1e-6));
}

/**
 * Upper bound on input tokens for a prompt. Byte-level BPE tokens cover at least one UTF-8
 * byte each, so tokens ≤ bytes; we add a per-message overhead for role/format tokens.
 * For Chinese (3 bytes/char, ~1–1.5 tokens/char) this over-estimates by ~2×, which is fine.
 */
export function inputTokenBound(texts: string[], messages: number): number {
  const enc = new TextEncoder();
  let bytes = 0;
  for (const t of texts) bytes += enc.encode(t).byteLength;
  return bytes + 16 * messages + 64;
}

/** Worst-case cost of one call (micro-USD): every input token billed, `max_tokens` all used. */
export function worstCaseMicro(inputBound: number, maxTokens: number): number {
  return costMicro({ input_tokens: inputBound, output_tokens: maxTokens });
}

/** Highest monthly AI cap the server accepts, whatever AI_CAP_USD says. */
export const MAX_CAP_USD = 5;

export function capMicroFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AI_CAP_USD;
  const n = raw === undefined || raw.trim() === '' ? 2 : Number(raw);
  // Invalid or negative → fall back to $2 (never "unlimited"). Hard ceiling $5: a typo can't open the wallet.
  const usd = Number.isFinite(n) && n >= 0 ? Math.min(n, MAX_CAP_USD) : 2;
  return Math.round(usd * 1_000_000);
}

export const spentKey = (now: number) => `ai:spent:${utcMonth(now)}`;
/** The monthly key lives a bit longer than a month, then disappears by itself. */
export const SPENT_TTL_SEC = 40 * 86_400;

export function budgetInfo(spentMicro: number, capMicro: number, now: number): BudgetInfo {
  return {
    month: utcMonth(now),
    spentUsd: Math.round(spentMicro) / 1_000_000,
    capUsd: capMicro / 1_000_000,
    warn: spentMicro >= 0.8 * capMicro,
    blocked: spentMicro >= capMicro,
  };
}

export async function readBudget(store: Store, now: number, env: NodeJS.ProcessEnv = process.env): Promise<BudgetInfo> {
  return budgetInfo(await store.getNumber(spentKey(now)), capMicroFromEnv(env), now);
}
