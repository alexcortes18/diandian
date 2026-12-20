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
  expect(body.account).toEqual({ id: user.id, username: user.username, admin: false, ai: false, status: 'active' });
  expect(body.admin).toBeUndefined(); // §13 only for the admin
  const admin = await signedIn({ admin: true });
  const a = (await (await GET(req('/api/status', { token: admin.user.token }))).json()) as StatusResponse;
  expect(a.account).toMatchObject({ admin: true, ai: true });
});

it('§13 a pending account: status pending and no Talk & Speaking, even with ai set; the admin gets its own block', async () => {
  const { store } = await signedIn({ admin: true });
  const pat = await makeUser(store, { status: 'pending', ai: true });
  const body = (await (await GET(req('/api/status', { token: pat.token }))).json()) as StatusResponse;
  expect(body.account).toEqual({ id: pat.id, username: pat.username, admin: false, ai: false, status: 'pending' });
  expect(body.admin).toBeUndefined();
});

it('§13 the admin block survives a failing store read (left out, status still answers)', async () => {
  const { store, user } = await signedIn({ admin: true });
  const good = (await (await GET(req('/api/status', { token: user.token }))).json()) as StatusResponse;
  expect(good.admin).toEqual({ pendingCount: 0, signupMode: 'approval', push: { publicKey: null, devices: 0 } });
  vi.spyOn(store, 'smembers').mockRejectedValue(new Error('redis down'));
  const res = await GET(req('/api/status', { token: user.token }));
  expect(res.status).toBe(200);
  expect(((await res.json()) as StatusResponse).admin).toBeUndefined();
});

it('reports only sync configured without keys', async () => {
  const { user } = await signedIn();
  vi.stubEnv('AZURE_SPEECH_KEY', '');
  vi.stubEnv('AZURE_FOUNDRY_RESOURCE', '');
  const body = (await (await GET(req('/api/status', { token: user.token }))).json()) as StatusResponse;
  expect(body.ok).toBe(true);
  expect(body.configured).toEqual({ sync: true, speech: false, talk: false, ownKeys: true });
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
  expect(body.configured).toEqual({ sync: true, speech: true, talk: true, ownKeys: true });
  expect(body.budget).toMatchObject({ spentUsd: 1.7, capUsd: 2, warn: true, blocked: false });
});

it('§14 own keys are accepted without any app key, and OWN_KEYS_ENABLED=false turns them off', async () => {
  const { user } = await signedIn();
  vi.stubEnv('AZURE_SPEECH_KEY', '');
  vi.stubEnv('AZURE_FOUNDRY_RESOURCE', '');
  vi.stubEnv('AI_ENABLED', 'false');
  const on = (await (await GET(req('/api/status', { token: user.token }))).json()) as StatusResponse;
  expect(on.configured).toMatchObject({ speech: false, talk: false, ownKeys: true });
  vi.stubEnv('OWN_KEYS_ENABLED', 'false');
  const off = (await (await GET(req('/api/status', { token: user.token }))).json()) as StatusResponse;
  expect(off.configured.ownKeys).toBe(false);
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
