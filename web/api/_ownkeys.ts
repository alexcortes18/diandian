// Own keys (BYOK, CONTRACTS §14), the server side: reading the key headers, who may use them, the per-user limits,
// and turning upstream failures into messages that never contain the key.
//
// A learner's key arrives in a request header (never the URL, so it stays out of request logs), is used for that one
// request and is then dropped: it is never stored, logged, or sent back. Requests with an own key need a session of an
// ACTIVE account (pending → 403 `pending`), but not `account.ai`, and never touch the app's AI budget or speech
// minutes. They have their own per-user rate limits, which protect the functions.
import { OWN_KEY_HEADERS, normRegion, scrub, ANTHROPIC_KEY_RE, SPEECH_KEY_RE, SPEECH_REGION_RE } from './_keyshape.js';
import { envFlag, HttpError, minuteBucket, utcDay, windowRules, type LimitRule } from './_guard.js';
import type { Store } from './_store.js';
import type { SignedIn } from './_users.js';

export interface OwnSpeechKey {
  key: string;
  region: string;
}

/** Longest header value we look at (an Anthropic key is ~110 characters). */
const MAX_HEADER = 300;

function header(request: Request, name: string): string | null {
  const v = request.headers.get(name);
  if (v === null) return null;
  if (v.length > MAX_HEADER) throw new HttpError('bad-request', `${name} is too long.`);
  return v.trim();
}

/** The own Azure Speech key + region, or null when neither header is sent. Anything odd → 400 (never echoing it). */
export function readOwnSpeechKey(request: Request): OwnSpeechKey | null {
  const key = header(request, OWN_KEY_HEADERS.speechKey);
  const rawRegion = header(request, OWN_KEY_HEADERS.speechRegion);
  if (key === null && rawRegion === null) return null;
  if (key === null || rawRegion === null) {
    throw new HttpError('bad-request', `Send both ${OWN_KEY_HEADERS.speechKey} and ${OWN_KEY_HEADERS.speechRegion}.`);
  }
  if (!SPEECH_KEY_RE.test(key)) throw new HttpError('bad-request', 'That is not an Azure Speech key (32–100 letters and digits).');
  const region = normRegion(rawRegion);
  if (!SPEECH_REGION_RE.test(region)) throw new HttpError('bad-request', 'Unknown Azure region (use an id like eastasia or westus2).');
  return { key, region };
}

/** The own Anthropic API key, or null when the header isn't sent. Anything odd → 400 (never echoing it). */
export function readOwnAnthropicKey(request: Request): string | null {
  const key = header(request, OWN_KEY_HEADERS.anthropicKey);
  if (key === null) return null;
  if (!ANTHROPIC_KEY_RE.test(key)) throw new HttpError('bad-request', 'That is not an Anthropic API key (sk-ant-api…).');
  return key;
}

/** `OWN_KEYS_ENABLED` (unset = on; `false` turns own keys off on this server without touching the app's keys). */
export function ownKeysEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env.OWN_KEYS_ENABLED, true);
}

export const OWN_KEYS_OFF = 'Own keys are turned off on this server.';
export const OWN_KEYS_PENDING = 'Your account is waiting for approval. Your own keys work once the admin approves it.';

/** Own keys need an approved (active) account. `account.ai` is NOT needed: the learner pays. */
export function requireActiveForOwnKey(user: SignedIn): void {
  if (user.status === 'pending') throw new HttpError('pending', OWN_KEYS_PENDING);
}

/* ───────────── per-user limits (the app's global limits and budget are not touched) ───────────── */

export const OWN_LIMITS = {
  talkPerMinute: 10,
  talkPerDay: 200,
  speechPerMinute: 20,
  speechPerDay: 300,
  /** Key checks (Settings → My keys → Test), both services together. */
  testPerMinute: 5,
  testPerDay: 30,
} as const;

/** Talk with an own key: per user per minute and per day (the per-chat counter is the same as the app's). */
export function ownTalkRules(userId: string, now: number): LimitRule[] {
  return [
    { key: `talk:own:min:${userId}:${minuteBucket(now)}`, limit: OWN_LIMITS.talkPerMinute, ttlSec: 120, message: `At most ${OWN_LIMITS.talkPerMinute} messages per minute.` },
    { key: `talk:own:day:${userId}:${utcDay(now)}`, limit: OWN_LIMITS.talkPerDay, ttlSec: 2 * 86_400, message: `At most ${OWN_LIMITS.talkPerDay} messages per day.` },
  ];
}

/** One Azure call with an own key (a retry counts too). */
export const ownSpeechRules = (userId: string, now: number) =>
  windowRules('speech-own', now, OWN_LIMITS.speechPerMinute, OWN_LIMITS.speechPerDay, `u:${userId}`);

export const keyTestRules = (userId: string, now: number) =>
  windowRules('key-test', now, OWN_LIMITS.testPerMinute, OWN_LIMITS.testPerDay, `u:${userId}`);

/** All rules or none (429 with the first failing rule's message). */
export async function admitOrThrow(store: Store, rules: LimitRule[]): Promise<void> {
  const failed = await store.admit(rules);
  if (failed !== null) throw new HttpError('limit', rules[failed].message);
}

/* ───────────── upstream failures → safe messages ───────────── */

const statusOf = (err: unknown): number | null => {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : null;
};

/** Anthropic's own error message (`{ error: { message } }` in the SDK error), scrubbed and short; '' if none. */
function anthropicMessage(err: unknown, key: string): string {
  const body = (err as { error?: unknown } | null)?.error as { error?: { message?: unknown } } | undefined;
  const m = body?.error?.message;
  return typeof m === 'string' ? scrub(m, [key]).slice(0, 200) : '';
}

/** A failed call with the learner's Anthropic key → an HttpError whose message never contains the key. */
export function anthropicKeyError(err: unknown, key: string): HttpError {
  const status = statusOf(err);
  const said = anthropicMessage(err, key);
  switch (status) {
    case 401: return new HttpError('key-rejected', 'Anthropic didn’t accept this key (wrong, disabled or deleted).');
    case 402: return new HttpError('key-rejected', 'Your Anthropic account needs credit (Claude Console → Billing).');
    case 403: return new HttpError('key-rejected', `This key isn’t allowed to use Claude${said ? `: ${said}` : '.'}`);
    case 404: return new HttpError('key-rejected', 'Claude Haiku 5.5 isn’t available to this key.');
    case 400: return new HttpError('key-rejected', said ? `Anthropic refused it: ${said}` : 'Anthropic refused the request.');
    case 429: return new HttpError('upstream', 'Anthropic is rate-limiting your key. Wait a minute and try again.');
    default: return new HttpError('upstream', 'Claude is busy or unreachable right now. Try again in a moment.');
  }
}

/** A failed call with the learner's Azure key → an HttpError whose message never contains the key. */
export function speechKeyError(err: unknown, own: OwnSpeechKey): HttpError {
  if (err instanceof HttpError) return err; // our own limits refused the retry
  const status = statusOf(err);
  if (status === 401 || status === 403) {
    return new HttpError('key-rejected', `Azure didn’t accept this key for the region “${own.region}”. Check the key and its region.`);
  }
  if (status === 429) return new HttpError('upstream', 'Azure says this key is over its limit (the free tier allows 20 requests a minute).');
  if (status !== null) return new HttpError('upstream', `Azure Speech failed (HTTP ${status}). Try again.`);
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return new HttpError('upstream', 'Azure Speech took too long. Try again.');
  }
  return new HttpError('upstream', `Couldn’t reach Azure Speech in “${own.region}”. Check the region.`);
}
