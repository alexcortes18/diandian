// #/admin (CONTRACTS §12, admin only, not in the nav): every account, newest first, with created, last seen,
// events and the Admin / Talk & Speaking chips. Per user: "Allow Talk & Speaking", Reset password, Delete (confirm by
// typing the username; the admin row has no delete).
// §13 People waiting for approval come first, in their own list, with Approve and Reject (= delete, after a confirm).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AdminUser } from '../engine/types';
import { adminCall, endSession, passwordProblem } from '../ui/auth';
import { Button, Switch, TopBar, useToast } from '../ui/components';
import { useEngine, useSettings } from '../ui/engine-context';
import { Field, FormDialog, PasswordInput, TextInput } from '../ui/fields';
import { Icon } from '../ui/icons';
import { MAC, useMedia } from '../ui/media';
import { navigate } from '../ui/router';
import { clearStatusCache } from '../ui/status';
import './account.css';

type Load =
  | { s: 'loading' }
  | { s: 'ok'; users: AdminUser[] }
  | { s: 'forbidden' }
  | { s: 'error'; offline: boolean; message: string };

const fmt = (n: number) => n.toLocaleString('en-US');

/** "just now", "12 min ago", "3 h ago", "yesterday", "5 days ago", then the date. */
export function relTime(ts: number | null, now = Date.now()): string {
  if (ts == null) return 'never';
  const s = Math.round((now - ts) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d <= 1) return 'yesterday';
  if (d < 30) return `${d} days ago`;
  return dateText(ts);
}
/** "Dec 3" this year, "Dec 3, 2025" before. */
const dateText = (ts: number) => {
  const d = new Date(ts);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) });
};

