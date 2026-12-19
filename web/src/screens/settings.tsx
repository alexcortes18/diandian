// 15 Settings: account (sign in / out), appearance (theme), study goal, reading support, audio, writing, AI guardrails,
// level test, sync, install, version.
import { useState, type ReactNode } from 'react';
import pkg from '../../package.json';
import type { ReadingMode, Theme } from '../engine/types';
import { THEMES } from '../engine/types';
import { signOut } from '../ui/auth';
import { Confirm, ProgressBar, Segmented, Switch, TopBar, useToast } from '../ui/components';
import { useEngine, useEngineVersion, useSettings } from '../ui/engine-context';
import { beep, setSoundsOn, soundsOn } from '../ui/fun';
import { Icon } from '../ui/icons';
import { timeAgo } from '../ui/format';
import { bandText, SKILL_NAME } from '../engine/cefr';
import { SKILL_ORDER } from './level';
import { useMedia, MAC } from '../ui/media';
import { navigate } from '../ui/router';
import { useApiStatus } from '../ui/status';
import { THEME_LABEL } from '../ui/theme';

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
  const api = useApiStatus(s.accessCode);
  const status = api.result;
  const [confirmOut, setConfirmOut] = useState(false);

  // sync
  const [syncing, setSyncing] = useState(false);
  const last = engine.lastSync();
  const syncNow = async () => {
    setSyncing(true);
    const r = await engine.sync();
    setSyncing(false);
    show(r.ok ? `Synced · ${r.pushed} sent, ${r.pulled} received` : r.error === 'offline' ? "You're offline" : r.error === 'unauthorized' ? 'Sign in first' : r.error === 'not-configured' ? 'Sync is not set up on the server yet' : 'Sync failed, will retry');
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
        {s.accessCode ? (
          <div className="r">
            <span>Signed in
              <span className="sub-note">
                {api.loading ? 'Checking…'
                  : !status ? 'Code saved on this device'
                  : status.ok ? <>Sync {status.data.configured.sync ? '✓' : '–'} · Speech {status.data.configured.speech ? '✓' : 'needs key'} · Talk {status.data.configured.talk ? '✓' : 'needs key'}</>
                  : status.status === 0 ? 'Offline · will check again later'
                  : status.error.code === 'unauthorized' ? <span className="bad-text">This code no longer works. Sign out, then sign in again.</span>
                  : "Can't reach the server right now"}
              </span>
            </span>
            <button type="button" className="text-btn press" onClick={() => setConfirmOut(true)}>Sign out</button>
          </div>
        ) : (
          <div className="r">
            <span>Not signed in<span className="sub-note">Sync, speaking scores and Talk need your access code.</span></span>
            <button type="button" className="text-btn accent press" onClick={() => void signOut(engine)}>Sign in</button>
          </div>
        )}
      </Group>

      <Group label="Appearance">
        <ThemePicker value={s.theme} onChange={(theme) => set({ theme })} />
      </Group>

      <Group label="Study">
        <label className="r"><span>Your name</span>
          <input className="name-in" defaultValue={s.name ?? ''} placeholder="Optional" aria-label="Your name" maxLength={40}
            autoComplete="given-name" onBlur={(e) => void set({ name: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
        </label>
        <Select label="Daily time" value={s.dailyMinutes} unit="min" options={[15, 20, 30, 45, 60, 90, 120]} onChange={(v) => set({ dailyMinutes: v })} />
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
          <small>{budget ? `$${budget.spentUsd.toFixed(2)} used this month${budget.blocked ? ' · Talk is paused until next month' : budget.warn ? ' · over 80%' : ''}` : s.accessCode ? 'Shown once the server answers' : 'Shown once you sign in'}</small>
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
            {last && !last.ok && <span className="sub-note">{last.error === 'offline' ? 'Offline' : last.error === 'unauthorized' ? 'Needs you to sign in' : last.error === 'not-configured' ? 'Not set up on the server yet' : 'Last try failed'}</span>}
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
      {confirmOut && (
        <Confirm title="Sign out on this device?" body="The access code is forgotten here. Your answers stay on this device and sync again after you sign back in."
          confirm="Sign out" onConfirm={() => { setConfirmOut(false); void signOut(engine); }} onCancel={() => setConfirmOut(false)} />
      )}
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
