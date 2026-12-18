// 17 Welcome: first run. "Find my level" (placement comes later), "Start from zero" → Today,
// and an optional access code.
import { useState } from 'react';
import { Button } from '../ui/components';
import { useEngine } from '../ui/engine-context';
import { navigate } from '../ui/router';
import { fetchStatus } from '../ui/status';

export function WelcomeScreen() {
  const engine = useEngine();
  const [note, setNote] = useState(false);
  const [codeOpen, setCodeOpen] = useState(false);
  const [code, setCode] = useState(engine.settings().accessCode ?? '');
  const [check, setCheck] = useState<null | 'busy' | 'ok' | 'bad' | 'offline'>(null);

  const start = async () => {
    const c = code.trim();
    await engine.setSettings({ onboarded: true, ...(c ? { accessCode: c } : {}) });
    navigate('#/today', { replace: true });
  };
  const verify = async () => {
    const c = code.trim();
    if (!c) return;
    setCheck('busy');
    const r = await fetchStatus(c, true);
    setCheck(r.ok ? 'ok' : r.status === 0 ? 'offline' : 'bad');
    if (r.ok || r.status === 0) await engine.setSettings({ accessCode: c });
  };

  return (
    <section className="welcome">
      <div className="hero">
        <div className="logo-word" aria-label="點點">點<i>點</i></div>
        <div className="name">Diǎndiǎn</div>
        <div className="tag">Taiwan Mandarin, bit by bit</div>
        <div className="subt">A 25-minute test finds your level.</div>
      </div>
      <div className="welcome-foot">
        <Button onClick={() => setNote(true)}>Find my level</Button>
        {note && <div className="hint-line" role="status">The level test comes in the next update. Start from zero for now.</div>}
        <button type="button" className="link-btn" onClick={() => void start()}>Start from zero</button>
        {codeOpen ? (
          <div className="code-box fade-in">
            <div className="code-row">
              <input value={code} onChange={(e) => { setCode(e.target.value); setCheck(null); }} placeholder="Access code" aria-label="Access code"
                autoCapitalize="off" autoCorrect="off" spellCheck={false} type="password" onKeyDown={(e) => e.key === 'Enter' && void verify()} />
              <Button variant="soft" busy={check === 'busy'} onClick={() => void verify()}>Check</Button>
            </div>
            {check && check !== 'busy' && (
              <div className="hint-line">
                {check === 'ok' ? 'Code works. Sync, speaking and talk will use it.' : check === 'bad' ? "That code didn't work." : "You're offline. It's saved; it will be checked later."}
              </div>
            )}
          </div>
        ) : (
          <button type="button" className="link-btn" style={{ fontSize: 13.5, color: 'var(--ink3)' }} onClick={() => setCodeOpen(true)}>I have an access code</button>
        )}
      </div>
    </section>
  );
}
