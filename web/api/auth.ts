// POST /api/auth — accounts (CONTRACTS §12, §13). Body: AuthRequest → AuthResponse.
//   signup, login            no token; sign-up follows the sign-up mode (approval → the account is 'pending',
//                            open → 'active', closed → 403) with IP/day/count limits, and pushes "new sign-up" to the admin
//   me, logout, password,    `Authorization: Bearer <token>`
//   delete-me
// Order: store (503; accounts live there) → body ≤ 4 KB (413; the action is in the body) →
// session for token actions (401) → validation (400) → limits (429) → work. §13 sign-up: a `closed` mode answers 403
// before validation and the limits (only the legacy admin claim gets through).
// Wrong passwords: login → 401 "Wrong username or password" (same for an unknown username);
// password / delete-me → 403 "Wrong password." (a 401 there would sign the device out).
import type { AuthRequest, AuthResponse } from '../src/engine/types.js';
import { BODY_LIMITS, clientIp, HttpError, handle, legacyCodeOk, ok, readJsonLimited, type LimitRule } from './_guard.js';
import { notifySignup, type PushSend } from './_push.js';
import { getStore, type Store } from './_store.js';
import {
  deleteUser,
  endAllSessions,
  hashPassword,
  LEGACY_LOG,
  loadUserByName,
  MAX_ACCOUNTS,
  MESSAGES,
  newId,
  normalizeUsername,
  passwordOk,
  readSignupMode,
  requireUser,
  startSession,
  toAccount,
  touchLastSeen,
  updateUser,
  userLog,
  verifyPassword,
  type SignedIn,
  type UserRecord,
} from './_users.js';

export const SIGNUP_PER_IP_HOUR = 3;
export const SIGNUP_PER_DAY = 10;
export const LOGIN_PER_IP_15MIN = 20;
export const FAILS_PER_USER_15MIN = 10;

const quarterHour = (now: number) => Math.floor(now / 900_000);
const hour = (now: number) => Math.floor(now / 3_600_000);

export function signupRules(ip: string, now: number): LimitRule[] {
  return [
    { key: `rl:signup:ip:${ip}:h:${hour(now)}`, limit: SIGNUP_PER_IP_HOUR, ttlSec: 2 * 3600, message: 'Too many sign-ups from this network; try again in an hour.' },
    { key: `rl:signup:day:${new Date(now).toISOString().slice(0, 10)}`, limit: SIGNUP_PER_DAY, ttlSec: 2 * 86_400, message: 'Too many sign-ups today; try again tomorrow.' },
  ];
}
export function loginIpRule(ip: string, now: number): LimitRule {
  return { key: `rl:login:ip:${ip}:q:${quarterHour(now)}`, limit: LOGIN_PER_IP_15MIN, ttlSec: 1800, message: 'Too many login attempts; wait 15 minutes.' };
}
/** Wrong passwords per username (login, password change, delete-me). Taken before the check, given back on success. */
export function failRule(username: string, now: number): LimitRule {
  return { key: `rl:fail:${username}:q:${quarterHour(now)}`, limit: FAILS_PER_USER_15MIN, ttlSec: 1800, message: 'Too many wrong passwords; wait 15 minutes.' };
}

async function admitOr429(store: Store, rules: LimitRule[]): Promise<void> {
  const failed = await store.admit(rules);
  if (failed !== null) throw new HttpError('limit', rules[failed].message);
}

