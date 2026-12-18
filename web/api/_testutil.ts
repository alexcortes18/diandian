// Test helpers (underscore: not a Vercel function).
export const CODE = 'test-access-code';

export function req(
  path: string,
  opts: { method?: string; code?: string | null; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {},
): Request {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.code !== null) headers['x-access-code'] = opts.code ?? CODE;
  let body = opts.body;
  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json);
    headers['content-type'] = 'application/json';
  }
  return new Request(`https://diandian.test${path}`, { method: opts.method ?? (body ? 'POST' : 'GET'), headers, body });
}

export async function errorCode(res: Response): Promise<string> {
  const j = (await res.json()) as { error?: { code?: string } };
  return j.error?.code ?? '';
}
