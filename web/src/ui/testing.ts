// Test helper (imported by tests only): a fake `fetch` for /api/* that records every call.
import { vi } from 'vitest';
import type { Account, ApiResult, StatusResponse } from '../engine/types';

export interface ApiCall { path: string; body: any; auth: string | null; /** Full URL path + query. */ url: string; headers: Headers } // eslint-disable-line @typescript-eslint/no-explicit-any
export type ApiReply = [status: number, body: unknown] | 'down';

/** Replaces global fetch. `handler` answers each call with [status, json] or 'down' (network error). */
export function stubApi(handler: (c: ApiCall) => ApiReply | Promise<ApiReply>) {
  const calls: ApiCall[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(url, 'http://localhost');
    const path = u.pathname;
    const headers = new Headers(init?.headers);
    let body: unknown = null;
    try { body = typeof init?.body === 'string' ? JSON.parse(init.body) : null; } catch { body = null; }
    const c: ApiCall = { path, body, auth: headers.get('Authorization'), url: u.pathname + u.search, headers };
    calls.push(c);
    const r = await handler(c);
    if (r === 'down') throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(r[1]), { status: r[0], headers: { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fn);
  return { calls, fn, of: (path: string) => calls.filter((c) => c.path === path) };
}

export const ALEX: Account = { id: 'u1', username: 'alex', admin: true, ai: true };
export const MEI: Account = { id: 'u2', username: 'mei', admin: false, ai: false };

/** A /api/status answer for `account`. */
export function okStatus(account: Account, configured = { sync: true, speech: true, talk: true }): ApiResult<StatusResponse> {
  return { ok: true, data: { ok: true, version: 'abc1234', configured, budget: null, account } };
}
