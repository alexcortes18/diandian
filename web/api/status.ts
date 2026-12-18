// GET /api/status → checks the access code and reports what's configured (StatusResponse).
import type { BudgetInfo, StatusResponse } from '../src/engine/types.js';
import { aiEnabled, speechConfig, talkKeys, version } from './_config.js';
import { readBudget } from './_budget.js';
import { handle, ok, requireAccess } from './_guard.js';
import { getStore } from './_store.js';

export function GET(request: Request): Promise<Response> {
  return handle(async () => {
    requireAccess(request);
    const store = getStore();
    const keys = talkKeys();
    let budget: BudgetInfo | null = null;
    if (store && keys) {
      // One read. If the store is down, report no budget rather than failing the status call.
      budget = await readBudget(store, Date.now()).catch(() => null);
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
    };
    return ok(body);
  });
}
