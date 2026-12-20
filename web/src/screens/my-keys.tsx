// Settings → My keys (BYOK, CONTRACTS §14): paste your own Azure Speech key + region (Speaking) and Anthropic API key
// (Talk), so both work at your own cost, without the admin's switch and without the app's budget. Keys stay on this
// device (ui/my-keys.ts); Test makes the cheapest check through our server (Azure: a free token; Anthropic: a free
// model lookup). Styles in account.css (.mk-*).
import { useState, type FormEvent, type ReactNode } from 'react';
import {
  anthropicKeyProblem, COMMON_REGIONS, maskKey, OWN_TALK_MODEL_NAME, regionProblem, speechKeyProblem,
} from '../../api/_keyshape';
import type { ApiResult, KeyTestResponse } from '../engine/types';
import { endSession } from '../ui/auth';
import { useEngine, useSettings } from '../ui/engine-context';
import { Field, PasswordInput, TextInput } from '../ui/fields';
import { timeAgo } from '../ui/format';
import { Icon } from '../ui/icons';
import {
  markChecked, removeAnthropicKey, removeSpeechKey, saveAnthropicKey, saveSpeechKey, useMyKeys,
} from '../ui/my-keys';
import type { ApiStatus } from '../ui/status';
import { testAnthropicKey, testSpeechKey } from '../ui/voice';

export const AZURE_SPEECH_URL = 'https://portal.azure.com/#create/Microsoft.CognitiveServicesSpeechServices';
export const ANTHROPIC_KEYS_URL = 'https://console.anthropic.com/settings/keys';

type Check = { state: 'idle' } | { state: 'busy' } | { state: 'ok'; at: number } | { state: 'bad'; message: string };

/** A failed Test → one calm sentence (the server's own words when it has them: they never contain the key). */
function testError(r: Extract<ApiResult<KeyTestResponse>, { ok: false }>): string {
  if (r.status === 0) return 'You’re offline, so it can’t be checked right now.';
  if (r.status === 401) return 'Your session ended. Log in again.';
  if (r.error.code === 'limit') return 'Too many checks. Try again in a minute.';
  return r.error.message || 'The check failed. Try again.';
}

export function MyKeysRows({ api, toast }: { api: ApiStatus; toast: (msg: string) => void }) {
  const s = useSettings();
  const acc = s.account;
  if (!s.token || !acc) {
    return (
      <div className="r"><span>Your own keys<span className="sub-note">Log in to use your own keys for Talk and Speaking.</span></span></div>
    );
  }
  const fresh = api.result?.ok ? api.result.data.account : acc;
  const pending = fresh.status === 'pending';
  const off = api.result?.ok && api.result.data.configured.ownKeys === false;
  return (
    <>
      <p className="mk-intro">
        With your own keys, Talk and Speaking work at <b>your own cost</b>, even when they’re off for your account.
        Keys stay <b>on this device</b>: our server only passes them on with each Talk or Speaking request and never stores them.
        Signing out removes them.
      </p>
      {pending && <p className="mk-note">They work once the admin approves your account.</p>}
      {off && <p className="mk-note">This server has own keys turned off right now.</p>}
      <SpeechKeyCard accountId={acc.id} toast={toast} />
      <AnthropicKeyCard accountId={acc.id} toast={toast} />
    </>
  );
}

function Card({ icon, title, sub, saved, children }: { icon: 'mic' | 'talk'; title: string; sub: string; saved: boolean; children: ReactNode }) {
  return (
    <div className="mk">
      <div className="mk-head">
        <span className="acct-ic"><Icon name={icon} size={19} /></span>
        <span className="mk-t"><b>{title}</b><span className="sub-note">{sub}</span></span>
        <span className={`chip-mini ${saved ? 'ai' : 'off'}`}>{saved ? 'Your key' : 'Not set'}</span>
      </div>
      {children}
    </div>
  );
}

/** The status line under a saved key: saved / checking / works / the reason it failed. */
function Status({ check, checkedBefore }: { check: Check; checkedBefore?: number }) {
  const base = 'Saved on this device only';
  if (check.state === 'busy') return <div className="mk-status" role="status">Checking…</div>;
  if (check.state === 'bad') return <div className="mk-status bad" role="alert"><Icon name="close" size={15} stroke={2.4} />{check.message}</div>;
  if (check.state === 'ok') return <div className="mk-status ok" role="status"><Icon name="check" size={15} stroke={2.4} />Works · {base.toLowerCase()}</div>;
  return (
    <div className="mk-status" role="status">
      {checkedBefore ? <><Icon name="check" size={15} stroke={2.4} />Worked when checked {timeAgo(checkedBefore)} · {base.toLowerCase()}</> : `${base} · tap Test to check it`}
    </div>
  );
}

function useTest(accountId: string, which: 'speech' | 'anthropic', run: (token: string) => Promise<ApiResult<KeyTestResponse>>) {
  const engine = useEngine();
  const [check, setCheck] = useState<Check>({ state: 'idle' });
  const test = async () => {
    const token = engine.settings().token;
    if (!token) return;
    setCheck({ state: 'busy' });
    const r = await run(token);
    if (r.ok) {
      markChecked(accountId, which);
      setCheck({ state: 'ok', at: Date.now() });
      return;
    }
    setCheck({ state: 'bad', message: testError(r) });
    if (r.status === 401) void endSession(engine);
  };
  return { check, test, reset: () => setCheck({ state: 'idle' }) };
}

