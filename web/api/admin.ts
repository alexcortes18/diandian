// POST /api/admin — the admin's user list and tools (CONTRACTS §12). Body: AdminRequest → AdminResponse.
//   list             all users, newest first, with `events` = their sync log length
//   delete           everything of that user (never the admin)
//   set-ai           allow / stop Talk & Speaking for a user (the admin always has it)
//   reset-password   new password for a user; ends that user's sessions
// Order: session (401) → admin (403) → body ≤ 4 KB (413) → validation (400) → limits (429) → work.
import type { AdminRequest, AdminResponse, AdminUser } from '../src/engine/types.js';
import { BODY_LIMITS, HttpError, handle, ok, readJsonLimited, windowRules } from './_guard.js';
import { getStore, KEYS, type Store } from './_store.js';
import { deleteUser, endAllSessions, hashPassword, ID_RE, MESSAGES, parseRecord, passwordOk, requireUser, toAccount, updateUser, userLog } from './_users.js';

export const ADMIN_PER_MIN = 60;
export const ADMIN_PER_DAY = 2000;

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
    .map((r, i) => ({ ...toAccount(r), created: r.created, lastSeen: r.lastSeen, events: lengths[i] }))
    .sort((a, b) => b.created - a.created || a.username.localeCompare(b.username));
}

export interface AdminDeps {
  store: Store | null;
  now: number;
}

export async function handleAdmin(request: Request, deps: AdminDeps): Promise<Response> {
  const { store, now } = deps;
  if (!store) throw new HttpError('not-configured', MESSAGES.noStore);
  const me = await requireUser(request, store, now);
  if (!me.admin) throw new HttpError('forbidden', 'Admins only.');
  const body = await readJsonLimited(request, BODY_LIMITS.admin);
  if (!isObj(body) || typeof body.action !== 'string') throw new HttpError('bad-request', 'Body must be an AdminRequest object.');
  const req = body as AdminRequest & Record<string, unknown>;
  if (req.action !== 'list' && (typeof req.userId !== 'string' || !ID_RE.test(req.userId))) throw new HttpError('bad-request', 'Bad userId.');

  const rules = windowRules('admin', now, ADMIN_PER_MIN, ADMIN_PER_DAY, `u:${me.id}`);
  const failed = await store.admit(rules);
  if (failed !== null) throw new HttpError('limit', rules[failed].message);

  switch (req.action) {
    case 'list':
      return ok<AdminResponse>({ users: await listUsers(store) });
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
      const rec = await updateUser(store, req.userId, (r) => ({ ...r, ai }));
      if (!rec) throw noSuchUser();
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
    default:
      throw new HttpError('bad-request', 'Unknown action.');
  }
}

export function POST(request: Request): Promise<Response> {
  return handle(() => handleAdmin(request, { store: getStore(), now: Date.now() }));
}
