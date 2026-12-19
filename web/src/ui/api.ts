// Client for /api/* with the account's session token (CONTRACTS §12): `Authorization: Bearer <token>`.
// Never throws: every call returns ApiResult<T>. Offline, timeout or network failure → status 0.
// (The old access-code client src/voice/api.ts is gone; screens use these, through ui/voice.ts.)
import type {
  ApiError, ApiResult, SpeechScore, SpeechText, StatusResponse, TalkRequest, TalkResponse,
} from '../engine/types';

const CODES: Record<number, ApiError['error']['code']> = {
  400: 'bad-request', 401: 'unauthorized', 402: 'budget-reached', 403: 'forbidden', 409: 'conflict',
  413: 'too-large', 429: 'limit', 502: 'upstream', 503: 'not-configured',
};

function failure<T>(status: number, code: ApiError['error']['code'], message: string): ApiResult<T> {
  return { ok: false, status, error: { code, message } };
}

/** One request. `token` null/undefined → no Authorization header (sign-up and log-in). */
export async function apiCall<T>(path: string, token: string | null | undefined, init: RequestInit, timeoutMs: number): Promise<ApiResult<T>> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return failure(0, 'upstream', 'You are offline.');
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers,
      signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(timeoutMs) : undefined,
      cache: 'no-store',
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return failure(0, 'upstream', timedOut ? 'The server took too long.' : 'Network error.');
  }
  let body: unknown = null;
  try { body = await res.json(); } catch { body = null; }
  if (res.ok && body !== null) return { ok: true, data: body as T };
  const e = (body as Partial<ApiError> | null)?.error;
  if (e && typeof e.code === 'string' && typeof e.message === 'string') return { ok: false, status: res.status, error: { code: e.code, message: e.message } };
  return failure(res.status, CODES[res.status] ?? 'upstream', `Server answered HTTP ${res.status}.`);
}

export function postJson<T>(path: string, body: unknown, token: string | null | undefined, timeoutMs = 15_000): Promise<ApiResult<T>> {
  return apiCall<T>(path, token, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }, timeoutMs);
}

export function getStatus(token: string): Promise<ApiResult<StatusResponse>> {
  return apiCall<StatusResponse>('/api/status', token, { method: 'GET' }, 8_000);
}

export function scoreSpeech(wav: Blob, ref: string, token: string): Promise<ApiResult<SpeechScore>> {
  const q = new URLSearchParams({ mode: 'score', ref });
  return apiCall<SpeechScore>(`/api/speech?${q}`, token, { method: 'POST', body: wav, headers: { 'Content-Type': 'audio/wav' } }, 25_000);
}

export function transcribe(wav: Blob, token: string): Promise<ApiResult<SpeechText>> {
  return apiCall<SpeechText>('/api/speech?mode=stt', token, { method: 'POST', body: wav, headers: { 'Content-Type': 'audio/wav' } }, 25_000);
}

export function talk(req: TalkRequest, token: string): Promise<ApiResult<TalkResponse>> {
  return postJson<TalkResponse>('/api/talk', req, token, 30_000);
}
