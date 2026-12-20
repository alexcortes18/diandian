// Own keys (BYOK, CONTRACTS §14): the header names and the shapes the server accepts, plus masking and scrubbing.
// Pure (no Node imports): /api/talk and /api/speech check requests with it, and the app (Settings → My keys) checks
// what the learner pastes with the same rules before saving.

/** The request headers that carry a learner's own key. Only Talk / Speaking requests send them, over HTTPS. */
export const OWN_KEY_HEADERS = {
  speechKey: 'X-User-Speech-Key',
  speechRegion: 'X-User-Speech-Region',
  anthropicKey: 'X-User-Anthropic-Key',
} as const;

/** Azure Speech (or Azure AI services) key: 32 hex characters on older resources, 84 letters and digits on newer ones. */
export const SPEECH_KEY_RE = /^[A-Za-z0-9]{32,100}$/;
/**
 * Azure region id, as the portal shows it under Keys and Endpoint → Location/Region: lowercase letters, maybe one
 * digit at the end (eastus, eastus2, westeurope, southeastasia, japaneast…). It becomes part of a host name
 * (`<region>.stt.speech.microsoft.com`), so nothing else is allowed.
 */
export const SPEECH_REGION_RE = /^[a-z]{4,24}[0-9]?$/;
/** Anthropic API key from the Claude Console (Settings → API keys): `sk-ant-api03-…`. Admin keys are refused. */
export const ANTHROPIC_KEY_RE = /^sk-ant-api[0-9]{2}-[A-Za-z0-9_-]{20,250}$/;

/** The model Talk uses with the learner's own Anthropic key (the same one the app's Talk uses on Azure). */
export const OWN_TALK_MODEL = 'claude-haiku-5-5';
export const OWN_TALK_MODEL_NAME = 'Claude Haiku 5.5';

/** Regions offered as suggestions in Settings (any region matching SPEECH_REGION_RE works). */
export const COMMON_REGIONS = [
  'eastasia', 'southeastasia', 'japaneast', 'japanwest', 'koreacentral', 'australiaeast', 'centralindia',
  'eastus', 'eastus2', 'westus', 'westus2', 'westus3', 'centralus', 'southcentralus', 'canadacentral', 'brazilsouth',
  'westeurope', 'northeurope', 'uksouth', 'francecentral', 'germanywestcentral', 'swedencentral', 'switzerlandnorth',
] as const;

export function speechKeyProblem(key: string): string | null {
  const k = key.trim();
  if (!k) return 'Paste your Speech key.';
  return SPEECH_KEY_RE.test(k) ? null : 'That doesn’t look like an Azure Speech key (32 or 84 letters and digits).';
}

export function regionProblem(region: string): string | null {
  const r = normRegion(region);
  if (!r) return 'Enter the region of your Speech resource.';
  return SPEECH_REGION_RE.test(r) ? null : 'Use the region id from the portal, like eastasia or westus2.';
}

export function anthropicKeyProblem(key: string): string | null {
  const k = key.trim();
  if (!k) return 'Paste your Anthropic API key.';
  if (/^sk-ant-admin/.test(k)) return 'That is an Admin key. Create a normal API key instead.';
  return ANTHROPIC_KEY_RE.test(k) ? null : 'That doesn’t look like an Anthropic API key (it starts with sk-ant-api).';
}

/** "East Asia" / " EASTASIA " → "eastasia" (what people often paste from the portal). */
export function normRegion(region: string): string {
  return region.trim().toLowerCase().replace(/\s+/g, '');
}

/** A saved key for display: the first few characters of the prefix, dots, and the last 4 ("sk-ant-…a1b2", "••••3f9a"). */
export function maskKey(key: string): string {
  const k = key.trim();
  const tail = k.slice(-4);
  return k.startsWith('sk-ant-') ? `sk-ant-…${tail}` : `••••${tail}`;
}

/**
 * Removes secrets from a text that may be shown or logged: every given secret (exactly), plus anything shaped like
 * an Anthropic key or a long run of key-like characters next to "key". Used on upstream error messages.
 */
export function scrub(text: string, secrets: (string | null | undefined)[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join('[key]');
  return out.replace(/sk-ant-[A-Za-z0-9_-]{6,}/g, '[key]').replace(/\b[A-Za-z0-9]{32,}\b/g, '[key]');
}
