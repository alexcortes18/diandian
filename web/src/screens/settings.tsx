// 15 Settings: account (§12: signed in as, change password, sign out, delete; admin → Users), appearance (theme),
// study goal (daily cards), reading support, audio, writing, AI guardrails, level test, sync, install, version.
import { useState, type ReactNode } from 'react';
import pkg from '../../package.json';
import type { ReadingMode, Theme } from '../engine/types';
import { THEMES } from '../engine/types';
import { authCall, leaveOffline, passwordProblem, signOut } from '../ui/auth';
import { FormDialog, PasswordInput, Field } from '../ui/fields';
import { ProgressBar, Segmented, Switch, TopBar, useToast } from '../ui/components';
import { useEngine, useEngineVersion, useSettings } from '../ui/engine-context';
import { beep, setSoundsOn, soundsOn } from '../ui/fun';
import { Icon } from '../ui/icons';
import { timeAgo } from '../ui/format';
import { bandText, SKILL_NAME } from '../engine/cefr';
import { SKILL_ORDER } from './level';
import { useMedia, MAC } from '../ui/media';
import { navigate } from '../ui/router';
import { useApiStatus, type ApiStatus } from '../ui/status';
import { THEME_LABEL } from '../ui/theme';
import './account.css';

/** Daily goal choices (§12), in cards answered per day. */
export const DAILY_CARDS = [20, 30, 50, 75, 100, 150];

function Select<T extends number>({ label, value, options, unit, onChange }: { label: string; value: T; options: T[]; unit?: string; onChange: (v: T) => void }) {
  return (
    <label className="r">
      {label}
      <span className="v">{value}{unit ? ` ${unit}` : ''}<Icon name="chevron" size={16} /></span>
      <select value={value} aria-label={label} onChange={(e) => onChange(Number(e.target.value) as T)}>
        {options.map((o) => <option key={o} value={o}>{o}{unit ? ` ${unit}` : ''}</option>)}
      </select>
    </label>
  );
}

/** A settings section: its label, then its rows in one box (a card on the tinted themes). */
function Group({ label, children, style }: { label: string; children: ReactNode; style?: React.CSSProperties }) {
  return (
    <div className="grp" style={style}>
      <div className="label">{label}</div>
      <div className="rows-box">{children}</div>
    </div>
  );
}

