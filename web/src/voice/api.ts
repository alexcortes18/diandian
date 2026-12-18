// Client for /api/*. Never throws: every call returns ApiResult<T>.
// Offline or network failure → { ok: false, status: 0, error: { code: 'upstream', … } }.
import type {
  ApiError,
  ApiResult,
  SpeechScore,
  SpeechText,
  StatusResponse,
  SyncRequest,
  SyncResponse,
  TalkRequest,
  TalkResponse,
} from '../engine/types';

const CODES: Record<number, ApiError['error']['code']> = {
  400: 'bad-request',
  401: 'unauthorized',
  402: 'budget-reached',
  413: 'too-large',
  429: 'limit',
  502: 'upstream',
  503: 'not-configured',
};

function failure<T>(status: number, code: ApiError['error']['code'], message: string): ApiResult<T> {
  return { ok: false, status, error: { code, message } };
}

async function call<T>(path: string, code: string, init: RequestInit, timeoutMs: number): Promise<ApiResult<T>> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return failure(0, 'upstream', 'You are offline.');
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), 'X-Access-Code': code },
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return failure(0, 'upstream', timedOut ? 'The server took too long.' : 'Network error.');
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.ok && body !== null) return { ok: true, data: body as T };
  const e = (body as Partial<ApiError> | null)?.error;
  if (e && typeof e.code === 'string' && typeof e.message === 'string') return { ok: false, status: res.status, error: { code: e.code, message: e.message } };
  return failure(res.status, CODES[res.status] ?? 'upstream', `Server answered HTTP ${res.status}.`);
}

export function getStatus(code: string): Promise<ApiResult<StatusResponse>> {
  return call<StatusResponse>('/api/status', code, { method: 'GET' }, 8_000);
}

export function scoreSpeech(wav: Blob, ref: string, code: string): Promise<ApiResult<SpeechScore>> {
  const q = new URLSearchParams({ mode: 'score', ref });
  return call<SpeechScore>(`/api/speech?${q}`, code, { method: 'POST', body: wav, headers: { 'Content-Type': 'audio/wav' } }, 25_000);
}

export function transcribe(wav: Blob, code: string): Promise<ApiResult<SpeechText>> {
  return call<SpeechText>('/api/speech?mode=stt', code, { method: 'POST', body: wav, headers: { 'Content-Type': 'audio/wav' } }, 25_000);
}

export function talk(req: TalkRequest, code: string): Promise<ApiResult<TalkResponse>> {
  return call<TalkResponse>('/api/talk', code, { method: 'POST', body: JSON.stringify(req), headers: { 'Content-Type': 'application/json' } }, 30_000);
}

/** Extra (not in CONTRACTS §5): the engine may use this for /api/sync. */
export function syncEvents(req: SyncRequest, code: string): Promise<ApiResult<SyncResponse>> {
  return call<SyncResponse>('/api/sync', code, { method: 'POST', body: JSON.stringify(req), headers: { 'Content-Type': 'application/json' } }, 20_000);
}
