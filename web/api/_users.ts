// Accounts (CONTRACTS §12, §13): usernames, passwords, sessions, the signed-in user, deleting users, the sign-up mode.
//
// Passwords: scrypt (N 16384, r 8, p 1, 32 bytes) with a 16-byte random salt, compared in constant
// time. A login for an unknown username still runs scrypt against a dummy salt/hash, so timing
// says nothing about which usernames exist.
// Sessions: the token (32 random bytes, base64url) is given to the client once and stored only as
// its SHA-256 (`sess:<hash>`, TTL 180 days, renewed on every use).
// Never log or return salts, hashes or tokens (except the new token in signup/login).
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { Account, AccountStatus, SignupMode } from '../src/engine/types.js';
import { HttpError } from './_guard.js';
import { KEYS, type Store } from './_store.js';

export const USERNAME_RE = /^[a-z0-9_.-]{3,24}$/;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;
/** Sign-up stops at this many accounts, pending ones included (a successful legacy admin claim is exempt). */
export const MAX_ACCOUNTS = 25;
export const SESSION_TTL_SEC = 180 * 86_400;
/** `lastSeen` is written at most this often per user. */
export const LAST_SEEN_EVERY_MS = 3_600_000;
/** Above this many entries in a user's session set, expired ones are pruned on the next login. */
const PRUNE_SESSIONS_ABOVE = 20;
/** The old shared sync log (before accounts). */
export const LEGACY_LOG = 'events';
/** A user's sync log name (`log:u:<id>`, `ids:u:<id>`, `epoch:u:<id>`). */
export const userLog = (id: string) => `u:${id}`;

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const HASH_BYTES = 32;
const SALT_BYTES = 16;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const ID_RE = /^[A-Za-z0-9_-]{16}$/;

/** 403 from /api/speech and /api/talk for an account without `ai`. */
export const AI_OFF_MESSAGE = 'Talk and Speaking are off for this account';

export const MESSAGES = {
  username: 'Username: 3–24 characters, using a–z, 0–9, _ . -',
  password: `Password: ${PASSWORD_MIN}–${PASSWORD_MAX} characters.`,
  loginFirst: 'Log in first.',
  ended: 'Your session ended, log in again.',
  noStore: 'Accounts need the database, which is not set up yet.',
  /** §13 sync for an account that waits for approval (403 `pending`). */
  pending: 'Your account is waiting for approval. Your practice stays on this device until then.',
  /** §13 sign-up mode `closed` (403). */
  signupsClosed: 'Sign-ups are closed right now',
} as const;

/** What the server stores per user (`user:<username>`). */
export interface UserRecord {
  id: string;
  username: string;
  salt: string;
  hash: string;
  created: number;
  admin: boolean;
  ai: boolean;
  lastSeen: number | null;
  /** §13 Missing in records made before §13 → 'active'. */
  status: AccountStatus;
}

/** The signed-in user of a request. */
export interface SignedIn extends Account {
  /** SHA-256 of this request's token (the session key). */
  sessionHash: string;
  record: UserRecord;
}

/* ───────────── usernames and passwords ───────────── */

/** Trimmed, lowercased, and valid → the username; otherwise null. */
export function normalizeUsername(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 100) return null;
  const u = raw.trim().toLowerCase();
  return USERNAME_RE.test(u) ? u : null;
}

/** Length in characters (code points, after NFC). Passwords are never trimmed. */
export function passwordOk(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 4 * PASSWORD_MAX) return false;
  const n = [...raw.normalize('NFC')].length;
  return n >= PASSWORD_MIN && n <= PASSWORD_MAX;
}

