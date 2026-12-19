// GET /api/status → checks the session and reports what's configured plus the fresh account (StatusResponse).
import type { BudgetInfo, StatusResponse } from '../src/engine/types.js';
import { aiEnabled, speechConfig, talkKeys, version } from './_config.js';
import { readBudget } from './_budget.js';
import { handle, ok } from './_guard.js';
import { getStore, type Store } from './_store.js';
import { requireUser } from './_users.js';

export async function handleStatus(request: Request, store: Store | null, now: number): Promise<Response> {
  // Accounts live in the store: without it nothing can be checked (503).
  const user = await requireUser(request, store, now);
  const keys = talkKeys();
  let budget: BudgetInfo | null = null;
  if (store && keys) {
    // One read. If the store is down, report no budget rather than failing the status call.
    budget = await readBudget(store, now).catch(() => null);
  }
  const body: StatusResponse = {
    ok: true,
    version: version(),
    configured: {
      sync: store !== null,
      speech: store !== null && speechConfig() !== null,
      talk: store !== null && keys !== null && aiEnabled(),
    },
    budget,
    account: { id: user.id, username: user.username, admin: user.admin, ai: user.ai },
  };
  return ok(body);
}

export function GET(request: Request): Promise<Response> {
  return handle(() => handleStatus(request, getStore(), Date.now()));
}
