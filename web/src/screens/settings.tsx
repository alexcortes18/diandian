// 15 Settings: study goal, reading support, audio, writing, AI guardrails, access code, sync, install, version.
import { useEffect, useState } from 'react';
import pkg from '../../package.json';
import type { ApiResult, ReadingMode, StatusResponse } from '../engine/types';
import { Button, ProgressBar, Segmented, Switch, TopBar, useToast } from '../ui/components';
import { useEngine, useEngineVersion, useSettings } from '../ui/engine-context';
import { Icon } from '../ui/icons';
import { timeAgo } from '../ui/format';
import { useMedia, MAC } from '../ui/media';
import { fetchStatus } from '../ui/status';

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

export function SettingsScreen() {
  const engine = useEngine();
  useEngineVersion();
  const s = useSettings();
  const mac = useMedia(MAC);
  const [toast, show] = useToast();
  const set = (p: Parameters<typeof engine.setSettings>[0]) => void engine.setSettings(p);

  // access code
  const [code, setCode] = useState(s.accessCode ?? '');
  const [status, setStatus] = useState<ApiResult<StatusResponse> | null>(null);
  const [checking, setChecking] = useState(false);
  const check = async (c = code.trim(), force = true) => {
    if (!c) { setStatus(null); return; }
    setChecking(true);
    const r = await fetchStatus(c, force);
    setChecking(false);
    setStatus(r);
    if ((r.ok || r.status === 0) && c !== s.accessCode) set({ accessCode: c });
  };
  useEffect(() => { if (s.accessCode) void check(s.accessCode, false); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // sync
  const [syncing, setSyncing] = useState(false);
  const last = engine.lastSync();
  const syncNow = async () => {
    setSyncing(true);
    const r = await engine.sync();
    setSyncing(false);
    show(r.ok ? `Synced · ${r.pushed} sent, ${r.pulled} received` : r.error === 'offline' ? "You're offline" : r.error === 'unauthorized' ? 'Add a working access code first' : r.error === 'not-configured' ? 'Sync is not set up on the server yet' : 'Sync failed, will retry');
  };

  const data = status?.ok ? status.data : null;
  const budget = data?.budget;
  const standalone = typeof window !== 'undefined' && (window.matchMedia?.('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true);

  return (
    <section className="sub">
      <TopBar title="Settings" fallback="#/today" back={mac ? 'none' : 'back'} right={<span className="spacer" />} />

      <div className="grp"><div className="label">Study</div>
        <label className="r"><span>Your name</span>
          <input className="name-in" defaultValue={s.name ?? ''} placeholder="Optional" aria-label="Your name" maxLength={40}
            autoComplete="given-name" onBlur={(e) => void set({ name: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
        </label>
        <Select label="Daily time" value={s.dailyMinutes} unit="min" options={[15, 20, 30, 45, 60, 90, 120]} onChange={(v) => set({ dailyMinutes: v })} />
        <Select label="New words per day" value={s.newPerDay} options={[0, 5, 10, 15, 20, 25, 30, 40]} onChange={(v) => set({ newPerDay: v })} />
      </div>

      <div className="grp"><div className="label">Reading</div>
        <div className="r">Support
          <Segmented<ReadingMode> label="Reading support" value={s.readingMode} onChange={(v) => set({ readingMode: v })}
            options={[{ value: 'auto', label: 'Auto' }, { value: 'pinyin', label: 'Pinyin' }, { value: 'hanzi', label: 'Hanzi' }]} />
        </div>
        <div className="r"><span>Zhuyin<span className="sub-note">Instead of pinyin, ㄅㄆㄇ</span></span>
          <Switch label="Zhuyin instead of pinyin" checked={s.script === 'zhuyin'} onChange={(v) => set({ script: v ? 'zhuyin' : 'pinyin' })} />
        </div>
      </div>

      <div className="grp"><div className="label">Audio and writing</div>
        <div className="r">Audio speed
          <Segmented<1 | 0.8> label="Audio speed" value={s.audioRate} onChange={(v) => set({ audioRate: v })}
            options={[{ value: 0.8, label: '0.8×' }, { value: 1, label: '1×' }]} />
        </div>
        <div className="r"><span>Writing practice<span className="sub-note">Stroke order arrives in the next update</span></span>
          <Switch label="Writing practice" checked={s.writing} onChange={(v) => set({ writing: v })} />
        </div>
      </div>

      <div className="grp"><div className="label">AI</div>
        <div className="r"><span>AI conversation<span className="sub-note">Only used in Talk</span></span>
          <Switch label="AI conversation" checked={s.aiEnabled} onChange={(v) => set({ aiEnabled: v })} />
        </div>
        <div className="r">Model<span className="v">Claude Haiku 5.5 · Azure</span></div>
        <div className="bud">
          <div className="l">Monthly budget<span>${(budget?.capUsd ?? 2).toFixed(2)}</span></div>
          <ProgressBar value={budget ? budget.spentUsd / budget.capUsd : 0} label="Budget used" />
          <small>{budget ? `$${budget.spentUsd.toFixed(2)} used this month${budget.blocked ? ' · Talk is paused until next month' : budget.warn ? ' · over 80%' : ''}` : 'Shown once the access code is checked'}</small>
        </div>
        <div className="r">Max messages per chat<span className="v">40</span></div>
      </div>

      <div className="grp"><div className="label">Access code</div>
        <div className="r col">
          <div className="code-row">
            <input type="password" value={code} placeholder="Your access code" aria-label="Access code" autoComplete="off"
              autoCapitalize="off" autoCorrect="off" spellCheck={false}
              onChange={(e) => { setCode(e.target.value); setStatus(null); }} onKeyDown={(e) => e.key === 'Enter' && void check()} />
            <Button variant="soft" busy={checking} onClick={() => void check()}>Check</Button>
          </div>
          <div className="status-line" aria-live="polite">
            {!status && !checking && (s.accessCode ? 'Saved on this device only.' : 'Needed for sync, speaking scores and Talk.')}
            {checking && 'Checking…'}
            {status && !checking && (status.ok
              ? <>
                  <span className="ok">Works</span> ·
                  <span>Sync {data!.configured.sync ? '✓' : '–'}</span> ·
                  <span>Speech {data!.configured.speech ? '✓' : 'needs key'}</span> ·
                  <span>Talk {data!.configured.talk ? '✓' : 'needs key'}</span>
                </>
              : status.status === 0
                ? <span>Offline · saved, will check later</span>
                : <span className="bad">{status.error.code === 'unauthorized' ? "That code didn't work" : status.error.message}</span>)}
          </div>
        </div>
      </div>

      <div className="grp"><div className="label">Sync</div>
        <div className="r">
          <span>{last?.at ? `Last synced ${timeAgo(last.at)}` : 'Not synced yet'}
            {last && !last.ok && <span className="sub-note">{last.error === 'offline' ? 'Offline' : last.error === 'unauthorized' ? 'Needs a working access code' : last.error === 'not-configured' ? 'Not set up on the server yet' : 'Last try failed'}</span>}
          </span>
          <button type="button" className="text-btn accent press" onClick={() => void syncNow()} disabled={syncing} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Icon name="sync" size={16} />{syncing ? 'Syncing…' : 'Sync now'}
          </button>
        </div>
      </div>

      {!standalone && (
        <div className="grp"><div className="label">Install</div>
          <div className="install">
            <b>iPhone:</b> open in Safari, tap Share, then <b>Add to Home Screen</b>.<br />
            <b>Mac:</b> in Safari choose File → <b>Add to Dock</b> (Chrome: Install app in the address bar).
          </div>
        </div>
      )}

      <div className="grp"><div className="label">Placement</div>
        <div className="r"><span className="faint">Find my level</span><span className="v">Next update</span></div>
      </div>

      <div className="grp" style={{ marginBottom: 24 }}><div className="label">About</div>
        <div className="r">Version<span className="v num">{pkg.version}{data ? ` · server ${data.version.slice(0, 7)}` : ''}</span></div>
        <div className="r">Content<span className="v num">{engine.manifest.version} · {engine.manifest.counts.words.toLocaleString('en-US')} words</span></div>
      </div>
      {toast}
    </section>
  );
}