export function AdminScreen() {
  const engine = useEngine();
  const s = useSettings();
  const mac = useMedia(MAC);
  const [toast, show] = useToast();
  const [load, setLoad] = useState<Load>({ s: 'loading' });
  const [busyIds, setBusyIds] = useState<Set<string>>(new Set());
  const [reset, setReset] = useState<AdminUser | null>(null);
  const [del, setDel] = useState<AdminUser | null>(null);
  const [reject, setReject] = useState<AdminUser | null>(null);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const token = s.token;

  const fetchUsers = useCallback(async (quiet = false) => {
    if (!quiet) setLoad({ s: 'loading' });
    const r = await adminCall({ action: 'list' }, token);
    if (!live.current) return;
    if (r.ok) { setLoad({ s: 'ok', users: sortUsers(r.data.users ?? []) }); return; }
    if (r.error === 'unauthorized') { void endSession(engine); return; }
    if (r.error === 'forbidden') { setLoad({ s: 'forbidden' }); return; }
    setLoad({ s: 'error', offline: r.error === 'unreachable', message: r.message });
  }, [token, engine]);
  useEffect(() => { void fetchUsers(); }, [fetchUsers]);

  const patchUser = (id: string, p: Partial<AdminUser> | null) => setLoad((l) => l.s !== 'ok' ? l : {
    s: 'ok', users: p === null ? l.users.filter((u) => u.id !== id) : l.users.map((u) => (u.id === id ? { ...u, ...p } : u)),
  });
  const busy = (id: string, on: boolean) => setBusyIds((b) => { const n = new Set(b); if (on) n.add(id); else n.delete(id); return n; });

  /** Common failure handling for actions; returns a message to show, or null when handled. */
  const failText = (r: { error: string; message: string }) => {
    if (r.error === 'unauthorized') { void endSession(engine); return null; }
    if (r.error === 'forbidden') return r.message || 'Admins only.';
    if (r.error === 'unreachable') return 'Can’t reach the server. Try again when you’re online.';
    if (r.error === 'limit') return 'Too many tries, wait a few minutes.';
    return r.message || 'That didn’t work. Try again.';
  };

  const setAi = async (u: AdminUser, ai: boolean) => {
    busy(u.id, true);
    patchUser(u.id, { ai }); // optimistic
    const r = await adminCall({ action: 'set-ai', userId: u.id, ai }, token);
    if (!live.current) return;
    busy(u.id, false);
    if (r.ok) {
      show(ai ? `Talk & Speaking on for ${u.username}` : `Talk & Speaking off for ${u.username}`);
      if (u.id === s.account?.id) clearStatusCache();
    } else {
      patchUser(u.id, { ai: !ai });
      const t = failText(r);
      if (t) show(t);
    }
  };

  const approve = async (u: AdminUser) => {
    busy(u.id, true);
    const r = await adminCall({ action: 'approve', userId: u.id }, token);
    if (!live.current) return;
    busy(u.id, false);
    if (r.ok) {
      patchUser(u.id, { status: 'active' });
      clearStatusCache(); // the pending count in Settings
      show(`${u.username} is approved · their practice syncs now`);
    } else {
      const t = failText(r);
      if (t) show(t);
    }
  };

  const users = load.s === 'ok' ? load.users : [];
  const waiting = users.filter((u) => u.status === 'pending');
  const accounts = users.filter((u) => u.status !== 'pending');
  const withAi = users.filter((u) => u.ai).length;

  return (
    <section className="sub admin">
      <TopBar title="Users" fallback="#/settings" onBack={() => navigate('#/settings')}
        right={load.s === 'ok'
          ? <button type="button" className="icon-btn right press" aria-label="Refresh" onClick={() => void fetchUsers(true)}><Icon name="sync" size={20} /></button>
          : <span className="spacer" />} />
      <div className="adm">
        {load.s === 'loading' && (
          <div className="adm-list" aria-busy="true" aria-label="Loading users">
            {[0, 1, 2].map((i) => <div key={i} className="au skel"><i /><i /><i /></div>)}
          </div>
        )}

        {load.s === 'forbidden' && (
          <div className="adm-empty" role="status">
            <span className="adm-ic"><Icon name="shield" size={26} /></span>
            <b>Admins only</b>
            <p>This page manages every account. Only the admin can open it.</p>
            <Button variant="soft" onClick={() => navigate('#/settings')}>Back to Settings</Button>
          </div>
        )}

        {load.s === 'error' && (
          <div className="adm-empty" role="alert">
            <span className="adm-ic"><Icon name={load.offline ? 'wifiOff' : 'users'} size={26} /></span>
            <b>{load.offline ? 'Can’t reach the server' : 'Couldn’t load the users'}</b>
            <p>{load.offline ? 'The list needs a connection. Try again when you’re online.' : load.message || 'Something went wrong on the server.'}</p>
            <Button onClick={() => void fetchUsers()}>Try again</Button>
          </div>
        )}

        {load.s === 'ok' && users.length === 0 && (
          <div className="adm-empty" role="status">
            <span className="adm-ic"><Icon name="users" size={26} /></span>
            <b>No users yet</b>
            <p>Accounts appear here as people sign up.</p>
          </div>
        )}

        {load.s === 'ok' && users.length > 0 && (
          <>
            <p className="adm-sum">
              <b className="num">{fmt(users.length)}</b> account{users.length === 1 ? '' : 's'}
              {waiting.length > 0 && <> · <b className="num">{fmt(waiting.length)}</b> waiting</>}
              {' · '}<b className="num">{fmt(withAi)}</b> with Talk &amp; Speaking
            </p>
            {waiting.length > 0 && (
              <>
                <h2 className="adm-h">Waiting for approval</h2>
                <ul className="adm-list adm-wait" aria-label="Waiting for approval">
                  {waiting.map((u) => (
                    <PendingRow key={u.id} u={u} busy={busyIds.has(u.id)} onApprove={() => void approve(u)} onReject={() => setReject(u)} />
                  ))}
                </ul>
                {accounts.length > 0 && <h2 className="adm-h">Accounts</h2>}
              </>
            )}
            {accounts.length > 0 && (
              <ul className="adm-list" aria-label="Users, newest first">
                {accounts.map((u) => (
                  <UserRow key={u.id} u={u} me={u.id === s.account?.id} busy={busyIds.has(u.id)} wide={mac}
                    onAi={(v) => void setAi(u, v)} onReset={() => setReset(u)} onDelete={() => setDel(u)} />
                ))}
              </ul>
            )}
          </>
        )}
      </div>
      {reset && (
        <ResetDialog user={reset} token={token} onFail={failText}
          onClose={(done) => { setReset(null); if (done) show(`New password set for ${reset.username} · their devices were signed out`); }} />
      )}
      {del && (
        <DeleteDialog user={del} token={token} onFail={failText}
          onClose={(done) => { setDel(null); if (done) { patchUser(del.id, null); show(`${del.username} was deleted`); } }} />
      )}
      {reject && (
        <RejectDialog user={reject} token={token} onFail={failText}
          onClose={(done) => { setReject(null); if (done) { patchUser(reject.id, null); clearStatusCache(); show(`${reject.username} was rejected`); } }} />
      )}
      {toast}
    </section>
  );
}

