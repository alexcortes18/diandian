// Settings → My keys (BYOK, CONTRACTS §14): the learner's own Azure Speech key + region and Anthropic API key.
// Kept ONLY on this device, in their own localStorage entry ('diandian.mykeys'): never in the synced settings, the
// answer log, the engine's database or on our server. They belong to the account that saved them: another account
// signing in on this device never sees or sends them, and signing out removes them (ui/auth.ts).
// Only Talk and Speaking requests send them, as headers (ui/api.ts).
import { useEffect, useState } from 'react';
import {
  ANTHROPIC_KEY_RE, OWN_KEY_HEADERS, SPEECH_KEY_RE, SPEECH_REGION_RE, normRegion,
} from '../../api/_keyshape';

export const MY_KEYS_STORAGE = 'diandian.mykeys';

export interface OwnSpeech { key: string; region: string; saved: number; /** Last successful Test (ms), if any. */ checked?: number }
export interface OwnAnthropic { key: string; saved: number; checked?: number }
export interface MyKeys { speech: OwnSpeech | null; anthropic: OwnAnthropic | null }

interface Stored { owner: string; speech?: OwnSpeech; anthropic?: OwnAnthropic }

const NONE: MyKeys = { speech: null, anthropic: null };
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());

function read(): Stored | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(MY_KEYS_STORAGE);
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<Stored>;
    if (typeof s.owner !== 'string' || !s.owner) return null;
    const speech = s.speech && typeof s.speech.key === 'string' && SPEECH_KEY_RE.test(s.speech.key)
      && typeof s.speech.region === 'string' && SPEECH_REGION_RE.test(s.speech.region) ? s.speech : undefined;
    const anthropic = s.anthropic && typeof s.anthropic.key === 'string' && ANTHROPIC_KEY_RE.test(s.anthropic.key) ? s.anthropic : undefined;
    return { owner: s.owner, speech, anthropic };
  } catch {
    return null;
  }
}

function write(s: Stored | null): void {
  try {
    if (!s || (!s.speech && !s.anthropic)) localStorage.removeItem(MY_KEYS_STORAGE);
    else localStorage.setItem(MY_KEYS_STORAGE, JSON.stringify(s));
  } catch { /* private mode: nothing is kept */ }
  changed();
}

/** This account's keys on this device (none for another account, or when signed out). */
export function myKeys(accountId: string | null | undefined): MyKeys {
  const s = read();
  if (!accountId || !s || s.owner !== accountId) return NONE;
  return { speech: s.speech ?? null, anthropic: s.anthropic ?? null };
}

/** The account the stored keys belong to (null when none are stored). */
export function myKeysOwner(): string | null {
  return read()?.owner ?? null;
}

/** Keys of another account are dropped when this one saves. */
function mine(accountId: string): Stored {
  const s = read();
  return s && s.owner === accountId ? s : { owner: accountId };
}

export function saveSpeechKey(accountId: string, key: string, region: string, now = Date.now()): void {
  write({ ...mine(accountId), speech: { key: key.trim(), region: normRegion(region), saved: now } });
}
export function saveAnthropicKey(accountId: string, key: string, now = Date.now()): void {
  write({ ...mine(accountId), anthropic: { key: key.trim(), saved: now } });
}
export function removeSpeechKey(accountId: string): void {
  const s = mine(accountId);
  delete s.speech;
  write(s);
}
export function removeAnthropicKey(accountId: string): void {
  const s = mine(accountId);
  delete s.anthropic;
  write(s);
}
/** A Test passed: remember when (shown as "Works · checked …"). */
export function markChecked(accountId: string, which: 'speech' | 'anthropic', now = Date.now()): void {
  const s = mine(accountId);
  const k = s[which];
  if (!k) return;
  write({ ...s, [which]: { ...k, checked: now } });
}

/** Removes every own key from this device (sign-out, another account signing in). */
export function clearMyKeys(): void {
  write(null);
}

/** Headers for a Speaking request (scoring, transcribing); none without a key. */
export function speechKeyHeaders(k: Pick<OwnSpeech, 'key' | 'region'> | null | undefined): Record<string, string> {
  return k ? { [OWN_KEY_HEADERS.speechKey]: k.key, [OWN_KEY_HEADERS.speechRegion]: k.region } : {};
}
/** Headers for a Talk request; none without a key. */
export function anthropicKeyHeaders(k: Pick<OwnAnthropic, 'key'> | null | undefined): Record<string, string> {
  return k ? { [OWN_KEY_HEADERS.anthropicKey]: k.key } : {};
}

/** This account's keys, re-rendering when they change (here or in another tab). */
export function useMyKeys(accountId: string | null | undefined): MyKeys {
  const [keys, setKeys] = useState(() => myKeys(accountId));
  useEffect(() => {
    const update = () => setKeys(myKeys(accountId));
    update();
    const onStorage = (e: StorageEvent) => { if (e.key === null || e.key === MY_KEYS_STORAGE) update(); };
    listeners.add(update);
    window.addEventListener('storage', onStorage);
    return () => { listeners.delete(update); window.removeEventListener('storage', onStorage); };
  }, [accountId]);
  return keys;
}
