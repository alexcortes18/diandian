// Web push to the admin's devices (CONTRACTS §13): "someone signed up" and a test message.
//
// Keys: env VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY (P-256, base64url) and VAPID_SUBJECT (default the app's URL).
// Without valid keys push is simply off: nothing is sent and /api/status reports `publicKey: null`.
// Subscriptions: `push:<adminId>` = JSON list of at most MAX_DEVICES { endpoint, keys, added }, oldest first,
// changed with compare-and-set. A push service that answers 404/410 dropped the subscription: we drop it too.
// Sending never throws (failures count as not sent), and on sign-up it is raced against a short timeout so a slow
// push service never slows the sign-up down.
import { KEYS, type Store } from './_store.js';

export const MAX_DEVICES = 5;
/** How long the push service keeps a message for an offline device. */
export const PUSH_TTL_SEC = 86_400;
/** Sign-up waits at most this long for the push (it keeps going in the background only while the function lives). */
export const SIGNUP_PUSH_WAIT_MS = 2_500;
/** Socket timeout per push request. */
export const PUSH_TIMEOUT_MS = 2_000;
export const DEFAULT_SUBJECT = 'https://diandian-zh.vercel.app';

export interface PushConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

/** A stored subscription. */
export interface StoredSub {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  added: number;
}

/** What the service worker (public/push-sw.js) shows. `url` is an app hash route. */
export interface PushMessage {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

/**
 * Sends one message to one subscription. Resolves with the push service's HTTP status (201 = accepted,
 * 404/410 = subscription gone); rejects on a network error or timeout.
 */
export type PushSend = (sub: Pick<StoredSub, 'endpoint' | 'keys'>, payload: string, opts: { ttl: number; timeoutMs: number; config: PushConfig }) => Promise<number>;

export interface PushDeps {
  env?: NodeJS.ProcessEnv;
  send?: PushSend;
}

const b64urlBytes = (s: string) => Buffer.from(s, 'base64url').length;
const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;

/** The VAPID keys when both are set and well-formed (65-byte public point, 32-byte private key); otherwise null. */
export function pushConfig(env: NodeJS.ProcessEnv = process.env): PushConfig | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  if (!publicKey || !privateKey || !B64URL.test(publicKey) || !B64URL.test(privateKey)) return null;
  if (b64urlBytes(publicKey) !== 65 || b64urlBytes(privateKey) !== 32) return null;
  const subject = env.VAPID_SUBJECT?.trim();
  return { publicKey, privateKey, subject: subject && /^(https:\/\/|mailto:)\S+$/.test(subject) ? subject : DEFAULT_SUBJECT };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * A browser subscription (`PushSubscription.toJSON()`) → endpoint + keys, or null. The endpoint must be an https URL
 * on a named host (no IP literal, no localhost) of at most 1 KB; p256dh a 65-byte P-256 point, auth 16 bytes.
 */
export function cleanSubscription(v: unknown): Pick<StoredSub, 'endpoint' | 'keys'> | null {
  if (!isObj(v) || !isObj(v.keys)) return null;
  const { endpoint } = v;
  const { p256dh, auth } = v.keys;
  if (typeof endpoint !== 'string' || endpoint.length > 1024) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  const host = url.hostname;
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  if (!host.includes('.') || host.startsWith('[') || /^[\d.]+$/.test(host) || host.endsWith('.localhost')) return null;
  if (typeof p256dh !== 'string' || p256dh.length > 100 || !B64URL.test(p256dh)) return null;
  if (typeof auth !== 'string' || auth.length > 32 || !B64URL.test(auth)) return null;
  const point = Buffer.from(p256dh, 'base64url');
  if (point.length !== 65 || point[0] !== 4 || b64urlBytes(auth) !== 16) return null;
  return { endpoint, keys: { p256dh, auth } };
}

export function parseSubs(raw: string | null): StoredSub[] {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw) as unknown;
    if (!Array.isArray(list)) return [];
    return list
      .flatMap((x): StoredSub[] => {
        const c = cleanSubscription(x);
        return c ? [{ ...c, added: isObj(x) && typeof x.added === 'number' ? x.added : 0 }] : [];
      })
      .slice(-MAX_DEVICES);
  } catch {
    return [];
  }
}

