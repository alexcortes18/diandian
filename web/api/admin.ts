// POST /api/admin — the admin's user list and tools (CONTRACTS §12, §13). Body: AdminRequest → AdminResponse.
//   list               all users, newest first, with `events` = their sync log length and `status`
//   approve            a pending account becomes active (its next sync uploads what it practised)
//   delete             everything of that user (never the admin); also "Reject" for a pending account
//   set-ai             allow / stop Talk & Speaking for a user (the admin always has it; not while pending)
//   reset-password     new password for a user; ends that user's sessions
//   set-signup-mode    approval | open | closed
//   push-subscribe     this device gets a push on every sign-up (at most 5 devices; the oldest is dropped)
//   push-unsubscribe   stop pushes to one device (by endpoint)
//   push-test          send a test notification to every device
// Order: session (401) → admin (403) → body ≤ 4 KB (413) → validation (400) → limits (429) → configured (503) → work.
// No new endpoint files: Vercel Hobby limits the number of functions.
import type { AdminRequest, AdminResponse, AdminUser } from '../src/engine/types.js';
import { BODY_LIMITS, HttpError, handle, ok, readJsonLimited, windowRules } from './_guard.js';
import { addSubscription, cleanSubscription, deviceCount, pushConfig, removeSubscriptions, sendToAdmin, TEST_MESSAGE, type PushSend } from './_push.js';
import { getStore, KEYS, type Store } from './_store.js';
import {
  deleteUser,
  endAllSessions,
  hashPassword,
  ID_RE,
  isSignupMode,
  MESSAGES,
  parseRecord,
  passwordOk,
  requireUser,
  toAccount,
  updateUser,
  userLog,
} from './_users.js';

export const ADMIN_PER_MIN = 60;
export const ADMIN_PER_DAY = 2000;

const ACTIONS = new Set<string>(['list', 'approve', 'delete', 'set-ai', 'reset-password', 'set-signup-mode', 'push-subscribe', 'push-unsubscribe', 'push-test']);
/** Actions that name a user. */
const USER_ACTIONS = new Set<string>(['approve', 'delete', 'set-ai', 'reset-password']);

const PUSH_OFF = 'Notifications need the VAPID keys on the server.';

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const noSuchUser = () => new HttpError('bad-request', 'No such user.');

export async function listUsers(store: Store): Promise<AdminUser[]> {
  const names = await store.smembers(KEYS.users);
  const raws = await store.mget(names.map(KEYS.user));
  const records = raws.map(parseRecord).filter((r): r is NonNullable<typeof r> => r !== null);
  const lengths = await store.logLengths(records.map((r) => userLog(r.id)));
  return records
    .map((r, i) => ({ ...toAccount(r), status: r.status, created: r.created, lastSeen: r.lastSeen, events: lengths[i] }))
    .sort((a, b) => b.created - a.created || a.username.localeCompare(b.username));
}

export interface AdminDeps {
  store: Store | null;
  now: number;
  env?: NodeJS.ProcessEnv;
  /** §13 Web push sender (tests pass a fake; default: the web-push package). */
  push?: PushSend;
}

