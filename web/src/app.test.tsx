// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiResult, StatusResponse } from './engine/types';
import { App } from './app';
import { isOfflineMode } from './ui/auth';
import { createMockEngine } from './ui/mock-engine';
import { navigate, parseRoute, routeToHash, type Route } from './ui/router';
import { getStatus } from './ui/voice';

vi.mock('./ui/voice', async (orig) => ({ ...(await orig<typeof import('./ui/voice')>()), getStatus: vi.fn(), play: vi.fn(async () => undefined), stopAudio: vi.fn() }));

const OK: ApiResult<StatusResponse> = { ok: true, data: { ok: true, version: 'abc1234', configured: { sync: true, speech: false, talk: false }, budget: null } };
const status = (code: string): ApiResult<StatusResponse> =>
  code === 'right' ? OK
  : code === 'offline' ? { ok: false, status: 0, error: { code: 'upstream', message: 'Network error.' } }
  : code === 'nope404' ? { ok: false, status: 404, error: { code: 'upstream', message: 'Server answered HTTP 404.' } }
  : { ok: false, status: 401, error: { code: 'unauthorized', message: 'Wrong code' } };

beforeEach(() => {
  window.scrollTo = () => undefined;
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  vi.mocked(getStatus).mockImplementation(async (c) => status(c));
});
afterEach(cleanup);

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe('hash routes', () => {
  it('parses every contract route and round-trips', () => {
    const cases: [string, Route][] = [
      ['#/today', { name: 'today' }],
      ['#/practice', { name: 'practice' }],
      ['#/talk', { name: 'talk' }],
      ['#/talk/night-market', { name: 'talk', scenario: 'night-market' }],
      ['#/progress', { name: 'progress' }],
      ['#/settings', { name: 'settings' }],
      ['#/session/review', { name: 'session', mode: 'review' }],
      ['#/word/w00012', { name: 'word', id: 'w00012', say: false }],
      ['#/summary', { name: 'summary' }],
      ['#/welcome', { name: 'welcome' }],
      ['#/placement', { name: 'placement' }],
    ];
    for (const [hash, route] of cases) {
      expect(parseRoute(hash)).toEqual(route);
      expect(parseRoute(routeToHash(route))).toEqual(route);
    }
  });
  it('falls back to Today for unknown routes', () => {
    expect(parseRoute('')).toEqual({ name: 'today' });
    expect(parseRoute('#/session/nope')).toEqual({ name: 'today' });
    expect(parseRoute('#/what')).toEqual({ name: 'today' });
  });
});

const typeCode = (code: string) => fireEvent.change(screen.getByLabelText('Access code'), { target: { value: code } });
const submit = () => act(async () => { fireEvent.submit(screen.getByLabelText('Access code').closest('form')!); });

describe('Sign-in gate', () => {
  it('first run shows only the sign-in screen', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    render(<App engine={engine} />);
    await flush();
    expect(window.location.hash).toBe('#/welcome');
    expect(screen.getByLabelText('Access code').getAttribute('type')).toBe('password');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(screen.queryByText(/Start from zero/)).toBeNull();
    expect(screen.queryByText(/Find my level/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue offline' })).toBeNull();
  });

  it('any route while signed out goes to sign-in', async () => {
    window.history.replaceState(null, '', '/#/progress');
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.setSettings({ onboarded: true }); // onboarded but no code and not offline → still signed out
    render(<App engine={engine} />);
    await flush();
    expect(window.location.hash).toBe('#/welcome');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  });

  it('wrong code: inline message, stays on sign-in', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    render(<App engine={engine} />);
    await flush();
    typeCode('wrong');
    await submit(); await flush();
    expect(screen.getByText("That code isn't right.")).toBeTruthy();
    expect(engine.settings().accessCode).toBeNull();
    expect(engine.settings().onboarded).toBe(false);
    expect(screen.queryByRole('button', { name: 'Continue offline' })).toBeNull();
  });

  it('empty code does not call the server', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    render(<App engine={engine} />);
    await flush();
    await submit();
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('right code (Enter): saves it, syncs, opens Today', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    const sync = vi.spyOn(engine, 'sync');
    render(<App engine={engine} />);
    await flush();
    typeCode('right');
    await act(async () => { fireEvent.keyDown(screen.getByLabelText('Access code'), { key: 'Enter' }); });
    await submit(); // jsdom doesn't submit forms on Enter; the browser does
    await flush(); await flush();
    expect(getStatus).toHaveBeenCalledWith('right');
    expect(sync).toHaveBeenCalled();
    expect(engine.settings()).toMatchObject({ accessCode: 'right', onboarded: true });
    expect(window.location.hash).toBe('#/today');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/Alex/);
  });

  it('offline or no /api: offers Continue offline, which opens Today without a code', async () => {
    for (const code of ['offline', 'nope404']) {
      cleanup(); localStorage.clear(); window.history.replaceState(null, '', '/');
      const engine = createMockEngine({ latency: 0, persist: false });
      render(<App engine={engine} />);
      await flush();
      typeCode(code);
      await submit(); await flush();
      expect(screen.getByText(/Can't reach the server/)).toBeTruthy();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue offline' })); });
      await flush(); await flush();
      expect(engine.settings()).toMatchObject({ accessCode: null, onboarded: true });
      expect(isOfflineMode()).toBe(true);
      expect(window.location.hash).toBe('#/today');
    }
  });

  it('Settings: offline shows "Not signed in · Sign in"; signed in shows Sign out with a confirm', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    localStorage.setItem('diandian.offline', '1');
    await engine.setSettings({ onboarded: true });
    window.history.replaceState(null, '', '/#/settings');
    render(<App engine={engine} />);
    await flush();
    expect(screen.getByText('Not signed in')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sign in' })); });
    await flush();
    expect(window.location.hash).toBe('#/welcome');
    expect(isOfflineMode()).toBe(false);

    typeCode('right');
    await submit(); await flush(); await flush();
    await act(async () => navigate('#/settings'));
    await flush();
    expect(screen.getByText('Signed in')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sign out' })); });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    expect(engine.settings().accessCode).toBe('right');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sign out' })); });
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Sign out' }).at(-1)!); });
    await flush();
    expect(engine.settings()).toMatchObject({ accessCode: null, onboarded: false });
    expect(window.location.hash).toBe('#/welcome');
  });
});

