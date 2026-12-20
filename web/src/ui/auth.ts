// Accounts (CONTRACTS §12): username + password, a session token per device.
// Signed in = onboarded and either a session token is saved, or the learner chose "Continue offline" on this device
// (a device-local flag, so the gate survives reloads without a token).
import type { Account, AdminRequest, AdminResponse, AuthRequest, AuthResponse, Engine, Settings } from '../engine/types';
import { postJson } from './api';
import { clearMyKeys, myKeysOwner } from './my-keys';

const OFFLINE_KEY = 'diandian.offline';

export function isOfflineMode(): boolean {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(OFFLINE_KEY) === '1'; } catch { return false; }
}
export function setOfflineMode(on: boolean) {
  try { if (on) localStorage.setItem(OFFLINE_KEY, '1'); else localStorage.removeItem(OFFLINE_KEY); } catch { /* private mode */ }
}

export function isSignedIn(s: Settings): boolean {
  return s.onboarded && (!!s.token || isOfflineMode());
}

/* ───────────── calls ───────────── */

/** What can go wrong, for the screens. `unreachable` = offline, timeout, no /api here (local preview → 404) or a server error. */
export type AuthErrorCode = 'unauthorized' | 'conflict' | 'limit' | 'forbidden' | 'unreachable' | 'bad-request';
export type AuthResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: AuthErrorCode; status: number; /** The server's message (may be empty). */ message: string };

async function call<T>(path: string, body: unknown, token?: string | null): Promise<AuthResult<T>> {
  const r = await postJson<T>(path, body, token ?? null, 15_000);
  if (r.ok) return r;
  const { status } = r;
  const code = r.error.code;
  const message = status === 0 || status === 404 || status >= 500 ? '' : r.error.message;
  const error: AuthErrorCode =
    status === 401 || code === 'unauthorized' ? 'unauthorized'
    : status === 403 || code === 'forbidden' ? 'forbidden'
    : status === 409 || code === 'conflict' ? 'conflict'
    : status === 429 || code === 'limit' ? 'limit'
    : status === 400 || status === 413 || code === 'bad-request' ? 'bad-request'
    : 'unreachable';
  return { ok: false, error, status, message };
}

/** POST /api/auth. `signup` / `login` need no token; the rest send it as `Authorization: Bearer`. */
export function authCall(req: AuthRequest, token?: string | null): Promise<AuthResult<AuthResponse>> {
  return call<AuthResponse>('/api/auth', req, req.action === 'signup' || req.action === 'login' ? null : token);
}

/** POST /api/admin (admin only; 403 `forbidden` otherwise). */
export function adminCall(req: AdminRequest, token: string | null): Promise<AuthResult<AdminResponse>> {
  return call<AdminResponse>('/api/admin', req, token);
}

/** A calm sentence for a failed sign-up / log-in. */
export function authErrorText(r: Extract<AuthResult<unknown>, { ok: false }>, action: 'signup' | 'login'): string {
  switch (r.error) {
    case 'unauthorized': return 'Wrong username or password.';
    case 'conflict': return 'That username is taken.';
    // the server's own words say how long to wait ("…try again in an hour", "Sign-ups are closed for now")
    case 'limit': return r.message || (action === 'signup' ? 'Too many sign-ups, try again later.' : 'Too many tries, wait a few minutes.');
    case 'forbidden': return r.message || 'That isn’t allowed.';
    case 'bad-request': return r.message || 'Check the username and password.';
    case 'unreachable': return 'Can’t reach the server.';
  }
}

/* ───────────── input rules (same as the server) ───────────── */

export const normUsername = (u: string) => u.trim().toLowerCase();

/** null when fine. Checks the normalized form (trimmed, lowercased). */
export function usernameProblem(raw: string): string | null {
  const u = normUsername(raw);
  if (!u) return 'Enter a username.';
  if (u.length < 3) return 'At least 3 characters.';
  if (u.length > 24) return 'At most 24 characters.';
  if (!/^[a-z0-9_.-]+$/.test(u)) return 'Only letters a–z, numbers and _ . -';
  return null;
}

export function passwordProblem(p: string): string | null {
  if (!p) return 'Enter a password.';
  if (p.length < 8) return 'At least 8 characters.';
  if (p.length > 128) return 'At most 128 characters.';
  return null;
}

/* ───────────── state changes ───────────── */

const within = <T>(p: Promise<T>, ms: number) => Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => setTimeout(r, ms))]);

/** After a successful signup / login: the engine keeps or replaces this device's data, then syncs; then the app opens.
 *  Never waits more than `maxMs` for the sync. */
export async function completeSignIn(engine: Engine, res: { token: string; account: Account }, opts: { usedLegacy?: boolean; maxMs?: number } = {}) {
  // §14 Own keys left by another account on this device go (they were never sent for this one).
  const owner = myKeysOwner();
  if (owner && owner !== res.account.id) clearMyKeys();
  await within(engine.signIn({ token: res.token, account: res.account }), opts.maxMs ?? 8000);
  setOfflineMode(false);
  // signIn stores token + account; set them again in case it is still syncing, so the app opens signed in.
  // The legacy access code has done its job once it was sent with a signup.
  await engine.setSettings({ token: res.token, account: res.account, onboarded: true, ...(opts.usedLegacy ? { accessCode: null } : {}) });
}

/** "Continue offline": the app opens without an account; Settings offers "Log in" later. */
export async function continueOffline(engine: Engine) {
  setOfflineMode(true);
  await engine.setSettings({ onboarded: true });
}

/** From offline mode back to the sign-in screen (local answers stay; the engine keeps them on sign-in). */
export async function leaveOffline(engine: Engine) {
  setOfflineMode(false);
  await engine.setSettings({ onboarded: false });
}

/** The server said 401 to our token: forget it (local data stays) → the sign-in screen opens with
 *  "Your session ended. Log in again." and the username filled in. */
export async function endSession(engine: Engine) {
  if (!engine.settings().token) return;
  await engine.setSettings({ token: null });
}

/** Sign out: tell the server (best effort, short), then the engine syncs and removes this device's copy.
 *  `skipLogout` after the account was deleted (the session is gone already). */
export async function signOut(engine: Engine, opts: { skipLogout?: boolean } = {}) {
  const token = engine.settings().token;
  // §14 Own keys never outlive the sign-out on this device (removed first, even if the rest is slow).
  clearMyKeys();
  if (token && !opts.skipLogout) await within(authCall({ action: 'logout' }, token), 3000);
  setOfflineMode(false);
  await engine.signOut();
  const s = engine.settings();
  if (s.onboarded || s.token || s.account) await engine.setSettings({ onboarded: false, token: null, account: null });
}