export async function handleAdmin(request: Request, deps: AdminDeps): Promise<Response> {
  const { store, now } = deps;
  const env = deps.env ?? process.env;
  if (!store) throw new HttpError('not-configured', MESSAGES.noStore);
  const me = await requireUser(request, store, now);
  if (!me.admin) throw new HttpError('forbidden', 'Admins only.');
  const body = await readJsonLimited(request, BODY_LIMITS.admin);
  if (!isObj(body) || typeof body.action !== 'string') throw new HttpError('bad-request', 'Body must be an AdminRequest object.');
  const req = body as AdminRequest & Record<string, unknown>;
  if (!ACTIONS.has(req.action)) throw new HttpError('bad-request', 'Unknown action.');
  if (USER_ACTIONS.has(req.action) && (typeof req.userId !== 'string' || !ID_RE.test(req.userId))) throw new HttpError('bad-request', 'Bad userId.');
  const subscription = req.action === 'push-subscribe' ? cleanSubscription(req.subscription) : null;
  if (req.action === 'push-subscribe' && !subscription) throw new HttpError('bad-request', 'Bad push subscription.');
  if (req.action === 'push-unsubscribe' && (typeof req.endpoint !== 'string' || !req.endpoint || req.endpoint.length > 1024)) {
    throw new HttpError('bad-request', 'Bad endpoint.');
  }
  if (req.action === 'set-signup-mode' && !isSignupMode(req.mode)) throw new HttpError('bad-request', 'mode must be approval, open or closed.');

  const rules = windowRules('admin', now, ADMIN_PER_MIN, ADMIN_PER_DAY, `u:${me.id}`);
  const failed = await store.admit(rules);
  if (failed !== null) throw new HttpError('limit', rules[failed].message);

  switch (req.action) {
    case 'list':
      return ok<AdminResponse>({ users: await listUsers(store) });
    case 'approve': {
      const rec = await updateUser(store, req.userId, (r) => ({ ...r, status: 'active' }));
      if (!rec) throw noSuchUser();
      return ok<AdminResponse>({ ok: true });
    }
    case 'delete': {
      if (req.userId === me.id) throw new HttpError('forbidden', "The admin account can't be deleted.");
      const res = await deleteUser(store, req.userId);
      if (res === 'missing') throw noSuchUser();
      if (res === 'admin') throw new HttpError('forbidden', "The admin account can't be deleted.");
      return ok<AdminResponse>({ ok: true });
    }
    case 'set-ai': {
      if (typeof req.ai !== 'boolean') throw new HttpError('bad-request', 'ai must be true or false.');
      if (req.userId === me.id) throw new HttpError('bad-request', 'The admin always has Talk & Speaking.');
      const ai = req.ai;
      const rec = await updateUser(store, req.userId, (r) => (r.status === 'pending' ? r : { ...r, ai }));
      if (!rec) throw noSuchUser();
      if (rec.status === 'pending') throw new HttpError('bad-request', 'Approve the account first.');
      return ok<AdminResponse>({ ok: true });
    }
    case 'reset-password': {
      if (!passwordOk(req.password)) throw new HttpError('bad-request', MESSAGES.password);
      if (req.userId === me.id) throw new HttpError('bad-request', 'Use Change password for your own account.');
      const { salt, hash } = await hashPassword(req.password);
      const rec = await updateUser(store, req.userId, (r) => ({ ...r, salt, hash }));
      if (!rec) throw noSuchUser();
      await endAllSessions(store, req.userId);
      return ok<AdminResponse>({ ok: true });
    }
    case 'set-signup-mode': {
      await store.set(KEYS.signupMode, req.mode);
      return ok<AdminResponse>({ ok: true, signupMode: req.mode });
    }
    case 'push-subscribe': {
      if (!pushConfig(env)) throw new HttpError('not-configured', PUSH_OFF);
      const list = await addSubscription(store, me.id, subscription!, now);
      return ok<AdminResponse>({ ok: true, devices: list.length });
    }
    case 'push-unsubscribe': {
      const list = await removeSubscriptions(store, me.id, [req.endpoint]);
      return ok<AdminResponse>({ ok: true, devices: list.length });
    }
    case 'push-test': {
      if (!pushConfig(env)) throw new HttpError('not-configured', PUSH_OFF);
      if ((await deviceCount(store, me.id)) === 0) return ok<AdminResponse>({ ok: true, sent: 0, devices: 0 });
      const { sent, devices } = await sendToAdmin(store, TEST_MESSAGE, { env, send: deps.push }, me.id);
      return ok<AdminResponse>({ ok: true, sent, devices });
    }
    default:
      throw new HttpError('bad-request', 'Unknown action.');
  }
}

export function POST(request: Request): Promise<Response> {
  return handle(() => handleAdmin(request, { store: getStore(), now: Date.now() }));
}