/** Read-modify-write of the admin's subscription list with compare-and-set (or set-if-missing). */
async function updateSubs(store: Store, adminId: string, change: (list: StoredSub[]) => StoredSub[]): Promise<StoredSub[]> {
  const key = KEYS.push(adminId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await store.get(key);
    const next = change(parseSubs(raw));
    const json = JSON.stringify(next);
    if (raw === json) return next;
    if (raw === null ? await store.set(key, json, { nx: true }) : await store.cas(key, raw, json)) return next;
  }
  throw new Error('push subscriptions busy');
}

/** Adds (or refreshes) one device; past MAX_DEVICES the oldest is dropped. Returns the list. */
export function addSubscription(store: Store, adminId: string, sub: Pick<StoredSub, 'endpoint' | 'keys'>, now: number): Promise<StoredSub[]> {
  return updateSubs(store, adminId, (list) => [...list.filter((s) => s.endpoint !== sub.endpoint), { ...sub, added: now }].slice(-MAX_DEVICES));
}

export function removeSubscriptions(store: Store, adminId: string, endpoints: string[]): Promise<StoredSub[]> {
  return updateSubs(store, adminId, (list) => list.filter((s) => !endpoints.includes(s.endpoint)));
}

export async function deviceCount(store: Store, adminId: string): Promise<number> {
  return parseSubs(await store.get(KEYS.push(adminId))).length;
}

/** The real sender: the `web-push` package (loaded only when something is sent). */
export const webPushSend: PushSend = async (sub, payload, opts) => {
  const mod = (await import('web-push')) as typeof import('web-push') & { default?: typeof import('web-push') };
  const webpush = mod.default ?? mod;
  try {
    const res = await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, {
      TTL: opts.ttl,
      timeout: opts.timeoutMs,
      urgency: 'normal',
      contentEncoding: 'aes128gcm',
      vapidDetails: { subject: opts.config.subject, publicKey: opts.config.publicKey, privateKey: opts.config.privateKey },
    });
    return res.statusCode;
  } catch (err) {
    // WebPushError: the push service answered with an error status.
    const code = (err as { statusCode?: unknown }).statusCode;
    if (typeof code === 'number') return code;
    throw err;
  }
};

/**
 * Sends `msg` to every device of the admin (`adminId`, default: the stored admin). Never throws for a failed device;
 * drops subscriptions the push service says are gone (404/410). `sent` = devices that accepted it (2xx).
 */
export async function sendToAdmin(store: Store, msg: PushMessage, deps: PushDeps = {}, adminId?: string): Promise<{ sent: number; devices: number }> {
  const config = pushConfig(deps.env ?? process.env);
  if (!config) return { sent: 0, devices: 0 };
  const id = adminId ?? (await store.get(KEYS.admin));
  if (!id) return { sent: 0, devices: 0 };
  const subs = parseSubs(await store.get(KEYS.push(id)));
  if (subs.length === 0) return { sent: 0, devices: 0 };
  const send = deps.send ?? webPushSend;
  const payload = JSON.stringify(msg);
  const codes = await Promise.all(subs.map((s) => send(s, payload, { ttl: PUSH_TTL_SEC, timeoutMs: PUSH_TIMEOUT_MS, config }).catch(() => 0)));
  const gone = subs.filter((_, i) => codes[i] === 404 || codes[i] === 410).map((s) => s.endpoint);
  let devices = subs.length - gone.length;
  if (gone.length) devices = (await removeSubscriptions(store, id, gone).catch(() => subs)).length;
  return { sent: codes.filter((c) => c >= 200 && c < 300).length, devices };
}

export function signupMessage(username: string, pending: boolean): PushMessage {
  return {
    title: '點點 · New sign-up',
    body: pending ? `${username} wants to join. Tap to review.` : `${username} joined. Tap to see.`,
    url: '#/admin',
    tag: `signup-${username}`,
  };
}

export const TEST_MESSAGE: PushMessage = { title: '點點 · Test', body: 'Notifications work on this device.', url: '#/settings', tag: 'test' };

/** Tells the admin about a new sign-up. Waits at most `waitMs`; never throws. */
export async function notifySignup(store: Store, username: string, pending: boolean, deps: PushDeps & { waitMs?: number } = {}): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = sendToAdmin(store, signupMessage(username, pending), deps).then(
    () => undefined,
    () => undefined,
  );
  await Promise.race([work, new Promise<void>((resolve) => (timer = setTimeout(resolve, deps.waitMs ?? SIGNUP_PUSH_WAIT_MS)))]);
  clearTimeout(timer);
}