/** Newest first (the server already sorts; sorting again keeps the page right if it doesn't). */
function sortUsers(list: AdminUser[]): AdminUser[] {
  return list.slice().sort((a, b) => b.created - a.created);
}

function UserRow({ u, me, busy, onAi, onReset, onDelete }: {
  u: AdminUser; me: boolean; busy: boolean; wide: boolean; onAi: (v: boolean) => void; onReset: () => void; onDelete: () => void;
}) {
  return (
    <li className="au" aria-label={u.username}>
      <div className="au-top">
        <span className="acct-av" aria-hidden="true">{[...u.username][0]?.toUpperCase()}</span>
        <div className="au-id">
          <div className="au-name">
            <b>{u.username}</b>
            {me && <span className="au-you">you</span>}
            {u.admin && <span className="chip-mini admin">Admin</span>}
            {u.ai && <span className="chip-mini ai">Talk &amp; Speaking</span>}
          </div>
          <div className="au-seen">Last seen {relTime(u.lastSeen)}</div>
          <div className="au-meta">
            <span>Joined {dateText(u.created)}</span>
            <span><b className="num">{fmt(u.events)}</b> event{u.events === 1 ? '' : 's'}</span>
          </div>
        </div>
      </div>
      <div className="au-ctl">
        <label className="au-ai">
          <Switch label={`Allow Talk & Speaking for ${u.username}`} checked={u.ai} disabled={busy || u.admin} onChange={onAi} />
          <span>Allow Talk &amp; Speaking{u.admin && <small>Always on for the admin</small>}</span>
        </label>
        <div className="au-btns">
          {/* your own password: Settings → Change password (the server refuses a self reset) */}
          {!me && (
            <button type="button" className="au-btn press" onClick={onReset} aria-label={`Reset password for ${u.username}`}>
              <Icon name="key" size={16} />Reset password
            </button>
          )}
          {!u.admin && (
            <button type="button" className="au-btn danger press" onClick={onDelete} aria-label={`Delete ${u.username}`}>
              <Icon name="trash" size={16} />Delete
            </button>
          )}
        </div>
      </div>
    </li>
  );
}