/** Checks the current password of a signed-in user, counting failures per username. */
async function checkOwnPassword(store: Store, user: SignedIn, password: unknown, now: number): Promise<void> {
  const rule = failRule(user.username, now);
  await admitOr429(store, [rule]);
  if (!(await verifyPassword(password, user.record))) throw new HttpError('forbidden', 'Wrong password.');
  await store.add(rule.key, -1, rule.ttlSec);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface AuthDeps {
  store: Store | null;
  now: number;
  env?: NodeJS.ProcessEnv;
  /** §13 Web push sender (tests pass a fake; default: the web-push package). */
  push?: PushSend;
}

export async function handleAuth(request: Request, deps: AuthDeps): Promise<Response> {
  const { store, now } = deps;
  if (!store) throw new HttpError('not-configured', MESSAGES.noStore);
  const body = await readJsonLimited(request, BODY_LIMITS.auth);
  if (!isObj(body) || typeof body.action !== 'string') throw new HttpError('bad-request', 'Body must be an AuthRequest object.');
  const req = body as AuthRequest & Record<string, unknown>;

  switch (req.action) {
    case 'signup':
      return ok(await signup(request, store, req, now, deps.env ?? process.env, deps.push));
    case 'login':
      return ok(await login(request, store, req, now));
    case 'me': {
      const user = await requireUser(request, store, now);
      return ok<AuthResponse>({ account: toAccount(user.record) });
    }
    case 'logout': {
      const user = await requireUser(request, store, now);
      await store.endSessions(user.id, [user.sessionHash]);
      return ok<AuthResponse>({ account: null });
    }
    case 'password': {
      const user = await requireUser(request, store, now);
      if (!passwordOk(req.newPassword)) throw new HttpError('bad-request', MESSAGES.password);
      await checkOwnPassword(store, user, req.oldPassword, now);
      const { salt, hash } = await hashPassword(req.newPassword);
      const rec = await updateUser(store, user.id, (r) => ({ ...r, salt, hash }));
      if (!rec) throw new HttpError('unauthorized', MESSAGES.ended);
      await endAllSessions(store, user.id, user.sessionHash);
      return ok<AuthResponse>({ account: toAccount(rec) });
    }
    case 'delete-me': {
      const user = await requireUser(request, store, now);
      if (user.admin) throw new HttpError('forbidden', "The admin account can't be deleted.");
      await checkOwnPassword(store, user, req.password, now);
      const res = await deleteUser(store, user.id);
      if (res === 'admin') throw new HttpError('forbidden', "The admin account can't be deleted.");
      return ok<AuthResponse>({ account: null });
    }
    default:
      throw new HttpError('bad-request', 'Unknown action.');
  }
}

async function signup(
  request: Request,
  store: Store,
  req: Record<string, unknown>,
  now: number,
  env: NodeJS.ProcessEnv,
  push: PushSend | undefined,
): Promise<AuthResponse> {
  // A right legacy code only matters while nobody is admin yet; the store decides that atomically.
  // It is the only way in while sign-ups are closed (§13).
  const claim = legacyCodeOk(req.legacyCode, env);
  const mode = await readSignupMode(store);
  if (mode === 'closed' && !claim) throw new HttpError('forbidden', MESSAGES.signupsClosed);
  const username = normalizeUsername(req.username);
  if (!username) throw new HttpError('bad-request', MESSAGES.username);
  if (!passwordOk(req.password)) throw new HttpError('bad-request', MESSAGES.password);
  await admitOr429(store, signupRules(clientIp(request), now));

  const { salt, hash } = await hashPassword(req.password);
  const id = newId();
  const record: UserRecord = {
    id,
    username,
    salt,
    hash,
    created: now,
    admin: false,
    ai: false,
    lastSeen: now,
    status: mode === 'open' ? 'active' : 'pending',
  };
  const adminRecord: UserRecord = { ...record, admin: true, ai: true, status: 'active' };
  const res = await store.createAccount({
    username,
    id,
    record: JSON.stringify(record),
    adminRecord: JSON.stringify(adminRecord),
    // Closed: only the claim (exempt from the cap) can succeed; a failed claim comes back 'full'.
    maxUsers: mode === 'closed' ? 0 : MAX_ACCOUNTS,
    claim,
    legacyLog: LEGACY_LOG,
    log: userLog(id),
  });
  if (res.status === 'taken') throw new HttpError('conflict', 'That username is taken.');
  if (res.status === 'full') throw mode === 'closed' ? new HttpError('forbidden', MESSAGES.signupsClosed) : new HttpError('limit', 'Sign-ups are closed for now');

  const token = await startSession(store, id, now);
  const out: AuthResponse = { token, account: toAccount(res.admin ? adminRecord : record) };
  if (res.admin) out.migrated = res.migrated;
  // §13 Tell the admin (never slows the sign-up down by more than a moment, never fails it).
  else await notifySignup(store, username, record.status === 'pending', { env, send: push });
  return out;
}

async function login(request: Request, store: Store, req: Record<string, unknown>, now: number): Promise<AuthResponse> {
  if (typeof req.username !== 'string' || typeof req.password !== 'string') throw new HttpError('bad-request', 'username and password are required.');
  const username = normalizeUsername(req.username);
  const fail = username ? failRule(username, now) : null;
  await admitOr429(store, fail ? [loginIpRule(clientIp(request), now), fail] : [loginIpRule(clientIp(request), now)]);

  const found = username ? await loadUserByName(store, username) : null;
  // Runs scrypt even for an unknown or malformed username (dummy hash): no timing hint.
  if (!(await verifyPassword(req.password, found?.record ?? null)) || !found) {
    throw new HttpError('unauthorized', 'Wrong username or password');
  }
  await store.add(fail!.key, -1, fail!.ttlSec);
  const token = await startSession(store, found.record.id, now);
  const fresh = await touchLastSeen(store, found, now);
  return { token, account: toAccount(fresh.record) };
}

export function POST(request: Request): Promise<Response> {
  return handle(() => handleAuth(request, { store: getStore(), now: Date.now() }));
}