function scryptAsync(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password.normalize('NFC'), salt, HASH_BYTES, SCRYPT_PARAMS, (err, key) => (err ? reject(err) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<{ salt: string; hash: string }> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await scryptAsync(password, salt);
  return { salt: salt.toString('base64url'), hash: hash.toString('base64url') };
}

// Unknown usernames are checked against these, so a miss costs the same scrypt as a wrong password.
const DUMMY = { salt: randomBytes(SALT_BYTES), hash: randomBytes(HASH_BYTES) };

/**
 * True only when `rec` exists and `password` matches it. Always runs one scrypt (against a
 * dummy for a missing user or a non-string password) and compares in constant time.
 */
export async function verifyPassword(password: unknown, rec: Pick<UserRecord, 'salt' | 'hash'> | null): Promise<boolean> {
  const pw = typeof password === 'string' && password.length <= 4 * PASSWORD_MAX ? password : '';
  const salt = rec ? Buffer.from(rec.salt, 'base64url') : DUMMY.salt;
  const expected = rec ? Buffer.from(rec.hash, 'base64url') : DUMMY.hash;
  const got = await scryptAsync(pw, salt.length > 0 ? salt : DUMMY.salt);
  const same = expected.length === got.length && timingSafeEqual(expected, got);
  return rec !== null && pw === password && same;
}

/* ───────────── records ───────────── */

export const newId = () => randomBytes(12).toString('base64url');
export const newToken = () => randomBytes(32).toString('base64url');
export const tokenHash = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

export function toAccount(r: UserRecord): Account {
  // The admin always has Talk & Speaking; an account waiting for approval never has it.
  return { id: r.id, username: r.username, admin: r.admin, ai: r.admin || (r.ai && r.status === 'active'), status: r.status };
}

export function parseRecord(raw: string | null): UserRecord | null {
  if (raw === null) return null;
  try {
    const r = JSON.parse(raw) as Partial<UserRecord>;
    if (typeof r.id !== 'string' || typeof r.username !== 'string' || typeof r.salt !== 'string' || typeof r.hash !== 'string') return null;
    return {
      id: r.id,
      username: r.username,
      salt: r.salt,
      hash: r.hash,
      created: typeof r.created === 'number' ? r.created : 0,
      admin: r.admin === true,
      ai: r.ai === true,
      lastSeen: typeof r.lastSeen === 'number' ? r.lastSeen : null,
      status: r.status === 'pending' && r.admin !== true ? 'pending' : 'active',
    };
  } catch {
    return null;
  }
}

export interface Loaded {
  raw: string;
  record: UserRecord;
}

export async function loadUserByName(store: Store, username: string): Promise<Loaded | null> {
  const raw = await store.get(KEYS.user(username));
  const record = parseRecord(raw);
  return raw !== null && record && record.username === username ? { raw, record } : null;
}

export async function loadUserById(store: Store, id: string): Promise<Loaded | null> {
  if (!ID_RE.test(id)) return null;
  const username = await store.get(KEYS.userid(id));
  if (username === null) return null;
  const found = await loadUserByName(store, username);
  return found && found.record.id === id ? found : null;
}

/**
 * Read-modify-write of a user record with compare-and-set, so concurrent changes (an admin
 * switching `ai` while `lastSeen` is written) never overwrite each other. Null when the user is gone.
 */
export async function updateUser(store: Store, id: string, change: (r: UserRecord) => UserRecord): Promise<UserRecord | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const found = await loadUserById(store, id);
    if (!found) return null;
    const next = change(found.record);
    if (await store.cas(KEYS.user(found.record.username), found.raw, JSON.stringify(next))) return next;
  }
  throw new HttpError('upstream', 'The account is busy; please try again.');
}

/** Best effort: writes `lastSeen` when the stored one is over an hour old. Never throws. */
export async function touchLastSeen(store: Store, found: Loaded, now: number): Promise<Loaded> {
  const last = found.record.lastSeen;
  if (last !== null && now - last < LAST_SEEN_EVERY_MS && now >= last) return found;
  const record = { ...found.record, lastSeen: now };
  const raw = JSON.stringify(record);
  const ok = await store.cas(KEYS.user(found.record.username), found.raw, raw).catch(() => false);
  return ok ? { raw, record } : found;
}

/* ───────────── sessions ───────────── */

