// What the server can do (speech, talk, sync) for the signed-in account (§12: bearer token). Cached for 5 minutes.
// A 401 means the session ended: the token is forgotten here and the sign-in screen opens ("Your session ended").
// The status carries a fresh copy of the account, so an admin's "Allow Talk & Speaking" shows up without a new login.
import { useEffect, useState } from 'react';
import type { Account, ApiResult, Settings, StatusResponse } from '../engine/types';
import { endSession } from './auth';
import { useEngine } from './engine-context';
import { getStatus } from './voice';

const TTL = 5 * 60_000;
const cache = new Map<string, { at: number; p: Promise<ApiResult<StatusResponse>> }>();

export function fetchStatus(token: string, force = false): Promise<ApiResult<StatusResponse>> {
  const hit = cache.get(token);
  if (!force && hit && Date.now() - hit.at < TTL) return hit.p;
  const p = getStatus(token);
  cache.set(token, { at: Date.now(), p });
  // Don't keep failures (offline) around.
  void p.then((r) => { if (!r.ok && r.status === 0) cache.delete(token); });
  return p;
}

/** Forget cached statuses (e.g. after the admin changed something). */
export function clearStatusCache() { cache.clear(); }

export interface ApiStatus {
  loading: boolean;
  /** null: not signed in to the server (offline mode). */
  result: ApiResult<StatusResponse> | null;
  speech: boolean;
  talk: boolean;
  /** The account may use Talk and Speaking (`account.ai`). False when signed out of the server. */
  ai: boolean;
}

const sameAccount = (a: Account | null, b: Account | null) =>
  !!a && !!b && a.id === b.id && a.username === b.username && a.admin === b.admin && a.ai === b.ai && a.status === b.status;

/** Talk & Speaking switched off for this account (the admin turns them on). */
export const AI_OFF = 'Ask the admin to turn on Talk & Speaking for your account.';

export function useApiStatus(token: string | null): ApiStatus {
  const engine = useEngine();
  const [result, setResult] = useState<ApiResult<StatusResponse> | null>(null);
  const [loading, setLoading] = useState(!!token);
  useEffect(() => {
    if (!token) { setResult(null); setLoading(false); return; }
    let live = true;
    setLoading(true);
    fetchStatus(token).then((r) => {
      if (!live) return;
      setResult(r); setLoading(false);
      const s = engine.settings();
      if (s.token !== token) return;
      if (!r.ok && r.status === 401) { cache.delete(token); void endSession(engine); return; }
      const fresh = r.ok ? r.data.account : null;
      if (fresh && !sameAccount(fresh, s.account)) void engine.setSettings({ account: fresh });
    });
    return () => { live = false; };
  }, [token, engine]);
  const data = result?.ok ? result.data : null;
  const s = engine.settings();
  const ai = !!token && !!(data?.account ?? s.account)?.ai;
  return { loading, result, speech: !!data?.configured.speech, talk: !!data?.configured.talk, ai };
}

/** The account (fresh from the status when known) lacks Talk & Speaking. Only when signed in to the server. */
export function aiOff(s: Settings, api: ApiStatus): boolean {
  if (!s.token) return false;
  const acc = (api.result?.ok ? api.result.data.account : null) ?? s.account;
  return !!acc && !acc.ai;
}
