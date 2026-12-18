// Step 0 stub: checks the access code. Agent D replaces this with the full version.
import { timingSafeEqual } from 'node:crypto';

function codeOk(request: Request): boolean {
  const expected = process.env.ACCESS_CODE ?? '';
  const given = request.headers.get('x-access-code') ?? '';
  if (!expected || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export async function GET(request: Request): Promise<Response> {
  if (!codeOk(request)) {
    return Response.json({ error: { code: 'unauthorized', message: 'Missing or wrong access code.' } }, { status: 401 });
  }
  return Response.json({
    ok: true,
    version: process.env.VERCEL_GIT_COMMIT_SHA ?? 'stub',
    configured: { sync: false, speech: false, talk: false },
    budget: null,
  });
}
