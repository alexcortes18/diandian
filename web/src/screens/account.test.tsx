// @vitest-environment jsdom
// §12 Settings → Account (admin vs user, change password, delete my account), the daily goal in cards (Settings,
// Home ring, Cards session end) and the "ask the admin" message for accounts without Talk & Speaking.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account, Engine, SessionSummary } from '../engine/types';
import { EngineProvider } from '../ui/engine-context';
import { createMockEngine } from '../ui/mock-engine';
import { WordBubbleProvider } from '../ui/ruby';
import { AI_OFF, clearStatusCache } from '../ui/status';
import { ALEX, MEI, okStatus, stubApi } from '../ui/testing';
import { getStatus } from '../ui/voice';
import { CardsEnd } from './cards-session';
import { DAILY_CARDS, SettingsScreen } from './settings';
import { TalkScreen } from './talk';
import { GoalBox } from './today';

vi.mock('../ui/voice', async (orig) => ({ ...(await orig<typeof import('../ui/voice')>()), getStatus: vi.fn(), play: vi.fn(async () => undefined), stopAudio: vi.fn(), speakText: vi.fn() }));

beforeEach(() => {
  localStorage.clear();
  clearStatusCache();
  window.history.replaceState(null, '', '/#/settings');
  window.scrollTo = () => undefined;
  Element.prototype.scrollTo = function () { /* jsdom has no layout */ };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const click = (el: HTMLElement) => act(async () => { fireEvent.click(el); });

async function signedIn(account: Account, ui: ReactNode, engine: Engine = createMockEngine({ latency: 0, persist: false })) {
  vi.mocked(getStatus).mockImplementation(async () => okStatus(account));
  await engine.setSettings({ onboarded: true, token: `tok-${account.username}`, account });
  render(<EngineProvider engine={engine}><WordBubbleProvider>{ui}</WordBubbleProvider></EngineProvider>);
  await flush(); await flush();
  return engine;
}
const accountBox = () => screen.getByText('Account').closest('.grp') as HTMLElement;

describe('Settings → Account (§12)', () => {
  it('admin: "Signed in as alex" + Admin chip, Users → #/admin, Change password, Sign out, no Delete my account', async () => {
    await signedIn(ALEX, <SettingsScreen />);
    const box = within(accountBox());
    expect(box.getByText(/Signed in as/).textContent).toBe('Signed in as alex');
    expect(box.getByText('Admin')).toBeTruthy();
    expect(box.getByRole('button', { name: /Change password/ })).toBeTruthy();
    expect(box.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(box.queryByRole('button', { name: /Delete my account/ })).toBeNull();
    await click(box.getByRole('button', { name: /Users/ }));
    expect(window.location.hash).toBe('#/admin');
  });

  it('user: no Admin chip, no Users row, Delete my account; Talk & Speaking off shows in the status line', async () => {
    await signedIn(MEI, <SettingsScreen />);
    const box = within(accountBox());
    expect(box.getByText(/Signed in as/).textContent).toBe('Signed in as mei');
    expect(box.queryByText('Admin')).toBeNull();
    expect(box.queryByRole('button', { name: /Users/ })).toBeNull();
    expect(box.getByRole('button', { name: /Delete my account/ })).toBeTruthy();
    expect(box.getByText(/Talk & Speaking off · ask the admin/)).toBeTruthy();
  });

  it('change password: checks the new one, sends old + new with the token, wrong old password stays open', async () => {
    let wrong = true;
    const api = stubApi(({ body }) => body.action === 'password' && wrong
      ? [403, { error: { code: 'forbidden', message: 'Wrong password.' } }] : [200, { account: MEI }]);
    await signedIn(MEI, <SettingsScreen />);
    await click(screen.getByRole('button', { name: /Change password/ }));
    const dialog = within(screen.getByRole('dialog', { name: 'Change password' }));
    fireEvent.change(dialog.getByLabelText('Current password'), { target: { value: 'oldpassword' } });
    fireEvent.change(dialog.getByLabelText('New password'), { target: { value: 'short' } });
    await click(dialog.getByRole('button', { name: 'Change password' }));
    expect(dialog.getByText('At least 8 characters.')).toBeTruthy();
    expect(api.fn).not.toHaveBeenCalled();
    fireEvent.change(dialog.getByLabelText('New password'), { target: { value: 'newpassword' } });
    await click(dialog.getByRole('button', { name: 'Change password' }));
    await flush();
    expect(api.of('/api/auth')[0]).toMatchObject({ body: { action: 'password', oldPassword: 'oldpassword', newPassword: 'newpassword' }, auth: 'Bearer tok-mei' });
    expect(dialog.getByText('That current password isn’t right.')).toBeTruthy();
    wrong = false;
    await click(dialog.getByRole('button', { name: 'Change password' }));
    await flush();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/Password changed/)).toBeTruthy();
  });

  it('delete my account: asks for the password, then signs out (this device is wiped)', async () => {
    const api = stubApi(({ body }) => body.action === 'delete-me' && body.password !== 'password1'
      ? [403, { error: { code: 'forbidden', message: 'Wrong password.' } }] : [200, { account: null }]);
    const engine = await signedIn(MEI, <SettingsScreen />);
    const signOut = vi.spyOn(engine, 'signOut');
    await click(screen.getByRole('button', { name: /Delete my account/ }));
    const dialog = within(screen.getByRole('dialog', { name: 'Delete your account?' }));
    expect(dialog.getByText(/for good/)).toBeTruthy();
    await click(dialog.getByRole('button', { name: 'Delete account' }));
    expect(dialog.getByText('Enter your password to confirm.')).toBeTruthy();
    fireEvent.change(dialog.getByLabelText('Your password'), { target: { value: 'nope-nope' } });
    await click(dialog.getByRole('button', { name: 'Delete account' }));
    await flush();
    expect(dialog.getByText('That password isn’t right.')).toBeTruthy();
    expect(signOut).not.toHaveBeenCalled();
    fireEvent.change(dialog.getByLabelText('Your password'), { target: { value: 'password1' } });
    await click(dialog.getByRole('button', { name: 'Delete account' }));
    await flush(); await flush();
    expect(api.of('/api/auth').at(-1)).toMatchObject({ body: { action: 'delete-me', password: 'password1' }, auth: 'Bearer tok-mei' });
    expect(api.of('/api/auth').some((c) => c.body.action === 'logout')).toBe(false);
    expect(signOut).toHaveBeenCalled();
    expect(engine.settings()).toMatchObject({ token: null, account: null, onboarded: false });
  });
});

describe('Daily goal in cards (§12)', () => {
  it('Settings: "Daily goal" in cards (20 … 150) replaces "Daily time"', async () => {
    const engine = await signedIn(ALEX, <SettingsScreen />);
    expect(screen.queryByText('Daily time')).toBeNull();
    const select = screen.getByLabelText('Daily goal') as HTMLSelectElement;
    expect([...select.options].map((o) => Number(o.value))).toEqual(DAILY_CARDS);
    expect(DAILY_CARDS).toEqual([20, 30, 50, 75, 100, 150]);
    expect(select.value).toBe('50');
    await act(async () => { fireEvent.change(select, { target: { value: '100' } }); });
    expect(engine.settings().dailyCards).toBe(100);
  });

  it('Home: the ring counts cards of the goal and can go past it ("74 of 50", goal reached); minutes are text', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    const plan = await engine.today();
    const fun = { ...engine.fun(), cardsToday: 24, minutesToday: 8 };
    const { rerender } = render(<EngineProvider engine={engine}><GoalBox plan={plan} fun={fun} goal={50} /></EngineProvider>);
    expect(screen.getByRole('img', { name: '24 of 50 cards today' })).toBeTruthy();
    expect(screen.getByText('26 more cards to reach 50')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Daily goal' })).toBeTruthy();
    expect(screen.getByText('min today').textContent).toBe('8 min today');
    rerender(<EngineProvider engine={engine}><GoalBox plan={plan} fun={{ ...fun, cardsToday: 74 }} goal={50} /></EngineProvider>);
    const ring = screen.getByRole('img', { name: '74 of 50 cards today, goal reached' });
    expect(ring.className).toContain('met');
    expect(ring.querySelector('.ring-met')).toBeTruthy();
    expect(ring.querySelector('.arc')!.getAttribute('stroke-dashoffset')).toBe('0'); // full ring
    expect(screen.getByRole('heading', { name: 'Goal reached!' })).toBeTruthy();
    expect(screen.getByText('74 cards today · 24 extra')).toBeTruthy();
  });

  it('Cards session end: the same ring (cards today of dailyCards), "Goal reached" once past it', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.setSettings({ dailyCards: 5 });
    const summary: SessionSummary = { mode: 'cards', answered: 4, correct: 4, newWords: 0, faded: [], minutes: 2, hardest: [], xp: 40, bestCombo: 4 };
    render(<EngineProvider engine={engine}><WordBubbleProvider><CardsEnd summary={summary} onMore={vi.fn()} onDone={vi.fn()} /></WordBubbleProvider></EngineProvider>);
    await flush();
    const n = engine.fun().cardsToday;
    expect(n).toBeGreaterThanOrEqual(5);
    expect(screen.getByRole('img', { name: `${n} of 5 cards today, goal reached` })).toBeTruthy();
    expect(screen.getByText('Goal reached')).toBeTruthy();
    expect(screen.getByText(`${engine.fun().minutesToday} min today`)).toBeTruthy();
  });
});