/** §13 Someone waiting for approval: when they joined, and Approve / Reject. */
function PendingRow({ u, busy, onApprove, onReject }: { u: AdminUser; busy: boolean; onApprove: () => void; onReject: () => void }) {
  return (
    <li className="au pending" aria-label={u.username}>
      <div className="au-top">
        <span className="acct-av" aria-hidden="true">{[...u.username][0]?.toUpperCase()}</span>
        <div className="au-id">
          <div className="au-name">
            <b>{u.username}</b>
            <span className="chip-mini pending">Waiting</span>
          </div>
          <div className="au-seen">Signed up {relTime(u.created)}</div>
          <div className="au-meta">
            <span>Last seen {relTime(u.lastSeen)}</span>
          </div>
        </div>
      </div>
      <div className="au-ctl">
        <div className="au-btns wide">
          <button type="button" className="au-btn danger press" onClick={onReject} disabled={busy} aria-label={`Reject ${u.username}`}>
            <Icon name="close" size={16} />Reject
          </button>
          <button type="button" className="au-btn approve press" onClick={onApprove} disabled={busy} aria-label={`Approve ${u.username}`}>
            <Icon name="check" size={16} />{busy ? 'Approving…' : 'Approve'}
          </button>
        </div>
      </div>
    </li>
  );
}

type FailFn = (r: { error: string; message: string }) => string | null;

/** §13 Reject = delete the pending account (a plain confirm: there is no synced progress to lose). */
function RejectDialog({ user, token, onFail, onClose }: { user: AdminUser; token: string | null; onFail: FailFn; onClose: (done: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true); setErr(null);
    const r = await adminCall({ action: 'delete', userId: user.id }, token);
    setBusy(false);
    if (r.ok) onClose(true);
    else { const t = onFail(r); if (t) setErr(t); else onClose(false); }
  };
  return (
    <FormDialog id="rj" title={`Reject ${user.username}?`} danger confirm={busy ? 'Rejecting…' : 'Reject'} busy={busy} error={err}
      body="Their account is deleted. Anything they practised stays only on their own device."
      onCancel={() => onClose(false)} onSubmit={() => void submit()} />
  );
}

function ResetDialog({ user, token, onFail, onClose }: { user: AdminUser; token: string | null; onFail: FailFn; onClose: (done: boolean) => void }) {
  const [pw, setPw] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const problem = passwordProblem(pw);
  const submit = async () => {
    setTried(true);
    if (problem) return;
    setBusy(true); setErr(null);
    const r = await adminCall({ action: 'reset-password', userId: user.id, password: pw }, token);
    setBusy(false);
    if (r.ok) onClose(true);
    else { const t = onFail(r); if (t) setErr(t); else onClose(false); }
  };
  return (
    <FormDialog id="rp" title={`Reset password for ${user.username}`} confirm={busy ? 'Saving…' : 'Set password'} busy={busy} error={err}
      body="Tell them the new password. Their devices are signed out." onCancel={() => onClose(false)} onSubmit={() => void submit()}>
      <Field id="rp-pw" label="New password" hint="At least 8 characters" error={tried ? problem : null}>
        <PasswordInput id="rp-pw" autoComplete="new-password" value={pw} disabled={busy} bad={tried && !!problem}
          onChange={(e) => { setPw(e.target.value); setErr(null); }} />
      </Field>
    </FormDialog>
  );
}

function DeleteDialog({ user, token, onFail, onClose }: { user: AdminUser; token: string | null; onFail: FailFn; onClose: (done: boolean) => void }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const match = typed.trim().toLowerCase() === user.username;
  const submit = async () => {
    if (!match) return;
    setBusy(true); setErr(null);
    const r = await adminCall({ action: 'delete', userId: user.id }, token);
    setBusy(false);
    if (r.ok) onClose(true);
    else { const t = onFail(r); if (t) setErr(t); else onClose(false); }
  };
  return (
    <FormDialog id="du" title={`Delete ${user.username}?`} danger confirm={busy ? 'Deleting…' : 'Delete'} busy={busy} disabled={!match} error={err}
      body={<>Their account, sessions and all {fmt(user.events)} synced events are removed for good. Type <strong>{user.username}</strong> to confirm.</>}
      onCancel={() => onClose(false)} onSubmit={() => void submit()}>
      <Field id="du-name" label="Username">
        <TextInput id="du-name" value={typed} placeholder={user.username} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
          disabled={busy} onChange={(e) => { setTyped(e.target.value); setErr(null); }} />
      </Field>
    </FormDialog>
  );
}
