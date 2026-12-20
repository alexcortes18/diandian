// @vitest-environment jsdom
// §13 Sign-up approval on the client: the "Waiting for approval" note (Home, Settings → Account), the admin's
// pending badge on Users, the sign-up mode control and "Notify me about new sign-ups" (push driver faked).
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account, AdminStatus, ApiResult, Engine, PushSubscriptionData, StatusResponse } from '../engine/types';
import { EngineProvider } from '../ui/engine-context';
import { createMockEngine } from '../ui/mock-engine';
import { browserPush, pushDriver } from '../ui/push';
import { WordBubbleProvider } from '../ui/ruby';
import { clearStatusCache } from '../ui/status';
import { ALEX, MEI, okStatus, stubApi, type ApiCall, type ApiReply } from '../ui/testing';
import { getStatus } from '../ui/voice';
import { SettingsScreen } from './settings';
import { TodayScreen } from './today';

vi.mock('../ui/voice', async (orig) => ({ ...(await orig<typeof import('../ui/voice')>()), getStatus: vi.fn(), play: vi.fn(async () => undefined), stopAudio: vi.fn(), speakText: vi.fn() }));

const PAT: Account = { id: 'u9', username: 'pat', admin: false, ai: false, status: 'pending' };
const KEY = 'BAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc'; // fake, 65 bytes
const SUB: PushSubscriptionData = { endpoint: 'https://web.push.apple.com/abc', expirationTime: null, keys: { p256dh: 'p', auth: 'a' } };

