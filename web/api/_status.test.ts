import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StatusResponse } from '../src/engine/types';
import { GET } from './status';
import { MemoryStore, setStoreForTests } from './_store';
import { spentKey } from './_budget';
import { CODE, req } from './_testutil';

beforeEach(() => vi.stubEnv('ACCESS_CODE', CODE));
afterEach(() => {
  vi.unstubAllEnvs();
  setStoreForTests(undefined);
});

it('reports nothing configured without keys or store', async () => {
  setStoreForTests(null);
  vi.stubEnv('AZURE_SPEECH_KEY', 'k');
  vi.stubEnv('AZURE_SPEECH_REGION', 'eastasia');
  const body = (await (await GET(req('/api/status'))).json()) as StatusResponse;
  expect(body.ok).toBe(true);
  expect(body.configured).toEqual({ sync: false, speech: false, talk: false });
  expect(body.budget).toBeNull();
});

it('reports configured features and the budget', async () => {
  const store = new MemoryStore();
  setStoreForTests(store);
  vi.stubEnv('AZURE_SPEECH_KEY', 'k');
  vi.stubEnv('AZURE_SPEECH_REGION', 'eastasia');
  vi.stubEnv('AZURE_FOUNDRY_RESOURCE', 'my-res');
  vi.stubEnv('AZURE_FOUNDRY_API_KEY', 'k');
  vi.stubEnv('AZURE_FOUNDRY_MODEL', 'claude-haiku-5-5');
  vi.stubEnv('AI_CAP_USD', '2');
  await store.add(spentKey(Date.now()), 1_700_000, 3600);
  const body = (await (await GET(req('/api/status'))).json()) as StatusResponse;
  expect(body.configured).toEqual({ sync: true, speech: true, talk: true });
  expect(body.budget).toMatchObject({ spentUsd: 1.7, capUsd: 2, warn: true, blocked: false });
});

it('talk is not configured when AI_ENABLED=false, but the budget still shows', async () => {
  setStoreForTests(new MemoryStore());
  vi.stubEnv('AZURE_FOUNDRY_RESOURCE', 'my-res');
  vi.stubEnv('AZURE_FOUNDRY_API_KEY', 'k');
  vi.stubEnv('AZURE_FOUNDRY_MODEL', 'm');
  vi.stubEnv('AI_ENABLED', 'false');
  const body = (await (await GET(req('/api/status'))).json()) as StatusResponse;
  expect(body.configured.talk).toBe(false);
  expect(body.budget).not.toBeNull();
});
