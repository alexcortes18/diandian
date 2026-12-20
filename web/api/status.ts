// GET /api/status → checks the session and reports what's configured plus the fresh account (StatusResponse).
// §13 For the admin also: accounts waiting for approval, the sign-up mode and what the app needs for push.
import type { AdminStatus, BudgetInfo, StatusResponse } from '../src/engine/types.js';
import { aiEnabled, speechConfig, talkKeys, version } from './_config.js';
import { readBudget } from './_budget.js';
import { handle, ok } from './_guard.js';
import { ownKeysEnabled } from './_ownkeys.js';
import { deviceCount, pushConfig } from './_push.js';
import { getStore, type Store } from './_store.js';
import { countPending, readSignupMode, requireUser, toAccount } from './_users.js';

/** §13 The admin's part of the status (4 store reads). */
export async function adminStatus(store: Store, adminId: string, env: NodeJS.ProcessEnv = process.env): Promise<AdminStatus> {
  const [pendingCount, signupMode, devices] = await Promise.all([countPending(store), readSignupMode(store), deviceCount(store, adminId)]);
  return { pendingCount, signupMode, push: { publicKey: pushConfig(env)?.publicKey ?? null, devices } };
}

export async function handleStatus(request: Request, store: Store | null, now: number, env: NodeJS.ProcessEnv = process.env): Promise<Response> {
  // Accounts live in the store: without it nothing can be checked (503).
  const user = await requireUser(request, store, now);
  const keys = talkKeys(env);
  let budget: BudgetInfo | null = null;
  if (store && keys) {
    // One read. If the store is down, report no budget rather than failing the status call.
    budget = await readBudget(store, now).catch(() => null);
  }
  const body: StatusResponse = {
    ok: true,
    version: version(env),
    configured: {
      sync: store !== null,
      speech: store !== null && speechConfig(env) !== null,
      talk: store !== null && keys !== null && aiEnabled(env),
      // §14 own keys need only the store (sessions and per-user limits), not the app's keys
      ownKeys: store !== null && ownKeysEnabled(env),
    },
    budget,
    account: toAccount(user.record),
  };
  if (user.admin && store) {
    // Same rule as the budget: a failed read leaves it out instead of failing the status call.
    const admin = await adminStatus(store, user.id, env).catch(() => null);
    if (admin) body.admin = admin;
  }
  return ok(body);
}

export function GET(request: Request): Promise<Response> {
  return handle(() => handleStatus(request, getStore(), Date.now()));
}
