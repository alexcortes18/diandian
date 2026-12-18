import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accessCodeOk, envFlag, HttpError, readBodyLimited } from './_guard';
import { GET as status } from './status';
import { setStoreForTests } from './_store';
import { CODE, errorCode, req } from './_testutil';

beforeEach(() => {
  vi.stubEnv('ACCESS_CODE', CODE);
  setStoreForTests(null);
});
afterEach(() => {
  vi.unstubAllEnvs();
  setStoreForTests(undefined);
});

describe('access code', () => {
  it('401 when missing', async () => {
    const res = await status(req('/api/status', { code: null }));
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe('unauthorized');
  });
  it('401 when wrong (same length and different length)', async () => {
    expect((await status(req('/api/status', { code: 'test-access-codX' }))).status).toBe(401);
    expect((await status(req('/api/status', { code: 'x' }))).status).toBe(401);
  });
  it('accepts the right code', async () => {
    expect((await status(req('/api/status'))).status).toBe(200);
  });
  it('fails closed when ACCESS_CODE is not set', () => {
    expect(accessCodeOk(req('/api/status'), {})).toBe(false);
    expect(accessCodeOk(req('/api/status', { code: '' }), { ACCESS_CODE: '' })).toBe(false);
  });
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