function SpeechKeyCard({ accountId, toast }: { accountId: string; toast: (msg: string) => void }) {
  const { speech } = useMyKeys(accountId);
  const [key, setKey] = useState('');
  const [region, setRegion] = useState('');
  const [tried, setTried] = useState(false);
  const { check, test, reset } = useTest(accountId, 'speech', (token) => testSpeechKey(speech!, token));
  const keyErr = speechKeyProblem(key);
  const regionErr = regionProblem(region);

  const save = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (keyErr || regionErr) return;
    saveSpeechKey(accountId, key, region);
    setKey(''); setRegion(''); setTried(false); reset();
    toast('Speech key saved on this device');
  };
  const remove = () => { removeSpeechKey(accountId); reset(); toast('Speech key removed from this device'); };

  return (
    <Card icon="mic" title="Azure Speech" sub="Speaking scores and the Talk mic" saved={!!speech}>
      {speech ? (
        <>
          <div className="mk-saved"><code>{maskKey(speech.key)}</code><span>· {speech.region}</span></div>
          <Status check={check} checkedBefore={speech.checked} />
          <div className="mk-actions">
            <button type="button" className="au-btn press" onClick={() => void test()} disabled={check.state === 'busy'}>
              <Icon name="check" size={16} />{check.state === 'busy' ? 'Testing…' : 'Test'}
            </button>
            <button type="button" className="au-btn danger press" onClick={remove} disabled={check.state === 'busy'}>
              <Icon name="trash" size={16} />Remove
            </button>
          </div>
        </>
      ) : (
        <form className="mk-form" noValidate onSubmit={save}>
          <Field id="mk-speech-key" label="Speech key" error={tried ? keyErr : null}>
            <PasswordInput id="mk-speech-key" name="mk-speech-key" autoComplete="off" value={key} bad={tried && !!keyErr}
              placeholder="KEY 1 from Keys and Endpoint" onChange={(e) => setKey(e.target.value)} />
          </Field>
          <Field id="mk-speech-region" label="Region" error={tried ? regionErr : null} hint="Location/Region on the same page, like eastasia">
            <TextInput id="mk-speech-region" name="mk-speech-region" autoComplete="off" autoCapitalize="none" spellCheck={false}
              list="mk-regions" value={region} bad={tried && !!regionErr} placeholder="eastasia" onChange={(e) => setRegion(e.target.value)} />
          </Field>
          <datalist id="mk-regions">{COMMON_REGIONS.map((r) => <option key={r} value={r} />)}</datalist>
          <div className="mk-actions"><button type="submit" className="au-btn approve press">Save</button></div>
          <p className="mk-help">
            <b>Get one:</b> <a href={AZURE_SPEECH_URL} target="_blank" rel="noopener noreferrer">create a Speech resource</a> in
            the Azure portal (the free F0 tier is enough: 5 audio hours a month). Then open it → <b>Keys and Endpoint</b> and
            copy <b>KEY 1</b> and <b>Location/Region</b>. Azure bills you, not 點點.
          </p>
        </form>
      )}
    </Card>
  );
}

function AnthropicKeyCard({ accountId, toast }: { accountId: string; toast: (msg: string) => void }) {
  const { anthropic } = useMyKeys(accountId);
  const [key, setKey] = useState('');
  const [tried, setTried] = useState(false);
  const { check, test, reset } = useTest(accountId, 'anthropic', (token) => testAnthropicKey(anthropic!, token));
  const keyErr = anthropicKeyProblem(key);

  const save = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (keyErr) return;
    saveAnthropicKey(accountId, key);
    setKey(''); setTried(false); reset();
    toast('Anthropic key saved on this device');
  };
  const remove = () => { removeAnthropicKey(accountId); reset(); toast('Anthropic key removed from this device'); };

  return (
    <Card icon="talk" title="Anthropic (Claude)" sub={`Talk · ${OWN_TALK_MODEL_NAME}`} saved={!!anthropic}>
      {anthropic ? (
        <>
          <div className="mk-saved"><code>{maskKey(anthropic.key)}</code></div>
          <Status check={check} checkedBefore={anthropic.checked} />
          <div className="mk-actions">
            <button type="button" className="au-btn press" onClick={() => void test()} disabled={check.state === 'busy'}>
              <Icon name="check" size={16} />{check.state === 'busy' ? 'Testing…' : 'Test'}
            </button>
            <button type="button" className="au-btn danger press" onClick={remove} disabled={check.state === 'busy'}>
              <Icon name="trash" size={16} />Remove
            </button>
          </div>
        </>
      ) : (
        <form className="mk-form" noValidate onSubmit={save}>
          <Field id="mk-anthropic-key" label="Anthropic API key" error={tried ? keyErr : null}>
            <PasswordInput id="mk-anthropic-key" name="mk-anthropic-key" autoComplete="off" value={key} bad={tried && !!keyErr}
              placeholder="sk-ant-api03-…" onChange={(e) => setKey(e.target.value)} />
          </Field>
          <div className="mk-actions"><button type="submit" className="au-btn approve press">Save</button></div>
          <p className="mk-help">
            <b>Get one:</b> in the <a href={ANTHROPIC_KEYS_URL} target="_blank" rel="noopener noreferrer">Claude Console</a> (console.anthropic.com)
            open <b>API keys</b> → Create key, and add a little credit under <b>Billing</b>. Talk with your key costs about
            $0.0002 per message (≈ $0.20 for 1,000), billed by Anthropic, not 點點.
          </p>
        </form>
      )}
    </Card>
  );
}