describe('App routing', () => {
  it('signed in: Today, then tabs and a session by hash', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.setSettings({ onboarded: true, accessCode: 'right' });
    render(<App engine={engine} />);
    await flush(); await flush();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/Alex/);
    expect(screen.getByRole('button', { name: /Continue · Review/ })).toBeTruthy();

    await act(async () => navigate('#/practice'));
    await flush();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Practice');
    expect(screen.getByRole('link', { name: /Practice/ }).getAttribute('aria-current')).toBe('page');

    await act(async () => navigate('#/session/review'));
    await flush(); await flush();
    expect(screen.getByRole('button', { name: 'Show answer' })).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Main' })).toBeNull(); // sessions are full screen

    await act(async () => navigate('#/word/w00015'));
    await flush();
    expect(screen.getByText('habit; to be used to')).toBeTruthy();
  });
});

describe('Level test', () => {
  it('Today offers the test; the whole flow ends on results; Today then hides the card', async () => {
    const engine = createMockEngine({ latency: 0, persist: false, speech: false });
    await engine.setSettings({ onboarded: true, accessCode: 'right' });
    window.history.replaceState(null, '', '/#/today');
    render(<App engine={engine} />);
    await flush(); await flush();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Find my level/ })); });
    await flush(); await flush();
    expect(window.location.hash).toBe('#/placement');
    // section intro
    expect(screen.getByRole('heading', { name: 'Vocabulary' })).toBeTruthy();
    expect(screen.getByText(/Part 1 of 3/)).toBeTruthy();
    expect(screen.getByText(/Vocabulary · 1 of 3/)).toBeTruthy();
    const click = async (name: string | RegExp) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); await flush(); };
    await click('Start');
    let guard = 0;
    while (!screen.queryByText('Your level') && guard++ < 40) {
      if (screen.queryByRole('button', { name: 'Start' })) await click('Start');
      else if (screen.queryByRole('button', { name: 'I know it' })) await click('I know it');
      else if (screen.queryByRole('group', { name: 'Options' })) {
        expect(screen.queryByText(/[a-zāáǎàēéěèīíǐìōóǒòūúǔù]{2,}\d?/u, { selector: 'ruby rt' })).toBeNull(); // no pinyin
        await act(async () => { fireEvent.click(screen.getAllByRole('button').find((b) => b.className.includes('opt'))!); });
        await click('Confirm');
      } else await click('Not sure, skip');
    }
    expect(screen.getByText('Your level')).toBeTruthy();
    expect(screen.getByText(/words you already know/)).toBeTruthy();
    expect(screen.getByText(/You start at/)).toBeTruthy();
    expect(screen.queryByText('Speaking')).toBeNull();
    await click('Start learning');
    await flush();
    expect(window.location.hash).toBe('#/today');
    expect(screen.queryByRole('button', { name: /Find my level/ })).toBeNull();
    expect(engine.lastPlacement()).not.toBeNull();
  });

  it('close = pause (with confirm); Today then offers Resume', async () => {
    const engine = createMockEngine({ latency: 0, persist: false, speech: false });
    await engine.setSettings({ onboarded: true, accessCode: 'right' });
    window.history.replaceState(null, '', '/#/placement');
    render(<App engine={engine} />);
    await flush(); await flush();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start' })); });
    await act(async () => { fireEvent.keyDown(window, { key: 'y' }); });
    await flush();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pause the test' })); });
    expect(screen.getByText('You can resume it from Today.')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pause' })); });
    await flush(); await flush();
    expect(window.location.hash).toBe('#/today');
    expect(engine.placementInProgress()).toBe(true);
    expect(screen.getByRole('button', { name: /Resume level test/ })).toBeTruthy();
  });

  it('shows a calm error while the engine has no level test yet', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    engine.placement = async () => { throw new Error('The level test is not built yet.'); };
    await engine.setSettings({ onboarded: true, accessCode: 'right' });
    window.history.replaceState(null, '', '/#/placement');
    render(<App engine={engine} />);
    await flush(); await flush();
    expect(screen.getByText("The level test isn't ready yet")).toBeTruthy();
  });
});
