// @vitest-environment jsdom
// §12 #/admin: users newest first with chips and stats; Allow Talk & Speaking, Reset password, Delete (type the
// username; none on the admin row); loading / empty / error / 403 "Admins only" states. Fetch is stubbed.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminUser } from '../engine/types';
import { EngineProvider } from '../ui/engine-context';
import { createMockEngine } from '../ui/mock-engine';
import { ALEX, stubApi, type ApiCall, type ApiReply } from '../ui/testing';
import { AdminScreen, relTime } from './admin';

beforeEach(() => { localStorage.clear(); window.history.replaceState(null, '', '/#/admin'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const click = async (el: HTMLElement) => { await act(async () => { fireEvent.click(el); }); await flush(); };
const NOW = Date.now(), H = 3_600_000, D = 24 * H;
const USERS: AdminUser[] = [
  { ...ALEX, status: 'active', created: NOW - 40 * D, lastSeen: NOW - 5 * 60_000, events: 18_342 },
  { id: 'u3', username: 'sam_k', admin: false, ai: false, status: 'active', created: NOW - 2 * D, lastSeen: null, events: 48 },
  { id: 'u2', username: 'mei', admin: false, ai: true, status: 'active', created: NOW - 10 * D, lastSeen: NOW - 3 * D, events: 2_410 },
];

async function open(handler: (c: ApiCall) => ApiReply = () => [200, { users: USERS }], account = ALEX) {
  const api = stubApi(handler);
  const engine = createMockEngine({ latency: 0, persist: false });
  await engine.setSettings({ onboarded: true, token: 'tok-alex', account });
  render(<EngineProvider engine={engine}><AdminScreen /></EngineProvider>);
  await flush(); await flush();
  return { api, engine };
}
const rows = () => within(screen.getByRole('list', { name: 'Users, newest first' })).getAllByRole('listitem');
const row = (name: string) => within(screen.getByRole('listitem', { name }));

describe('#/admin (§12)', () => {
  it('lists users newest first with chips, created, last seen and events; the admin row has no Delete', async () => {
    const { api } = await open();
    expect(api.of('/api/admin')[0]).toMatchObject({ body: { action: 'list' }, auth: 'Bearer tok-alex' });
    expect(rows().map((r) => r.getAttribute('aria-label'))).toEqual(['sam_k', 'mei', 'alex']);
    expect(document.querySelector('.adm-sum')!.textContent).toBe('3 accounts · 2 with Talk & Speaking');
    const alex = row('alex');
    expect(alex.getByText('Admin')).toBeTruthy();
    expect(alex.getByText('Talk & Speaking')).toBeTruthy();
    expect(alex.getByText('Last seen 5 min ago')).toBeTruthy();
    expect(alex.getByText('18,342').parentElement!.textContent).toBe('18,342 events');
    expect(alex.queryByRole('button', { name: /^Delete/ })).toBeNull();
    expect(alex.getByRole('switch').hasAttribute('disabled')).toBe(true); // always on for the admin
    expect(row('sam_k').getByText('Last seen never')).toBeTruthy();
    expect(row('sam_k').queryByText('Admin')).toBeNull();
    expect(row('mei').getByText('Last seen 3 days ago')).toBeTruthy();
    expect(row('sam_k').getByRole('button', { name: 'Delete sam_k' })).toBeTruthy();
  });

  it('Allow Talk & Speaking: sends set-ai and updates the row (rolls back on failure)', async () => {
    let fail = false;
    const { api } = await open((c) => c.body.action === 'list' ? [200, { users: USERS }] : fail ? [500, {}] : [200, { ok: true }]);
    const sw = row('sam_k').getByRole('switch', { name: 'Allow Talk & Speaking for sam_k' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    await click(sw);
    expect(api.of('/api/admin').at(-1)!.body).toEqual({ action: 'set-ai', userId: 'u3', ai: true });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(row('sam_k').getByText('Talk & Speaking')).toBeTruthy();
    expect(screen.getByText('Talk & Speaking on for sam_k')).toBeTruthy();
    fail = true;
    await click(sw);
    expect(api.of('/api/admin').at(-1)!.body).toEqual({ action: 'set-ai', userId: 'u3', ai: false });
    expect(sw.getAttribute('aria-checked')).toBe('true'); // rolled back
  });

  it('Reset password: at least 8 characters, then reset-password', async () => {
    const { api } = await open((c) => c.body.action === 'list' ? [200, { users: USERS }] : [200, { ok: true }]);
    await click(row('mei').getByRole('button', { name: 'Reset password for mei' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Reset password for mei' }));
    fireEvent.change(dialog.getByLabelText('New password'), { target: { value: 'short' } });
    await click(dialog.getByRole('button', { name: 'Set password' }));
    expect(dialog.getByText('At least 8 characters.')).toBeTruthy();
    expect(api.of('/api/admin')).toHaveLength(1);
    fireEvent.change(dialog.getByLabelText('New password'), { target: { value: 'fresh-start-1' } });
    await click(dialog.getByRole('button', { name: 'Set password' }));
    expect(api.of('/api/admin').at(-1)!.body).toEqual({ action: 'reset-password', userId: 'u2', password: 'fresh-start-1' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/New password set for mei/)).toBeTruthy();
  });

  it('Delete: only after typing the username; the row goes away', async () => {
    const { api } = await open((c) => c.body.action === 'list' ? [200, { users: USERS }] : [200, { ok: true }]);
    await click(row('sam_k').getByRole('button', { name: 'Delete sam_k' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Delete sam_k?' }));
    const del = dialog.getByRole('button', { name: 'Delete' }) as HTMLButtonElement;
    expect(del.disabled).toBe(true);
    fireEvent.change(dialog.getByLabelText('Username'), { target: { value: 'sam' } });
    expect(del.disabled).toBe(true);
    fireEvent.change(dialog.getByLabelText('Username'), { target: { value: 'sam_k' } });
    expect(del.disabled).toBe(false);
    await click(del);
    expect(api.of('/api/admin').at(-1)!.body).toEqual({ action: 'delete', userId: 'u3' });
    expect(rows().map((r) => r.getAttribute('aria-label'))).toEqual(['mei', 'alex']);
    expect(screen.getByText('sam_k was deleted')).toBeTruthy();
  });

  it('403 → "Admins only" with a way back to Settings', async () => {
    await open(() => [403, { error: { code: 'forbidden', message: 'Admins only' } }]);
    expect(screen.getByText('Admins only')).toBeTruthy();
    expect(screen.queryByRole('list')).toBeNull();
    await click(screen.getByRole('button', { name: 'Back to Settings' }));
    expect(window.location.hash).toBe('#/settings');
  });

  it('loading, empty and error states; Try again reloads', async () => {
    let reply: ApiReply = 'down';
    stubApi(() => reply);
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.setSettings({ onboarded: true, token: 'tok-alex', account: ALEX });
    render(<EngineProvider engine={engine}><AdminScreen /></EngineProvider>);
    expect(screen.getByLabelText('Loading users').getAttribute('aria-busy')).toBe('true');
    await flush(); await flush();
    expect(screen.getByText('Can’t reach the server')).toBeTruthy();
    reply = [200, { users: [] }];
    await click(screen.getByRole('button', { name: 'Try again' }));
    await flush();
    expect(screen.getByText('No users yet')).toBeTruthy();
  });

  it('a 401 ends the session (token forgotten, local data kept)', async () => {
    const { engine } = await open(() => [401, { error: { code: 'unauthorized', message: 'Session ended' } }]);
    expect(engine.settings()).toMatchObject({ token: null, account: ALEX });
  });

  it('relative times', () => {
    const now = 1_000_000_000_000;
    expect(relTime(null, now)).toBe('never');
    expect(relTime(now - 10_000, now)).toBe('just now');
    expect(relTime(now - 12 * 60_000, now)).toBe('12 min ago');
    expect(relTime(now - 3 * H, now)).toBe('3 h ago');
    expect(relTime(now - 30 * H, now)).toBe('yesterday');
    expect(relTime(now - 5 * D, now)).toBe('5 days ago');
  });
});

describe('#/admin waiting for approval (§13)', () => {
  const PAT: AdminUser = { id: 'u7', username: 'pat', admin: false, ai: false, status: 'pending', created: NOW - 2 * H, lastSeen: NOW - 2 * H, events: 0 };
  const LEE: AdminUser = { id: 'u8', username: 'lee', admin: false, ai: false, status: 'pending', created: NOW - 30 * 60_000, lastSeen: null, events: 0 };
  const ALL = [LEE, PAT, ...USERS];
  const waitList = () => within(screen.getByRole('list', { name: 'Waiting for approval' })).getAllByRole('listitem');

  it('pending people come first, in their own list, with Approve / Reject and no Talk & Speaking switch', async () => {
    await open(() => [200, { users: ALL }]);
    expect(waitList().map((r) => r.getAttribute('aria-label'))).toEqual(['lee', 'pat']);
    expect(rows().map((r) => r.getAttribute('aria-label'))).toEqual(['sam_k', 'mei', 'alex']);
    expect(document.querySelector('.adm-sum')!.textContent).toBe('5 accounts · 2 waiting · 2 with Talk & Speaking');
    const pat = row('pat');
    expect(pat.getByText('Waiting')).toBeTruthy();
    expect(pat.getByText('Signed up 2 h ago')).toBeTruthy();
    expect(pat.getByRole('button', { name: 'Approve pat' })).toBeTruthy();
    expect(pat.getByRole('button', { name: 'Reject pat' })).toBeTruthy();
    expect(pat.queryByRole('switch')).toBeNull();
  });

  it('Approve: sends approve; the person moves to the accounts list', async () => {
    const { api } = await open((c) => c.body.action === 'list' ? [200, { users: ALL }] : [200, { ok: true }]);
    await click(row('pat').getByRole('button', { name: 'Approve pat' }));
    expect(api.of('/api/admin').at(-1)!.body).toEqual({ action: 'approve', userId: 'u7' });
    expect(waitList().map((r) => r.getAttribute('aria-label'))).toEqual(['lee']);
    expect(rows().map((r) => r.getAttribute('aria-label'))).toEqual(['pat', 'sam_k', 'mei', 'alex']);
    expect(screen.getByText('pat is approved · their practice syncs now')).toBeTruthy();
    expect(row('pat').getByRole('switch', { name: 'Allow Talk & Speaking for pat' })).toBeTruthy();
  });

  it('Reject: a confirm, then delete; the person is gone (Cancel keeps them)', async () => {
    const { api } = await open((c) => c.body.action === 'list' ? [200, { users: ALL }] : [200, { ok: true }]);
    await click(row('lee').getByRole('button', { name: 'Reject lee' }));
    let dialog = within(screen.getByRole('dialog', { name: 'Reject lee?' }));
    await click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(api.of('/api/admin')).toHaveLength(1);
    await click(row('lee').getByRole('button', { name: 'Reject lee' }));
    dialog = within(screen.getByRole('dialog', { name: 'Reject lee?' }));
    expect(dialog.getByText(/Their account is deleted/)).toBeTruthy();
    await click(dialog.getByRole('button', { name: 'Reject' }));
    expect(api.of('/api/admin').at(-1)!.body).toEqual({ action: 'delete', userId: 'u8' });
    expect(waitList().map((r) => r.getAttribute('aria-label'))).toEqual(['pat']);
    expect(screen.getByText('lee was rejected')).toBeTruthy();
  });

  it('a failed approve keeps them waiting and says why', async () => {
    await open((c) => c.body.action === 'list' ? [200, { users: ALL }] : 'down');
    await click(row('pat').getByRole('button', { name: 'Approve pat' }));
    expect(waitList().map((r) => r.getAttribute('aria-label'))).toEqual(['lee', 'pat']);
    expect(screen.getByText('Can’t reach the server. Try again when you’re online.')).toBeTruthy();
  });
});
