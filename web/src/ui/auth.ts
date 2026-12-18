// Sign-in state (CONTRACTS §7). Signed in = onboarded and either an access code is saved, or the learner chose
// "Continue offline" on this device (a device-local flag, so the gate survives reloads without a code).
import type { Engine, Settings } from '../engine/types';
import { getStatus } from './voice';

const OFFLINE_KEY = 'diandian.offline';

export function isOfflineMode(): boolean {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(OFFLINE_KEY) === '1'; } catch { return false; }
}
export function setOfflineMode(on: boolean) {
  try { if (on) localStorage.setItem(OFFLINE_KEY, '1'); else localStorage.removeItem(OFFLINE_KEY); } catch { /* private mode */ }
}

export function isSignedIn(s: Settings): boolean {
  return s.onboarded && (!!s.accessCode || isOfflineMode());
}

/** ok: code accepted · bad: 401 · unreachable: offline, timeout, or no /api here (local preview → 404). */
export type CheckResult = 'ok' | 'bad' | 'unreachable';

export async function checkCode(code: string): Promise<CheckResult> {
  const r = await getStatus(code);
  if (r.ok) return 'ok';
  return r.status === 401 ? 'bad' : 'unreachable';
}

/** Saves the code, restores history with one sync (never waits more than `maxMs`), then opens the app. */
export async function completeSignIn(engine: Engine, code: string, maxMs = 4000) {
  await engine.setSettings({ accessCode: code });
  await Promise.race([engine.sync().catch(() => undefined), new Promise((r) => setTimeout(r, maxMs))]);
  setOfflineMode(false);
  await engine.setSettings({ onboarded: true });
}

export async function continueOffline(engine: Engine) {
  setOfflineMode(true);
  await engine.setSettings({ accessCode: null, onboarded: true });
}

/** Forgets the code on this device and returns to sign-in. Local answers stay. */
export async function signOut(engine: Engine) {
  setOfflineMode(false);
  await engine.setSettings({ accessCode: null, onboarded: false });
}