export function SettingsScreen() {
  const engine = useEngine();
  useEngineVersion();
  const s = useSettings();
  const mac = useMedia(MAC);
  const [toast, show] = useToast();
  const set = (p: Parameters<typeof engine.setSettings>[0]) => void engine.setSettings(p);

  // account
  const api = useApiStatus(s.token);
  const status = api.result;

  // sync
  const [syncing, setSyncing] = useState(false);
  const last = engine.lastSync();
  const syncNow = async () => {
    setSyncing(true);
    const r = await engine.sync();
    setSyncing(false);
    show(r.ok ? `Synced · ${r.pushed} sent, ${r.pulled} received` : r.error === 'offline' ? "You're offline" : r.error === 'unauthorized' ? 'Log in first' : r.error === 'not-configured' ? 'Sync is not set up on the server yet' : 'Sync failed, will retry');
  };

  const data = status?.ok ? status.data : null;
  const levels = engine.skillLevels();
  const tested = SKILL_ORDER.flatMap((k) => (levels[k] ? [[k, levels[k]!] as const] : []));
  const inProgress = engine.placementInProgress();
  const budget = data?.budget;
  const standalone = typeof window !== 'undefined' && (window.matchMedia?.('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true);

  return (
    <section className="sub">
      <TopBar title="Settings" fallback="#/today" back={mac ? 'none' : 'back'} right={<span className="spacer" />} />

      <Group label="Account">
        <AccountRows api={api} toast={show} />
      </Group>

      <Group label="Appearance">
        <ThemePicker value={s.theme} onChange={(theme) => set({ theme })} />
      </Group>

      <Group label="Study">
        <label className="r"><span>Your name</span>
          <input className="name-in" defaultValue={s.name ?? ''} placeholder="Optional" aria-label="Your name" maxLength={40}
            autoComplete="given-name" onBlur={(e) => void set({ name: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
        </label>
        <Select label="Daily goal" value={s.dailyCards} unit="cards"
          options={DAILY_CARDS.includes(s.dailyCards) ? DAILY_CARDS : [...DAILY_CARDS, s.dailyCards].sort((a, b) => a - b)} onChange={(v) => set({ dailyCards: v })} />
        <Select label="New words per day" value={s.newPerDay} options={[0, 5, 10, 15, 20, 25, 30, 40]} onChange={(v) => set({ newPerDay: v })} />
      </Group>

      <Group label="Reading">
        <div className="r">Support
          <Segmented<ReadingMode> label="Reading support" value={s.readingMode} onChange={(v) => set({ readingMode: v })}
            options={[{ value: 'auto', label: 'Auto' }, { value: 'pinyin', label: 'Pinyin' }, { value: 'hanzi', label: 'Hanzi' }]} />
        </div>
        <div className="r"><span>Zhuyin<span className="sub-note">Instead of pinyin, ㄅㄆㄇ</span></span>
          <Switch label="Zhuyin instead of pinyin" checked={s.script === 'zhuyin'} onChange={(v) => set({ script: v ? 'zhuyin' : 'pinyin' })} />
        </div>
        <div className="r"><span>Word colors (Know / Don't know)<span className="sub-note">Green and red underlines on words you marked</span></span>
          <Switch label="Word colors (Know / Don't know)" checked={s.wordColors} onChange={(v) => set({ wordColors: v })} />
        </div>
      </Group>

      <Group label="Audio and writing">
        <div className="r">Audio speed
          <Segmented<1 | 0.8> label="Audio speed" value={s.audioRate} onChange={(v) => set({ audioRate: v })}
            options={[{ value: 0.8, label: '0.8×' }, { value: 1, label: '1×' }]} />
        </div>
        <SoundsRow />
        <div className="r"><span>Writing practice<span className="sub-note">Stroke order arrives in the next update</span></span>
          <Switch label="Writing practice" checked={s.writing} onChange={(v) => set({ writing: v })} />
        </div>
      </Group>

      <Group label="AI">
        <div className="r"><span>AI conversation<span className="sub-note">Only used in Talk</span></span>
          <Switch label="AI conversation" checked={s.aiEnabled} onChange={(v) => set({ aiEnabled: v })} />
        </div>
        <div className="r">Model<span className="v">Claude Haiku 5.5 · Azure</span></div>
        <div className="bud">
          <div className="l">Monthly budget<span>${(budget?.capUsd ?? 2).toFixed(2)}</span></div>
          <ProgressBar value={budget ? budget.spentUsd / budget.capUsd : 0} label="Budget used" />
          <small>{budget ? `$${budget.spentUsd.toFixed(2)} used this month${budget.blocked ? ' · Talk is paused until next month' : budget.warn ? ' · over 80%' : ''}` : s.token ? 'Shown once the server answers' : 'Shown once you log in'}</small>
        </div>
        <div className="r">Max messages per chat<span className="v">40</span></div>
      </Group>

      <Group label="Level">
        <div className="r">
          <span>{inProgress ? 'Level test paused' : 'Level per skill'}
            <span className="sub-note">
              {tested.length
                ? tested.map(([k, b], i) => <span key={k}>{i > 0 && ' · '}{SKILL_NAME[k]} {bandText(b)}</span>)
                : inProgress ? 'Resume where you left off' : 'Not tested yet · about 5 min per skill'}
            </span>
          </span>
          <button type="button" className="text-btn accent press" style={{ whiteSpace: 'nowrap' }} onClick={() => navigate(inProgress ? '#/placement' : '#/level')}>
            {inProgress ? 'Resume' : 'Open Level'}
          </button>
        </div>
      </Group>

      <Group label="Sync">
        <div className="r">
          <span>{last?.at ? `Last synced ${timeAgo(last.at)}` : 'Not synced yet'}
            {last && !last.ok && <span className="sub-note">{last.error === 'offline' ? 'Offline' : last.error === 'unauthorized' ? 'Needs you to log in' : last.error === 'not-configured' ? 'Not set up on the server yet' : 'Last try failed'}</span>}
          </span>
          <button type="button" className="text-btn accent press" onClick={() => void syncNow()} disabled={syncing} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Icon name="sync" size={16} />{syncing ? 'Syncing…' : 'Sync now'}
          </button>
        </div>
      </Group>

      {!standalone && (
        <Group label="Install">
          <div className="install">
            <b>iPhone:</b> open in Safari, tap Share, then <b>Add to Home Screen</b>.<br />
            <b>Mac:</b> in Safari choose File → <b>Add to Dock</b> (Chrome: Install app in the address bar).
          </div>
        </Group>
      )}

      <Group label="About" style={{ marginBottom: 24 }}>
        <div className="r">Version<span className="v num">{pkg.version}{data ? ` · server ${data.version.slice(0, 7)}` : ''}</span></div>
        <div className="r">Content<span className="v num">{engine.manifest.version} · {engine.manifest.counts.words.toLocaleString('en-US')} words</span></div>
      </Group>
      {toast}
    </section>
  );
}

/** One tile per theme: a tiny preview in that theme's own colors (canvas, a card with a hanzi and the accent dot). */
export function ThemePicker({ value, onChange }: { value: Theme | undefined; onChange: (t: Theme) => void }) {
  const cur = value ?? 'paper';
  const preview = (t: Exclude<Theme, 'auto'>, extra = '') => (
    <span className={`pv ${t}${extra}`} data-theme={t}>
      <span className="pv-card"><b lang="zh-Hant-TW">點</b><i /></span>
    </span>
  );
  return (
    <>
      <div className="themes" role="radiogroup" aria-label="Background theme">
        {THEMES.map((t) => (
          <button key={t} type="button" role="radio" aria-checked={cur === t} className="th press" onClick={() => onChange(t)}>
            <span className="ring" aria-hidden="true">
              {t === 'auto'
                ? <span className="pv auto">{preview('paper')}{preview('night')}</span>
                : preview(t)}
            </span>
            {THEME_LABEL[t]}
          </button>
        ))}
      </div>
      <div className="th-note">{cur === 'auto' ? 'Paper by day, Night when your device is in dark mode.' : 'Background colors · this device only'}</div>
    </>
  );
}

/** Soft WebAudio sounds in Cards (off by default, this device only). */
function SoundsRow() {
  const [on, setOn] = useState(soundsOn);
  return (
    <div className="r"><span>Sounds<span className="sub-note">Soft ticks in Cards · this device only</span></span>
      <Switch label="Sounds" checked={on} onChange={(v) => { setSoundsOn(v); setOn(v); if (v) beep('ok'); }} />
    </div>
  );
}

/* ───────────── Account (§12) ───────────── */

type AccountDialog = null | 'out' | 'password' | 'delete';

/** Signed in as … (Admin) · Users (admin) · Change password · Sign out · Delete my account (not for the admin).
 *  Offline mode: "Not signed in" with Log in. */
function AccountRows({ api, toast }: { api: ApiStatus; toast: (msg: string) => void }) {
  const engine = useEngine();
  const s = useSettings();
  const [dialog, setDialog] = useState<AccountDialog>(null);
  const acc = s.account;
  const status = api.result;

  if (!s.token || !acc) {
    return (
      <div className="r">
        <span>Not signed in
          <span className="sub-note">{acc ? `Log in as ${acc.username} to sync again. Your answers stay on this device.` : 'Sync, speaking scores and Talk need an account.'}</span>
        </span>
        <button type="button" className="text-btn accent press" onClick={() => void leaveOffline(engine)}>Log in</button>
      </div>
    );
  }

  const fresh = status?.ok ? status.data.account : acc;
  const line = api.loading ? 'Checking…'
    : !status ? 'Saved on this device'
    : status.ok ? (
      <>Sync {status.data.configured.sync ? '✓' : '–'}
        {' · '}{fresh.ai
          ? <>Speech {status.data.configured.speech ? '✓' : 'needs key'} · Talk {status.data.configured.talk ? '✓' : 'needs key'}</>
          : <>Talk &amp; Speaking off · ask the admin</>}
      </>)
    : status.status === 0 ? 'Offline · will check again later'
    : "Can't reach the server right now";

  return (
    <>
      <div className="r acct">
        <span className="acct-av" aria-hidden="true">{[...acc.username][0]?.toUpperCase()}</span>
        <span className="acct-t">
          <span className="acct-who"><span>Signed in as <b>{acc.username}</b></span>{acc.admin && <span className="chip-mini admin">Admin</span>}</span>
          <span className="sub-note">{line}</span>
        </span>
      </div>
      {acc.admin && (
        <button type="button" className="r press acct-row" onClick={() => navigate('#/admin')}>
          <span className="acct-ic"><Icon name="users" size={19} /></span>
          <span className="acct-l">Users<span className="sub-note">Accounts and Talk &amp; Speaking</span></span>
          <span className="v"><Icon name="chevron" size={16} /></span>
        </button>
      )}
      <button type="button" className="r press acct-row" onClick={() => setDialog('password')}>
        <span className="acct-ic"><Icon name="key" size={19} /></span>
        <span className="acct-l">Change password</span>
        <span className="v"><Icon name="chevron" size={16} /></span>
      </button>
      <button type="button" className="r press acct-row" onClick={() => setDialog('out')}>
        <span className="acct-ic"><Icon name="logout" size={19} /></span>
        <span className="acct-l">Sign out</span>
      </button>
      {!acc.admin && (
        <button type="button" className="r press acct-row danger" onClick={() => setDialog('delete')}>
          <span className="acct-ic"><Icon name="trash" size={19} /></span>
          <span className="acct-l">Delete my account</span>
        </button>
      )}
      {dialog === 'out' && <SignOutDialog onClose={() => setDialog(null)} />}
      {dialog === 'password' && <PasswordDialog username={acc.username} onClose={(done) => { setDialog(null); if (done) toast('Password changed · other devices were signed out'); }} />}
      {dialog === 'delete' && <DeleteMeDialog username={acc.username} onClose={() => setDialog(null)} />}
    </>
  );
}

function SignOutDialog({ onClose }: { onClose: () => void }) {
  const engine = useEngine();
  const [busy, setBusy] = useState(false);
  return (
    <FormDialog id="out" title="Sign out on this device?" confirm={busy ? 'Signing out…' : 'Sign out'} busy={busy}
      body="Your progress stays in your account; this device's copy is removed."
      onCancel={onClose} onSubmit={async () => { setBusy(true); await signOut(engine); }} />
  );
}

function PasswordDialog({ username, onClose }: { username: string; onClose: (done: boolean) => void }) {
  const engine = useEngine();
  const [oldPw, setOld] = useState('');
  const [newPw, setNew] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const oldProblem = oldPw ? null : 'Enter your current password.';
  const newProblem = passwordProblem(newPw) ?? (newPw && newPw === oldPw ? 'Choose a different password.' : null);
  const submit = async () => {
    setTried(true);
    if (oldProblem || newProblem) return;
    setBusy(true); setErr(null);
    const r = await authCall({ action: 'password', oldPassword: oldPw, newPassword: newPw }, engine.settings().token);
    setBusy(false);
    if (r.ok) { onClose(true); return; }
    // §12: a wrong current password is 403 "Wrong password."; 401 means the session itself ended.
    setErr(r.error === 'forbidden' ? 'That current password isn’t right.'
      : r.error === 'unauthorized' ? 'Your session ended. Sign out and log in again.'
      : r.error === 'limit' ? 'Too many tries, wait a few minutes.'
      : r.error === 'unreachable' ? 'Can’t reach the server. Try again when you’re online.'
      : r.message || 'Couldn’t change it. Try again.');
  };
  return (
    <FormDialog id="pw" title="Change password" confirm={busy ? 'Saving…' : 'Change password'} busy={busy} error={err}
      body="Other devices are signed out; this one stays signed in." onCancel={() => onClose(false)} onSubmit={() => void submit()}>
      <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />
      <Field id="pw-old" label="Current password" error={tried ? oldProblem : null}>
        <PasswordInput id="pw-old" autoComplete="current-password" value={oldPw} disabled={busy} bad={tried && !!oldProblem}
          onChange={(e) => { setOld(e.target.value); setErr(null); }} />
      </Field>
      <Field id="pw-new" label="New password" error={tried ? newProblem : null} hint="At least 8 characters">
        <PasswordInput id="pw-new" autoComplete="new-password" value={newPw} disabled={busy} bad={tried && !!newProblem}
          onChange={(e) => { setNew(e.target.value); setErr(null); }} />
      </Field>
    </FormDialog>
  );
}

function DeleteMeDialog({ username, onClose }: { username: string; onClose: () => void }) {
  const engine = useEngine();
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    if (!pw) { setErr('Enter your password to confirm.'); return; }
    setBusy(true); setErr(null);
    const r = await authCall({ action: 'delete-me', password: pw }, engine.settings().token);
    if (r.ok) { await signOut(engine, { skipLogout: true }); return; }
    setBusy(false);
    setErr(r.error === 'forbidden' ? (/admin/i.test(r.message ?? '') ? 'The admin account can’t be deleted.' : 'That password isn’t right.')
      : r.error === 'unauthorized' ? 'Your session ended. Sign out and log in again.'
      : r.error === 'limit' ? 'Too many tries, wait a few minutes.'
      : r.error === 'unreachable' ? 'Can’t reach the server. Try again when you’re online.'
      : r.message || 'Couldn’t delete it. Try again.');
  };
  return (
    <FormDialog id="del" title="Delete your account?" danger confirm={busy ? 'Deleting…' : 'Delete account'} busy={busy} error={err}
      body={<>This removes <strong>{username}</strong> and all its progress from the server and this device, for good.</>}
      onCancel={onClose} onSubmit={() => void submit()}>
      <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />
      <Field id="del-pw" label="Your password">
        <PasswordInput id="del-pw" autoComplete="current-password" value={pw} disabled={busy} bad={!!err && !pw}
          onChange={(e) => { setPw(e.target.value); setErr(null); }} />
      </Field>
    </FormDialog>
  );
}
