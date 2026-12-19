import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StatusResponse } from '../src/engine/types';
import { GET } from './status';
import { MemoryStore, setStoreForTests } from './_store';
import { spentKey } from './_budget';
import { errorCode, makeUser, req } from './_testutil';

afterEach(() => {
  vi.unstubAllEnvs();
  setStoreForTests(undefined);
});

async function signedIn(opts: { ai?: boolean; admin?: boolean } = {}) {
  const store = new MemoryStore();
  setStoreForTests(store);
  const user = await makeUser(store, opts);
  return { store, user };
}

describe('session', () => {
  it('401 without a token, with a malformed one, or with an unknown one', async () => {
    await signedIn();
    for (const token of [null, 'abc', 'A'.repeat(43)]) {
      const res = await GET(req('/api/status', { token }));
      expect(res.status).toBe(401);
      expect(await errorCode(res)).toBe('unauthorized');
    }
    const res = await GET(req('/api/status', { headers: { authorization: 'Basic xyz' } }));
    expect(res.status).toBe(401);
  });
  it('the old X-Access-Code header no longer works', async () => {
    vi.stubEnv('ACCESS_CODE', 'code');
    await signedIn();
    expect((await GET(req('/api/status', { headers: { 'x-access-code': 'code' } }))).status).toBe(401);
  });
  it('503 when no store is configured (accounts live there)', async () => {
    setStoreForTests(null);
    const res = await GET(req('/api/status', { token: 'A'.repeat(43) }));
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe('not-configured');
  });
});

it('returns the fresh account', async () => {
  const { user } = await signedIn();
  const body = (await (await GET(req('/api/status', { token: user.token }))).json()) as StatusResponse;
  expect(body.account).toEqual({ id: user.id, username: user.username, admin: false, ai: false });
  const admin = await signedIn({ admin: true });
  const a = (await (await GET(req('/api/status', { token: admin.user.token }))).json()) as StatusResponse;
  expect(a.account).toMatchObject({ admin: true, ai: true });
});

it('reports only sync configured without keys', async () => {
  const { user } = await signedIn();
  vi.stubEnv('AZURE_SPEECH_KEY', '');
  vi.stubEnv('AZURE_FOUNDRY_RESOURCE', '');
  const body = (await (await GET(req('/api/status', { token: user.token }))).json()) as StatusResponse;
  expect(body.ok).toBe(true);
  expect(body.configured).toEqual({ sync: true, speech: false, talk: false });
  expect(body.budget).toBeNull();
});

it('reports configured features and the budget', async () => {
  const { store, user } = await signedIn();
  vi.stubEnv('AZURE_SPEECH_KEY', 'k');
  vi.stubEnv('AZURE_SPEECH_REGION', 'eastasia');
  vi.stubEnv('AZURE_FOUNDRY_RESOURCE', 'my-res');
  vi.stubEnv('AZURE_FOUNDRY_API_KEY', 'k');
  vi.stubEnv('AZURE_FOUNDRY_MODEL', 'claude-haiku-5-5');
  vi.stubEnv('AI_CAP_USD', '2');
  await store.add(spentKey(Date.now()), 1_700_000, 3600);
  const body = (await (await GET(req('/api/status', { token: user.token }))).json()) as StatusResponse;
  expect(body.configured).toEqual({ sync: true, speech: true, talk: true });
  expect(body.budget).toMatchObject({ spentUsd: 1.7, capUsd: 2, warn: true, blocked: false });
});

it('talk is not configured when AI_ENABLED=false, but the budget still shows', async () => {
  const { user } = await signedIn();
  vi.stubEnv('AZURE_FOUNDRY_RESOURCE', 'my-res');
  vi.stubEnv('AZURE_FOUNDRY_API_KEY', 'k');
  vi.stubEnv('AZURE_FOUNDRY_MODEL', 'm');
  vi.stubEnv('AI_ENABLED', 'false');
  const body = (await (await GET(req('/api/status', { token: user.token }))).json()) as StatusResponse;
  expect(body.configured.talk).toBe(false);
  expect(body.budget).not.toBeNull();
});
