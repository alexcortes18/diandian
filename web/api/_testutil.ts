// Test helpers (underscore: not a Vercel function).
import { KEYS, type Store } from './_store.js';
import { hashPassword, LEGACY_LOG, newId, startSession, userLog, type UserRecord } from './_users.js';

/** The legacy access code tests set as env ACCESS_CODE. */
export const CODE = 'test-access-code';

export function req(
  path: string,
  opts: { method?: string; token?: string | null; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {},
): Request {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body = opts.body;
  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    headers['content-type'] = 'application/json';
  }
  return new Request(`https://diandian.test${path}`, { method: opts.method ?? (body ? 'POST' : 'GET'), headers, body });
}

export async function errorCode(res: Response): Promise<string> {
  const j = (await res.json()) as { error?: { code?: string } };
  return j.error?.code ?? '';
}

export interface TestUser {
  id: string;
  username: string;
  token: string;
}

let n = 0;

/**
 * Creates an account straight in the store (no scrypt unless `password` is given) plus a session.
 * `admin: true` claims the admin (and moves a legacy log if there is one).
 */
export async function makeUser(
  store: Store,
  opts: { username?: string; admin?: boolean; ai?: boolean; password?: string; now?: number } = {},
): Promise<TestUser> {
  const now = opts.now ?? Date.now();
  const id = newId();
  const username = opts.username ?? `user${++n}`;
  const { salt, hash } = opts.password ? await hashPassword(opts.password) : { salt: 'c2FsdA', hash: 'aGFzaA' };
  const record: UserRecord = { id, username, salt, hash, created: now, admin: false, ai: opts.ai ?? false, lastSeen: now };
  const res = await store.createAccount({
    username,
    id,
    record: JSON.stringify(record),
    adminRecord: JSON.stringify({ ...record, admin: true, ai: true }),
    maxUsers: 1_000_000,
    claim: opts.admin ?? false,
    legacyLog: LEGACY_LOG,
    log: userLog(id),
  });
  if (res.status !== 'ok' || res.admin !== (opts.admin ?? false)) throw new Error(`makeUser: ${res.status}`);
  return { id, username, token: await startSession(store, id, now) };
}

const defaults = new WeakMap<Store, TestUser>();

/** One user per store (with `ai`), made on first use: for tests that only need "a signed-in user". */
export async function defaultUser(store: Store): Promise<TestUser> {
  let u = defaults.get(store);
  if (!u) defaults.set(store, (u = await makeUser(store, { ai: true })));
  return u;
}

/** Raw user record from the store (tests only). */
export async function recordOf(store: Store, username: string): Promise<UserRecord | null> {
  const raw = await store.get(KEYS.user(username));
  return raw === null ? null : (JSON.parse(raw) as UserRecord);
}