/** New session for `uid`; returns the token (the only time it exists in clear). */
export async function startSession(store: Store, uid: string, now: number): Promise<string> {
  const token = newToken();
  const size = await store.createSession(uid, tokenHash(token), JSON.stringify({ uid, created: now }), SESSION_TTL_SEC);
  if (size > PRUNE_SESSIONS_ABOVE) await pruneSessions(store, uid).catch(() => undefined);
  return token;
}

/** Drops hashes of sessions that expired from the user's session set. */
async function pruneSessions(store: Store, uid: string): Promise<void> {
  const hashes = await store.smembers(KEYS.usess(uid));
  const values = await store.mget(hashes.map(KEYS.sess));
  await store.endSessions(
    uid,
    hashes.filter((_, i) => values[i] === null),
  );
}

/** Ends every session of the user, except `keep` (a session hash) when given. */
export async function endAllSessions(store: Store, uid: string, keep?: string): Promise<void> {
  const hashes = await store.smembers(KEYS.usess(uid));
  await store.endSessions(
    uid,
    hashes.filter((h) => h !== keep),
  );
}

function parseSession(raw: string | null): { uid: string } | null {
  if (raw === null) return null;
  try {
    const s = JSON.parse(raw) as { uid?: unknown };
    return typeof s.uid === 'string' ? { uid: s.uid } : null;
  } catch {
    return null;
  }
}

/**
 * `Authorization: Bearer <token>` → the signed-in user (fresh from the store), or 401.
 * Renews the session's 180-day TTL and writes `lastSeen` at most once an hour.
 * Without a store nothing can be checked: 503.
 */
export async function requireUser(request: Request, store: Store | null, now: number = Date.now()): Promise<SignedIn> {
  if (!store) throw new HttpError('not-configured', MESSAGES.noStore);
  const m = /^Bearer[ ]+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '');
  if (!m) throw new HttpError('unauthorized', MESSAGES.loginFirst);
  if (!TOKEN_RE.test(m[1])) throw new HttpError('unauthorized', MESSAGES.ended);
  const hash = tokenHash(m[1]);
  const session = parseSession(await store.getex(KEYS.sess(hash), SESSION_TTL_SEC));
  if (!session) throw new HttpError('unauthorized', MESSAGES.ended);
  let found = await loadUserById(store, session.uid);
  if (!found) {
    // The user was deleted: this session is an orphan.
    await store.endSessions(session.uid, [hash]).catch(() => undefined);
    throw new HttpError('unauthorized', MESSAGES.ended);
  }
  found = await touchLastSeen(store, found, now);
  return { ...toAccount(found.record), sessionHash: hash, record: found.record };
}

/* ───────────── sign-up mode (§13) ───────────── */

export const SIGNUP_MODES: readonly SignupMode[] = ['approval', 'open', 'closed'];
export const isSignupMode = (v: unknown): v is SignupMode => typeof v === 'string' && (SIGNUP_MODES as readonly string[]).includes(v);

/** The stored sign-up mode; missing or unknown → 'approval'. */
export async function readSignupMode(store: Store): Promise<SignupMode> {
  const v = await store.get(KEYS.signupMode);
  return isSignupMode(v) ? v : 'approval';
}

/** Accounts waiting for approval (reads every record: fine for ≤ MAX_ACCOUNTS). */
export async function countPending(store: Store): Promise<number> {
  const names = await store.smembers(KEYS.users);
  if (names.length === 0) return 0;
  const raws = await store.mget(names.map(KEYS.user));
  return raws.map(parseRecord).filter((r) => r?.status === 'pending').length;
}

/* ───────────── deleting ───────────── */

/**
 * Deletes everything of a user (§12): record, id map, set member, every session, the session
 * set and the three log keys. Never the admin.
 */
export async function deleteUser(store: Store, id: string): Promise<'ok' | 'missing' | 'admin'> {
  const found = await loadUserById(store, id);
  if (!found) return 'missing';
  if (found.record.admin) return 'admin';
  const sessions = await store.smembers(KEYS.usess(id));
  return store.deleteAccount({ username: found.record.username, id, log: userLog(id), sessions });
}
