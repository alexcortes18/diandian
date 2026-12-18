// What the server can do (speech, talk, sync) for the current access code. Cached for 5 minutes.
import { useEffect, useState } from 'react';
import type { ApiResult, StatusResponse } from '../engine/types';
import { getStatus } from './voice';

const TTL = 5 * 60_000;
const cache = new Map<string, { at: number; p: Promise<ApiResult<StatusResponse>> }>();

export function fetchStatus(code: string, force = false): Promise<ApiResult<StatusResponse>> {
  const hit = cache.get(code);
  if (!force && hit && Date.now() - hit.at < TTL) return hit.p;
  const p = getStatus(code);
  cache.set(code, { at: Date.now(), p });
  // Don't keep failures (offline) around.
  void p.then((r) => { if (!r.ok && r.status === 0) cache.delete(code); });
  return p;
}

export interface ApiStatus {
  loading: boolean;
  /** null: no access code yet. */
  result: ApiResult<StatusResponse> | null;
  speech: boolean;
  talk: boolean;
}

export function useApiStatus(code: string | null): ApiStatus {
  const [result, setResult] = useState<ApiResult<StatusResponse> | null>(null);
  const [loading, setLoading] = useState(!!code);
  useEffect(() => {
    if (!code) { setResult(null); setLoading(false); return; }
    let live = true;
    setLoading(true);
    fetchStatus(code).then((r) => { if (live) { setResult(r); setLoading(false); } });
    return () => { live = false; };
  }, [code]);
  const data = result?.ok ? result.data : null;
  return { loading, result, speech: !!data?.configured.speech, talk: !!data?.configured.talk };
}
