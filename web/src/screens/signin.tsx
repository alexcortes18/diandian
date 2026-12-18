// First screen (CONTRACTS §7): sign in with the personal access code, nothing else.
// 200 → save the code, restore progress with one sync, open Today. 401 → "That code isn't right."
// Offline or no /api (local preview) → offer "Continue offline" (signed in on this device; sign in later in Settings).
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { checkCode, completeSignIn, continueOffline } from '../ui/auth';
import { Button } from '../ui/components';
import { useEngine } from '../ui/engine-context';

type Phase = 'idle' | 'checking' | 'restoring';

export function SignInScreen() {
  const engine = useEngine();
  const [code, setCode] = useState(engine.settings().accessCode ?? '');
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<null | 'bad' | 'unreachable'>(null);
  const input = useRef<HTMLInputElement>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    const c = code.trim();
    if (phase !== 'idle') return;
    if (!c) { input.current?.focus(); return; }
    setError(null);
    setPhase('checking');
    const r = await checkCode(c);
    if (!live.current) return;
    if (r !== 'ok') { setPhase('idle'); setError(r); if (r === 'bad') input.current?.select(); return; }
    setPhase('restoring');
    await completeSignIn(engine, c); // the shell then opens Today

  };
  const offline = () => void continueOffline(engine);

  return (
    <section className="welcome signin">
      <div className="hero">
        <div className="logo-word" aria-label="點點">點<i>點</i></div>
        <div className="name">Diǎndiǎn</div>
      </div>
      <form className="welcome-foot" onSubmit={(e) => void submit(e)} noValidate>
        <h1 className="sr-only">Sign in</h1>
        {/* A fixed user name lets iCloud Keychain and other password managers save the code. */}
        <input type="text" name="username" autoComplete="username" value="diandian" readOnly hidden />
        <label htmlFor="access-code" className="field-label">Access code</label>
        <input id="access-code" ref={input} className={`field${error === 'bad' ? ' bad' : ''}`} type="password" name="password"
          autoComplete="current-password" autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="go"
          value={code} placeholder="Your access code" disabled={phase !== 'idle'}
          aria-invalid={error === 'bad' || undefined} aria-describedby="signin-msg"
          onChange={(e) => { setCode(e.target.value); setError(null); }} />
        <div id="signin-msg" className={`signin-msg${error === 'bad' ? ' bad' : ''}`} role="status" aria-live="polite">
          {phase === 'restoring' ? 'Restoring your progress…'
            : error === 'bad' ? "That code isn't right."
            : error === 'unreachable' ? "Can't reach the server. You can continue offline and sign in later in Settings."
            : ''}
        </div>
        <Button type="submit" busy={phase !== 'idle'}>{phase === 'restoring' ? 'Signing in…' : 'Sign in'}</Button>
        {error === 'unreachable' && (
          <Button variant="soft" className="fade-in" style={{ marginTop: 10 }} onClick={offline}>Continue offline</Button>
        )}
      </form>
    </section>
  );
}
