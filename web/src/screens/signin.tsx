// First screen (CONTRACTS §7, §12): Log in or Create account (username + password). Nothing else.
// Success → engine.signIn keeps or replaces this device's data, syncs, and the app opens on Home.
// Server unreachable (offline, or the local preview without /api) → "Continue offline" (Settings offers Log in later).
// A device with the old access code defaults to Create account and brings its progress along (legacyCode);
// a device whose session ended defaults to Log in with the username filled in.
// §13 A new account that waits for the admin's approval: "Account created · waiting for approval", then into the app
// (practice works; it is kept on this device until the account is approved).
import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  authCall, authErrorText, completeSignIn, continueOffline, normUsername, passwordProblem, usernameProblem,
  type AuthErrorCode,
} from '../ui/auth';
import { Button } from '../ui/components';
import { useEngine } from '../ui/engine-context';
import { Field, PasswordInput, TextInput } from '../ui/fields';
import { Icon } from '../ui/icons';
import { MAC, useMedia } from '../ui/media';
import type { Account } from '../engine/types';
import { PENDING_TEXT } from './pending';
import './account.css';

type Mode = 'login' | 'signup';
type Phase = 'idle' | 'busy' | 'restoring';

export function SignInScreen() {
  const engine = useEngine();
  const mac = useMedia(MAC);
  const start = engine.settings();
  // The old access code of this device, or (a new copy of the app) `#/welcome?admin-code=<ACCESS_CODE>`: the first
  // account created with it becomes the admin (§12).
  const legacyCode = start.accessCode ?? adminCodeFromUrl();
  const ended = !!start.account && !start.token; // signed out of the server (401), local data kept
  const [mode, setMode] = useState<Mode>(ended ? 'login' : legacyCode ? 'signup' : 'login');
  const [username, setUsername] = useState(ended ? start.account!.username : '');
  const [password, setPassword] = useState('');
  const [touched, setTouched] = useState<{ u?: boolean; p?: boolean }>({});
  const [tried, setTried] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<{ code: AuthErrorCode; text: string } | null>(null);
  /** §13 Signed up, waiting for approval: shown before the app opens. */
  const [created, setCreated] = useState<{ token: string; account: Account; usedLegacy: boolean } | null>(null);
  const userRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // Mac: put the cursor where typing starts. Phone: no keyboard until the learner taps.
  useEffect(() => { if (mac) (ended ? passRef : userRef).current?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const signup = mode === 'signup';
  const uProblem = usernameProblem(username);
  const pProblem = signup ? passwordProblem(password) : (password ? null : 'Enter your password.');
  const showU = (tried || touched.u) && uProblem && (signup || tried) ? uProblem : null;
  const showP = (tried || (signup && touched.p)) && pProblem ? pProblem : null;
  const busy = phase !== 'idle';

  const switchMode = (m: Mode) => {
    if (busy || m === mode) return;
    setMode(m); setError(null); setTried(false); setTouched({});
  };

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (busy) return;
    setTried(true);
    if (uProblem) { userRef.current?.focus(); return; }
    if (pProblem) { passRef.current?.focus(); return; }
    setError(null);
    setPhase('busy');
    const u = normUsername(username);
    const useLegacy = signup && !!legacyCode;
    const r = await authCall(signup
      ? { action: 'signup', username: u, password, ...(useLegacy ? { legacyCode: legacyCode! } : {}) }
      : { action: 'login', username: u, password });
    if (!live.current) return;
    if (!r.ok) {
      setPhase('idle');
      setError({ code: r.error, text: authErrorText(r, mode) });
      if (r.error === 'unauthorized') { passRef.current?.select(); }
      if (r.error === 'conflict') userRef.current?.select();
      return;
    }
    if (!r.data.token || !r.data.account) {
      setPhase('idle');
      setError({ code: 'unreachable', text: 'Something went wrong on the server. Try again.' });
      return;
    }
    if (signup && r.data.account.status === 'pending') {
      setPhase('idle');
      setCreated({ token: r.data.token, account: r.data.account, usedLegacy: useLegacy });
      return;
    }
    setPhase('restoring');
    await completeSignIn(engine, { token: r.data.token, account: r.data.account }, { usedLegacy: useLegacy }); // the shell then opens Home
  };

  const enter = async () => {
    if (!created || busy) return;
    setPhase('restoring');
    await completeSignIn(engine, { token: created.token, account: created.account }, { usedLegacy: created.usedLegacy });
  };

  const note = ended && mode === 'login'
    ? { icon: 'lock', text: <>Your session ended. Log in again.</> }
    : legacyCode && signup
      ? { icon: 'sync', text: <>Create your account — your progress on this device comes with you.</> }
      : null;

  return (
    <section className="welcome signin auth">
      <div className="hero auth-hero">
        <div className="logo-word" aria-label="點點">點<i>點</i></div>
        <div className="name">Diǎndiǎn</div>
      </div>
      {created ? (
        <div className="auth-card auth-done fade-in" role="status">
          <span className="ad-ic" aria-hidden="true"><Icon name="hourglass" size={26} /></span>
          <h1>Account created</h1>
          <p><b>{created.account.username}</b> is waiting for approval. You can start now: {PENDING_TEXT}</p>
          <Button busy={phase === 'restoring'} onClick={() => void enter()}>{phase === 'restoring' ? 'Opening…' : 'Start practising'}</Button>
        </div>
      ) : (
      <div className="auth-card">
        <h1 className="sr-only">{signup ? 'Create account' : 'Log in'}</h1>
        <div className="auth-seg" role="group" aria-label="Log in or create an account">
          <button type="button" className="press" aria-pressed={!signup} onClick={() => switchMode('login')} disabled={busy}>Log in</button>
          <button type="button" className="press" aria-pressed={signup} onClick={() => switchMode('signup')} disabled={busy}>Create account</button>
        </div>
        {note && (
          <div className="auth-note fade-in" role="status">
            <Icon name={note.icon} size={18} />
            <span>{note.text}</span>
          </div>
        )}
        <form onSubmit={(e) => void submit(e)} noValidate>
          <Field id="auth-user" label="Username" error={showU}
            hint={signup ? '3–24 characters: a–z, 0–9, _ . -' : undefined}>
            <TextInput id="auth-user" ref={userRef} name="username" autoComplete="username" autoCapitalize="none" autoCorrect="off"
              spellCheck={false} inputMode="text" enterKeyHint="next" maxLength={40} placeholder={signup ? 'e.g. alex' : 'Your username'}
              value={username} disabled={busy} bad={!!showU || error?.code === 'conflict'}
              onChange={(e) => { setUsername(e.target.value.toLowerCase()); if (error?.code !== 'unreachable') setError(null); }}
              onBlur={() => setTouched((t) => ({ ...t, u: !!username }))} />
          </Field>
          <Field id="auth-pass" label="Password" error={showP} hint={signup ? 'At least 8 characters' : undefined}>
            <PasswordInput id="auth-pass" ref={passRef} name="password" autoComplete={signup ? 'new-password' : 'current-password'}
              enterKeyHint="go" maxLength={128} placeholder={signup ? 'Choose a password' : 'Your password'}
              value={password} disabled={busy} bad={!!showP || error?.code === 'unauthorized'}
              onChange={(e) => { setPassword(e.target.value); if (error?.code !== 'unreachable') setError(null); }}
              onBlur={() => setTouched((t) => ({ ...t, p: !!password }))} />
          </Field>
          <div className={`auth-msg${error && error.code !== 'unreachable' ? ' bad' : ''}`} role="status" aria-live="polite">
            {phase === 'restoring' ? (legacyCode && signup ? 'Bringing your progress along…' : 'Restoring your progress…')
              : error?.code === 'unreachable' ? <>{error.text} You can continue offline and log in later from Settings.</>
              : error?.text ?? ''}
          </div>
          <Button type="submit" busy={busy}>
            {phase === 'restoring' ? 'Opening…' : phase === 'busy' ? (signup ? 'Creating your account…' : 'Logging in…') : signup ? 'Create account' : 'Log in'}
          </Button>
          {error?.code === 'unreachable' && (
            <Button variant="soft" className="fade-in auth-offline" onClick={() => void continueOffline(engine)}>
              <Icon name="wifiOff" size={18} />Continue offline
            </Button>
          )}
        </form>
      </div>
      )}
      {!created && (
        <p className="auth-foot">
          {signup ? 'Your words, reviews and levels are saved to your account and sync to every device you log in on.' : 'New here? Choose Create account above.'}
        </p>
      )}
    </section>
  );
}

/** `#/welcome?admin-code=…` → the code (self-hosting: claim the admin account on a fresh deployment). */
export function adminCodeFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  const q = window.location.hash.split('?')[1] ?? '';
  const v = new URLSearchParams(q).get('admin-code');
  return v && v.trim() ? v.trim() : null;
}
