// Shared request guards for every /api handler.
// Check order (CONTRACTS §4, §12): session (401; without a store nothing can be checked → 503 first)
// → account rights (403) → body size (413) → configured (503) → limits (429 / 402) → work
// → upstream retry once (502). The session check itself lives in `_users.ts` (`requireUser`).
import { createHash, timingSafeEqual } from 'node:crypto';
import type { ApiError } from '../src/engine/types.js';

export type ErrorCode = ApiError['error']['code'];

const STATUS: Record<ErrorCode, number> = {
  'bad-request': 400,
  unauthorized: 401,
  'budget-reached': 402,
  forbidden: 403,
  pending: 403,
  conflict: 409,
  // §14 the learner's own key was refused upstream. Not 401: that would end the app session.
  'key-rejected': 400,
  'too-large': 413,
  limit: 429,
  upstream: 502,
  'not-configured': 503,
};

/** JSON error response in the ApiError shape. Never includes secrets. */
export function apiError(code: ErrorCode, message: string, extraHeaders?: Record<string, string>): Response {
  const body: ApiError = { error: { code, message } };
  return Response.json(body, { status: STATUS[code], headers: { 'Cache-Control': 'no-store', ...extraHeaders } });
}

export function ok<T>(data: T): Response {
  return Response.json(data, { headers: { 'Cache-Control': 'no-store' } });
}

/** Thrown inside handlers to short-circuit with an ApiError response. */
export class HttpError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
  }
  toResponse(): Response {
    return apiError(this.code, this.message);
  }
}

function digest(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}

/**
 * Constant-time check of a legacy access code (CONTRACTS §12: only the one-time admin claim
 * still uses it) against env `ACCESS_CODE`. Both sides are hashed first so neither the length nor
 * the content leaks through timing. No ACCESS_CODE set → always false (fail closed).
 */
export function legacyCodeOk(given: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  const expected = env.ACCESS_CODE ?? '';
  if (!expected || typeof given !== 'string' || !given || given.length > 512) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

/**
 * The caller's IP for rate limits: first `x-forwarded-for` entry (Vercel sets it and drops a
 * client-sent one), else `x-real-ip`, else 'unknown'. Trimmed to a safe key fragment.
 */
export function clientIp(request: Request): string {
  const fwd = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const ip = fwd || request.headers.get('x-real-ip')?.trim() || '';
  return ip.replace(/[^0-9A-Za-z:._-]/g, '').slice(0, 64) || 'unknown';
}

/** Body size limits per endpoint, in bytes. */
export const BODY_LIMITS = {
  sync: 3_000_000, // 2000 events × ≤ 1.5 KB (Vercel's own request limit is 4.5 MB)
  speech: 500_000, // 15 s of 16 kHz mono 16-bit PCM = 480,000 bytes + header
  talk: 64_000,
  auth: 4_096,
  admin: 4_096,
} as const;

/**
 * Reads the body as bytes, refusing (413) anything over `max` bytes. Checks Content-Length
 * first, then counts while streaming so a missing/lying header can't get past the limit.
 */
export async function readBodyLimited(request: Request, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(request.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) throw new HttpError('too-large', `Body over ${max} bytes.`);
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError('too-large', `Body over ${max} bytes.`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export async function readJsonLimited(request: Request, max: number): Promise<unknown> {
  const bytes = await readBodyLimited(request, max);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new HttpError('bad-request', 'Body is not valid JSON.');
  }
}

/** Wraps a handler so HttpError becomes its JSON response and anything else a generic 502. */
export function handle(fn: () => Promise<Response>): Promise<Response> {
  return fn().catch((err: unknown) => {
    if (err instanceof HttpError) return err.toResponse();
    // Log the kind of failure only; never request bodies or keys.
    console.error('api: unexpected error', err instanceof Error ? err.name : typeof err);
    return apiError('upstream', 'Something went wrong on the server.');
  });
}

/* ───────────── rate limits ───────────── */

export interface LimitRule {
  /** Store key, already including the window (e.g. "rl:talk:min:29012345"). */
  key: string;
  limit: number;
  ttlSec: number;
  /** Message for the 429. */
  message: string;
}

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}
export function utcMonth(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}
export function minuteBucket(now: number): number {
  return Math.floor(now / 60_000);
}

/**
 * Per-minute + per-day rules for one endpoint. `scope` (e.g. `u:<id>`) makes them per user;
 * without it they are global.
 */
export function windowRules(name: string, now: number, perMin: number, perDay: number, scope?: string): LimitRule[] {
  const base = scope ? `rl:${name}:${scope}` : `rl:${name}`;
  return [
    { key: `${base}:min:${minuteBucket(now)}`, limit: perMin, ttlSec: 120, message: `Too many ${name} requests this minute.` },
    { key: `${base}:day:${utcDay(now)}`, limit: perDay, ttlSec: 2 * 86_400, message: `Daily ${name} limit reached.` },
  ];
}

/**
 * Boolean env flag. Unset (or blank) → `dflt`; only an explicit `true/1/yes/on` (any case,
 * trimmed) is on; anything else, typos included, is OFF, so a kill switch fails closed.
 */
export function envFlag(value: string | undefined, dflt: boolean): boolean {
  if (value === undefined || value.trim() === '') return dflt;
  return /^(true|1|yes|on)$/i.test(value.trim());
}
