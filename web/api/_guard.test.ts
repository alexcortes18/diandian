import { describe, expect, it } from 'vitest';
import { clientIp, envFlag, HttpError, legacyCodeOk, readBodyLimited, windowRules } from './_guard';
import { CODE, req } from './_testutil';

describe('legacy access code (only for the one-time admin claim)', () => {
  const env = { ACCESS_CODE: CODE };
  it('accepts only the exact code', () => {
    expect(legacyCodeOk(CODE, env)).toBe(true);
    expect(legacyCodeOk('test-access-codX', env)).toBe(false);
    expect(legacyCodeOk('x', env)).toBe(false);
    expect(legacyCodeOk('', env)).toBe(false);
    expect(legacyCodeOk(undefined, env)).toBe(false);
    expect(legacyCodeOk(42, env)).toBe(false);
  });
  it('fails closed when ACCESS_CODE is not set', () => {
    expect(legacyCodeOk(CODE, {})).toBe(false);
    expect(legacyCodeOk('', { ACCESS_CODE: '' })).toBe(false);
  });
});

describe('clientIp', () => {
  it('first x-forwarded-for entry, else x-real-ip, else unknown', () => {
    expect(clientIp(req('/x', { headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' } }))).toBe('203.0.113.7');
    expect(clientIp(req('/x', { headers: { 'x-real-ip': '2001:db8::1' } }))).toBe('2001:db8::1');
    expect(clientIp(req('/x'))).toBe('unknown');
    expect(clientIp(req('/x', { headers: { 'x-forwarded-for': 'a b{c}' } }))).toBe('abc');
  });
});

it('windowRules: global, or per user with a scope', () => {
  const now = Date.UTC(2026, 11, 18, 12);
  expect(windowRules('sync', now, 30, 3000).map((r) => r.key)).toEqual([`rl:sync:min:${Math.floor(now / 60_000)}`, 'rl:sync:day:2026-12-18']);
  expect(windowRules('sync', now, 30, 3000, 'u:abc')[1].key).toBe('rl:sync:u:abc:day:2026-12-18');
});

describe('body limit', () => {
  it('413 from Content-Length before reading', async () => {
    const r = req('/x', { body: 'a'.repeat(10), headers: { 'content-length': '999999' } });
    await expect(readBodyLimited(r, 100)).rejects.toMatchObject({ code: 'too-large' });
  });
  it('413 while streaming when there is no Content-Length', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(50));
        c.close();
      },
    });
    const r = new Request('https://x.test/', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    const err = await readBodyLimited(r, 100).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).code).toBe('too-large');
  });
  it('reads a body under the limit', async () => {
    const out = await readBodyLimited(req('/x', { body: 'hello' }), 100);
    expect(new TextDecoder().decode(out)).toBe('hello');
  });
});

it('envFlag', () => {
  expect(envFlag(undefined, true)).toBe(true);
  expect(envFlag('false', true)).toBe(false);
  expect(envFlag('0', true)).toBe(false);
  expect(envFlag('true', false)).toBe(true);
  for (const v of [' TRUE ', '1', 'Yes', 'on']) expect(envFlag(v, false)).toBe(true);
  for (const v of ['disabled', 'n', 'of', 'FALSE.', 'off!', '0.0', 'tru']) expect(envFlag(v, true)).toBe(false);
  expect(envFlag('  ', true)).toBe(true);
});