describe('Accounts without Talk & Speaking (§12)', () => {
  it('Talk shows "Ask the admin…" instead of the key message, and the composer is off', async () => {
    await signedIn(MEI, <TalkScreen />);
    expect(screen.getByText(AI_OFF)).toBeTruthy();
    expect(screen.queryByText(/needs the AI key/)).toBeNull();
    cleanup(); clearStatusCache();
    await signedIn(MEI, <TalkScreen scenario="ordering-bubble-tea" />);
    expect(screen.getAllByText(AI_OFF).length).toBeGreaterThan(0);
    expect((screen.getByLabelText('Your message') as HTMLInputElement).disabled).toBe(true);
  });

  it('an account with Talk & Speaking sees no such message; Talk sends the bearer token', async () => {
    const api = stubApi(() => [200, { reply: '好', correction: null, left: 39, usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 }, budget: { month: '2026-12', spentUsd: 0, capUsd: 2, warn: false, blocked: false } }]);
    await signedIn(ALEX, <TalkScreen scenario="ordering-bubble-tea" />);
    expect(screen.queryByText(AI_OFF)).toBeNull();
    fireEvent.change(screen.getByLabelText('Your message'), { target: { value: '我要一杯奶茶' } });
    await act(async () => { fireEvent.submit(screen.getByLabelText('Your message').closest('form')!); });
    await flush();
    expect(api.of('/api/talk')[0].auth).toBe('Bearer tok-alex');
  });
});
