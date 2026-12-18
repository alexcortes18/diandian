// Which features are configured, read from env. Missing key → that endpoint answers 503.
import { envFlag } from './_guard.js';

export interface SpeechConfig {
  key: string;
  region: string;
}
export interface TalkConfig {
  resource: string;
  apiKey: string;
  model: string;
}

export function speechConfig(env: NodeJS.ProcessEnv = process.env): SpeechConfig | null {
  const key = env.AZURE_SPEECH_KEY?.trim();
  const region = env.AZURE_SPEECH_REGION?.trim().toLowerCase();
  // Region goes into a host name, so it must be a plain Azure region id.
  if (!key || !region || !/^[a-z0-9]{2,40}$/.test(region)) return null;
  return { key, region };
}

/** Foundry keys present (regardless of AI_ENABLED). */
export function talkKeys(env: NodeJS.ProcessEnv = process.env): TalkConfig | null {
  const resource = env.AZURE_FOUNDRY_RESOURCE?.trim();
  const apiKey = env.AZURE_FOUNDRY_API_KEY?.trim();
  const model = env.AZURE_FOUNDRY_MODEL?.trim();
  if (!resource || !apiKey || !model) return null;
  // A resource name, or a full https base URL ending in /anthropic/.
  if (!/^[a-zA-Z0-9-]{2,64}$/.test(resource) && !/^https:\/\/[^\s]+$/.test(resource)) return null;
  return { resource, apiKey, model };
}

export function aiEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env.AI_ENABLED, true);
}

export function version(env: NodeJS.ProcessEnv = process.env): string {
  return env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) || env.VERCEL_DEPLOYMENT_ID || 'dev';
}