beforeEach(() => {
  localStorage.clear();
  clearStatusCache();
  window.history.replaceState(null, '', '/#/settings');
  window.scrollTo = () => undefined;
  Element.prototype.scrollTo = function () { /* jsdom has no layout */ };
  Object.assign(pushDriver, browserPush);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); Object.assign(pushDriver, browserPush); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const click = async (el: HTMLElement) => { await act(async () => { fireEvent.click(el); }); await flush(); await flush(); };

function adminStatus(admin: Partial<AdminStatus> = {}): ApiResult<StatusResponse> {
  const base = okStatus(ALEX) as Extract<ApiResult<StatusResponse>, { ok: true }>;
  return { ok: true, data: { ...base.data, admin: { pendingCount: 0, signupMode: 'approval', push: { publicKey: KEY, devices: 0 }, ...admin } } };
}

async function signedIn(account: Account, ui: ReactNode, status: ApiResult<StatusResponse> = okStatus(account), engine: Engine = createMockEngine({ latency: 0, persist: false })) {
  vi.mocked(getStatus).mockImplementation(async () => status);
  await engine.setSettings({ onboarded: true, token: `tok-${account.username}`, account });
  render(<EngineProvider engine={engine}><WordBubbleProvider>{ui}</WordBubbleProvider></EngineProvider>);
  await flush(); await flush(); await flush();
  return engine;
}
const group = (label: string) => within(screen.getByText(label, { selector: '.label' }).closest('.grp') as HTMLElement);

describe('waiting for approval (§13)', () => {
  it('Home shows a calm note for a pending account, and none once it is active', async () => {
    const engine = await signedIn(PAT, <TodayScreen />);
    await flush();
    const note = screen.getByText('Waiting for approval').closest('[role=status]')!;
    expect(note.textContent).toBe('Waiting for approval — your practice is saved on this device and uploads once you’re approved.');
    await act(async () => { await engine.setSettings({ account: { ...PAT, status: 'active' } }); });
    expect(screen.queryByText('Waiting for approval')).toBeNull();
  });

  it('Home: no note for an active account or offline mode', async () => {
    await signedIn(MEI, <TodayScreen />);
    await flush();
    expect(screen.queryByText('Waiting for approval')).toBeNull();
  });

  it('Settings → Account: the note, and sync says it uploads once approved', async () => {
    const engine = await signedIn(PAT, <SettingsScreen />);
    const box = group('Account');
    expect(box.getByText('Waiting for approval').closest('[role=status]')!.textContent).toMatch(/your practice is saved on this device/);
    expect(box.getByText(/Signed in as/).textContent).toBe('Signed in as pat');
    expect(screen.queryByText('Sign-ups')).toBeNull(); // admin only
    await click(screen.getByRole('button', { name: /Sync now/ }));
    expect(screen.getByText('Waiting for approval · your answers stay on this device')).toBeTruthy();
    expect(engine.lastSync()).toMatchObject({ error: 'pending' });
    expect(group('Sync').getByText('Uploads once you’re approved')).toBeTruthy();
  });

  it('a fresher status (approved) replaces the stored account', async () => {
    const engine = await signedIn(PAT, <SettingsScreen />, okStatus({ ...PAT, status: 'active' }));
    expect(engine.settings().account).toEqual({ ...PAT, status: 'active' });
    expect(screen.queryByText('Waiting for approval')).toBeNull();
  });
});

describe('admin Settings (§13)', () => {
  it('Users shows how many wait', async () => {
    await signedIn(ALEX, <SettingsScreen />, adminStatus({ pendingCount: 2 }));
    const users = group('Account').getByRole('button', { name: 'Users, 2 waiting for approval' });
    expect(within(users).getByText('2 waiting for approval')).toBeTruthy();
    expect(users.querySelector('.count-badge')!.textContent).toBe('2');
  });

  it('sign-up mode: Open / Needs approval / Closed sends set-signup-mode; a failure rolls back', async () => {
    let fail = false;
    const api = stubApi(() => (fail ? [500, {}] : [200, { ok: true }]));
    await signedIn(ALEX, <SettingsScreen />, adminStatus({ signupMode: 'approval' }));
    const box = group('Sign-ups');
    const seg = within(box.getByRole('group', { name: 'Who can sign up' }));
    expect(seg.getAllByRole('button').map((b) => b.textContent)).toEqual(['Open', 'Needs approval', 'Closed']);
    expect(seg.getByRole('button', { name: 'Needs approval' }).getAttribute('aria-pressed')).toBe('true');
    expect(box.getByText(/their sync waits until you approve them/)).toBeTruthy();
    await click(seg.getByRole('button', { name: 'Closed' }));
    expect(api.of('/api/admin').at(-1)).toMatchObject({ body: { action: 'set-signup-mode', mode: 'closed' }, auth: 'Bearer tok-alex' });
    expect(seg.getByRole('button', { name: 'Closed' }).getAttribute('aria-pressed')).toBe('true');
    expect(box.getByText('Nobody can sign up. Existing accounts keep working.')).toBeTruthy();
    fail = true;
    await click(seg.getByRole('button', { name: 'Open' }));
    expect(api.of('/api/admin').at(-1)!.body).toEqual({ action: 'set-signup-mode', mode: 'open' });
    expect(seg.getByRole('button', { name: 'Closed' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('notifications: iPhone in Safari gets the Home Screen hint instead of a switch', async () => {
    pushDriver.support = () => 'ios-home-screen';
    await signedIn(ALEX, <SettingsScreen />, adminStatus());
    const box = group('Sign-ups');
    expect(box.getByText(/works in the Home Screen app \(iOS 16\.4 or later\)/)).toBeTruthy();
    expect(box.queryByRole('switch', { name: 'Notify me about new sign-ups' })).toBeNull();
  });

  it('notifications: without the VAPID keys on the server the switch is off and says why', async () => {
    fakeDriver();
    await signedIn(ALEX, <SettingsScreen />, adminStatus({ push: { publicKey: null, devices: 0 } }));
    const box = group('Sign-ups');
    expect(box.getByText('Needs the VAPID keys on the server (see the README).')).toBeTruthy();
    expect(box.getByRole('switch', { name: 'Notify me about new sign-ups' }).hasAttribute('disabled')).toBe(true);
  });

  it('notifications: blocked permission says where to allow them', async () => {
    fakeDriver({ permission: 'denied' });
    await signedIn(ALEX, <SettingsScreen />, adminStatus());
    expect(group('Sign-ups').getByText(/Notifications are blocked for 點點/)).toBeTruthy();
  });

  it('notifications: turn on (permission from the tap → subscribe with the key → server), test, turn off', async () => {
    const d = fakeDriver();
    const api = stubApi((c: ApiCall): ApiReply => {
      if (c.body.action === 'push-subscribe') return [200, { ok: true, devices: 2 }];
      if (c.body.action === 'push-test') return [200, { ok: true, sent: 2, devices: 2 }];
      return [200, { ok: true, devices: 1 }];
    });
    await signedIn(ALEX, <SettingsScreen />, adminStatus({ push: { publicKey: KEY, devices: 1 } }));
    const box = group('Sign-ups');
    const sw = box.getByRole('switch', { name: 'Notify me about new sign-ups' });
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(box.queryByRole('button', { name: 'Send a test notification' })).toBeNull();

    await click(sw);
    expect(d.requestPermission).toHaveBeenCalledTimes(1);
    expect(d.subscribe).toHaveBeenCalledWith(KEY);
    expect(api.of('/api/admin').at(-1)).toMatchObject({ body: { action: 'push-subscribe', subscription: SUB }, auth: 'Bearer tok-alex' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(box.getByText('On for this device · 2 devices in all')).toBeTruthy();
    expect(screen.getByText('Notifications on for this device')).toBeTruthy();

    await click(box.getByRole('button', { name: 'Send a test notification' }));
    expect(api.of('/api/admin').at(-1)!.body).toEqual({ action: 'push-test' });
    expect(screen.getByText('Sent · it should arrive in a moment')).toBeTruthy();

    await click(sw);
    expect(d.unsubscribe).toHaveBeenCalled();
    expect(api.of('/api/admin').at(-1)!.body).toEqual({ action: 'push-unsubscribe', endpoint: SUB.endpoint });
    expect(sw.getAttribute('aria-checked')).toBe('false');
  });

  it('notifications: permission refused → nothing is subscribed', async () => {
    const d = fakeDriver({ answer: 'denied' });
    const api = stubApi(() => [200, { ok: true }]);
    await signedIn(ALEX, <SettingsScreen />, adminStatus());
    await click(group('Sign-ups').getByRole('switch', { name: 'Notify me about new sign-ups' }));
    expect(d.subscribe).not.toHaveBeenCalled();
    expect(api.of('/api/admin')).toHaveLength(0);
    expect(screen.getByText('Notifications are blocked for 點點')).toBeTruthy();
  });

  it('notifications: a device that is already subscribed shows On', async () => {
    fakeDriver({ current: SUB });
    await signedIn(ALEX, <SettingsScreen />, adminStatus({ push: { publicKey: KEY, devices: 1 } }));
    expect(group('Sign-ups').getByRole('switch', { name: 'Notify me about new sign-ups' }).getAttribute('aria-checked')).toBe('true');
    expect(group('Sign-ups').getByText('On for this device')).toBeTruthy();
  });
});

/** A browser with push support; permission 'default' unless given. */
function fakeDriver(o: { permission?: NotificationPermission; answer?: NotificationPermission; current?: PushSubscriptionData | null } = {}) {
  let current = o.current ?? null;
  const d = {
    support: vi.fn(() => 'ok' as const),
    permission: vi.fn(() => o.permission ?? 'default'),
    requestPermission: vi.fn(async () => o.answer ?? 'granted'),
    current: vi.fn(async () => current),
    subscribe: vi.fn(async () => { current = SUB; return SUB; }),
    unsubscribe: vi.fn(async () => { const e = current?.endpoint ?? null; current = null; return e; }),
  };
  Object.assign(pushDriver, d);
  return d;
}
