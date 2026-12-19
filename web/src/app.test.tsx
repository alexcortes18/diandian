// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiResult, StatusResponse } from './engine/types';
import { App } from './app';
import { isOfflineMode } from './ui/auth';
import { createMockEngine } from './ui/mock-engine';
import { ALEX, MEI, okStatus, stubApi, type ApiReply } from './ui/testing';
import { clearStatusCache } from './ui/status';
import { navigate, parseRoute, routeToHash, type Route } from './ui/router';
import { getStatus } from './ui/voice';

vi.mock('./ui/voice', async (orig) => ({ ...(await orig<typeof import('./ui/voice')>()), getStatus: vi.fn(), play: vi.fn(async () => undefined), stopAudio: vi.fn() }));

/** The fake server's /api/status: 'tok-alex' → alex, 'tok-mei' → mei, else 401. */
const status = (token: string): ApiResult<StatusResponse> =>
  token === 'tok-alex' ? okStatus(ALEX) : token === 'tok-mei' ? okStatus(MEI) : { ok: false, status: 401, error: { code: 'unauthorized', message: 'Session ended' } };

beforeEach(() => {
  window.scrollTo = () => undefined;
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  clearStatusCache();
  vi.mocked(getStatus).mockImplementation(async (t) => status(t));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe('hash routes', () => {
  it('parses every contract route and round-trips', () => {
    const cases: [string, Route][] = [
      ['#/today', { name: 'today' }],
      ['#/decks', { name: 'decks' }],
      ['#/practice', { name: 'practice' }],
      ['#/talk', { name: 'talk' }],
      ['#/talk/night-market', { name: 'talk', scenario: 'night-market' }],
      ['#/progress', { name: 'progress' }],
      ['#/settings', { name: 'settings' }],
      ['#/admin', { name: 'admin' }],
      ['#/session/review', { name: 'session', mode: 'review' }],
      ['#/word/w00012', { name: 'word', id: 'w00012', say: false }],
      ['#/summary', { name: 'summary' }],
      ['#/welcome', { name: 'welcome' }],
      ['#/placement', { name: 'placement' }],
      ['#/cards', { name: 'cards', deck: { kind: 'today' } }],
      ['#/cards?deck=red', { name: 'cards', deck: { kind: 'red' } }],
      ['#/cards?deck=level&level=2', { name: 'cards', deck: { kind: 'level', level: 2 } }],
      ['#/cards?deck=topic&topic=%E9%A3%B2%E9%A3%9F', { name: 'cards', deck: { kind: 'topic', topic: '飲食' } }],
      ['#/level', { name: 'level' }],
      ['#/placement?skills=writing', { name: 'placement', skills: ['writing'] }],
      ['#/placement?skills=reading,listening&restart=1', { name: 'placement', skills: ['reading', 'listening'], restart: true }],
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

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submit = () => act(async () => { fireEvent.submit(screen.getByLabelText('Username').closest('form')!); });
const submitButton = () => document.querySelector<HTMLButtonElement>('form button[type=submit]')!;
/** alex / password1 logs in; anything else is a wrong password. */
const server = () => stubApi(({ path, body }) => {
  if (path !== '/api/auth') return [404, {}];
  if (body.action === 'login') return body.username === 'alex' && body.password === 'password1' ? [200, { token: 'tok-alex', account: ALEX }] : [401, { error: { code: 'unauthorized', message: 'Wrong username or password' } }];
  if (body.action === 'logout') return [200, { account: null }];
  return [400, { error: { code: 'bad-request', message: 'nope' } }];
});

describe('Sign-in gate', () => {
  it('first run shows only the sign-in screen: Log in, username + password', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    render(<App engine={engine} />);
    await flush();
    expect(window.location.hash).toBe('#/welcome');
    expect(screen.getByLabelText('Username').getAttribute('autocomplete')).toBe('username');
    expect(screen.getByLabelText('Password').getAttribute('type')).toBe('password');
    expect(screen.getByLabelText('Password').getAttribute('autocomplete')).toBe('current-password');
    expect(submitButton().textContent).toBe('Log in');
    expect(screen.queryByText(/Find my level/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Continue offline/ })).toBeNull();
  });

  it('any route while signed out goes to sign-in', async () => {
    window.history.replaceState(null, '', '/#/progress');
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.setSettings({ onboarded: true }); // onboarded but no token and not offline → still signed out
    render(<App engine={engine} />);
    await flush();
    expect(window.location.hash).toBe('#/welcome');
    expect(screen.getByLabelText('Username')).toBeTruthy();
  });

  it('wrong password: inline message, stays on sign-in', async () => {
    const api = server();
    const engine = createMockEngine({ latency: 0, persist: false });
    render(<App engine={engine} />);
    await flush();
    type('Username', 'Alex'); type('Password', 'wrongpass');
    await submit(); await flush();
    expect(api.of('/api/auth')[0].body).toEqual({ action: 'login', username: 'alex', password: 'wrongpass' });
    expect(screen.getByText('Wrong username or password.')).toBeTruthy();
    expect(engine.settings()).toMatchObject({ token: null, onboarded: false });
    expect(screen.queryByRole('button', { name: /Continue offline/ })).toBeNull();
  });

  it('empty fields do not call the server', async () => {
    const api = server();
    render(<App engine={createMockEngine({ latency: 0, persist: false })} />);
    await flush();
    await submit();
    expect(api.fn).not.toHaveBeenCalled();
    expect(screen.getByText('Enter a username.')).toBeTruthy();
  });

  it('right password: engine.signIn with token + account, opens Home', async () => {
    server();
    const engine = createMockEngine({ latency: 0, persist: false });
    const signIn = vi.spyOn(engine, 'signIn');
    render(<App engine={engine} />);
    await flush();
    type('Username', 'alex'); type('Password', 'password1');
    await submit(); await flush(); await flush();
    expect(signIn).toHaveBeenCalledWith({ token: 'tok-alex', account: ALEX });
    expect(engine.settings()).toMatchObject({ token: 'tok-alex', account: ALEX, onboarded: true });
    expect(window.location.hash).toBe('#/today');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/Alex/);
  });

  it('server unreachable (offline or no /api): offers Continue offline, which opens Home without a token', async () => {
    for (const reply of ['down', [404, {}]] as ApiReply[]) {
      cleanup(); localStorage.clear(); window.history.replaceState(null, '', '/');
      stubApi(() => reply);
      const engine = createMockEngine({ latency: 0, persist: false });
      render(<App engine={engine} />);
      await flush();
      type('Username', 'alex'); type('Password', 'password1');
      await submit(); await flush();
      expect(screen.getByText(/Can’t reach the server/)).toBeTruthy();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Continue offline/ })); });
      await flush(); await flush();
      expect(engine.settings()).toMatchObject({ token: null, onboarded: true });
      expect(isOfflineMode()).toBe(true);
      expect(window.location.hash).toBe('#/today');
    }
  });

  it('a 401 from /api/status ends the session: sign-in opens with the username filled in', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.setSettings({ onboarded: true, token: 'expired', account: ALEX });
    window.history.replaceState(null, '', '/#/settings');
    render(<App engine={engine} />);
    await flush(); await flush();
    expect(engine.settings()).toMatchObject({ token: null, account: ALEX });
    expect(window.location.hash).toBe('#/welcome');
    expect(screen.getByText('Your session ended. Log in again.')).toBeTruthy();
    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('alex');
  });

  it('Settings: offline shows "Not signed in · Log in"; signed in shows Sign out with a confirm', async () => {
    const api = server();
    const engine = createMockEngine({ latency: 0, persist: false });
    localStorage.setItem('diandian.offline', '1');
    await engine.setSettings({ onboarded: true });
    window.history.replaceState(null, '', '/#/settings');
    render(<App engine={engine} />);
    await flush();
    expect(screen.getByText('Not signed in')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Log in' })); });
    await flush();
    expect(window.location.hash).toBe('#/welcome');
    expect(isOfflineMode()).toBe(false);

    type('Username', 'alex'); type('Password', 'password1');
    await submit(); await flush(); await flush();
    await act(async () => navigate('#/settings'));
    await flush();
    expect(screen.getByText(/Signed in as/).textContent).toBe('Signed in as alex');
    const signOut = vi.spyOn(engine, 'signOut');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sign out' })); });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText("Your progress stays in your account; this device's copy is removed.")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    expect(engine.settings().token).toBe('tok-alex');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sign out' })); });
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Sign out' }).at(-1)!); });
    await flush(); await flush();
    expect(api.of('/api/auth').at(-1)).toMatchObject({ body: { action: 'logout' }, auth: 'Bearer tok-alex' });
    expect(signOut).toHaveBeenCalled();
    expect(engine.settings()).toMatchObject({ token: null, account: null, onboarded: false });
    expect(window.location.hash).toBe('#/welcome');
  });
});

describe('App routing', () => {
  it('signed in: Today, then tabs and a session by hash', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.setSettings({ onboarded: true, token: 'tok-alex', account: ALEX });
    render(<App engine={engine} />);
    await flush(); await flush();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toMatch(/Alex/);
    expect(screen.getByRole('button', { name: /Continue cards/ })).toBeTruthy(); // Review + New words run as Cards (§10)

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

describe('§11 navigation: Home, the Cards tab, no side panel', () => {
  const signedIn = async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.setSettings({ onboarded: true, token: 'tok-alex', account: ALEX });
    return engine;
  };
  /** Pretends the window is `width` px wide for `min-width` media queries. */
  const orig = window.matchMedia;
  const viewport = (width: number) => {
    window.matchMedia = ((q: string) => {
      const m = /min-width:\s*(\d+)px/.exec(q);
      return {
        matches: m ? width >= Number(m[1]) : false, media: q, onchange: null,
        addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
      };
    }) as typeof window.matchMedia;
  };
  afterEach(() => { window.matchMedia = orig; });

  it('phone: Home · Cards · Practice · Talk · Level; Cards is active on #/decks; Progress opens from Home', async () => {
    viewport(390);
    render(<App engine={await signedIn()} />);
    await flush(); await flush();
    const tabs = within(screen.getByRole('navigation', { name: 'Main' })).getAllByRole('link');
    expect(tabs.map((t) => t.textContent)).toEqual(['Home', 'Cards', 'Practice', 'Talk', 'Level']);
    expect(tabs[0].getAttribute('aria-current')).toBe('page');
    await act(async () => { fireEvent.click(tabs[1]); });
    await flush();
    expect(window.location.hash).toBe('#/decks');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Cards');
    expect(screen.getByRole('link', { name: 'Cards' }).getAttribute('aria-current')).toBe('page');
    await act(async () => navigate('#/today'));
    await flush();
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: /^Your words/ })); });
    await flush();
    expect(window.location.hash).toBe('#/progress');
  });

  it('Mac (wide): sidebar with Cards; Today has no side panel; a Cards session runs in the main area', async () => {
    viewport(1440);
    render(<App engine={await signedIn()} />);
    await flush(); await flush();
    const side = screen.getByRole('complementary', { name: 'Main' });
    expect([...side.querySelectorAll('.nav a, .nav button')].map((x) => x.textContent?.replace('⌘K', '')))
      .toEqual(['Home', 'Cards', 'Practice', 'Talk', 'Progress', 'Level', 'Search', 'Settings']);
    expect(document.querySelector('.today-panel, .today-split')).toBeNull();
    expect(screen.queryByText('Tap to flip')).toBeNull(); // no session on Home
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Continue cards/ })); });
    await flush(); await flush();
    expect(window.location.hash).toBe('#/cards');
    expect(document.querySelector('main .ck-session, main .session')).toBeTruthy();
    expect(within(side).getByRole('link', { name: 'Cards' }).getAttribute('aria-current')).toBe('page');
  });
});

describe('Level test', () => {
  it('Today offers the test → Level page → Test all: every item kind, results, back to the Level page', async () => {
    const engine = createMockEngine({ latency: 0, persist: false, speech: false });
    await engine.setSettings({ onboarded: true, token: 'tok-alex', account: ALEX });
    window.history.replaceState(null, '', '/#/today');
    render(<App engine={engine} />);
    await flush(); await flush();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Find my level/ })); });
    await flush(); await flush();
    expect(window.location.hash).toBe('#/level');
    expect(screen.getByText(/Where you stand in each skill/)).toBeTruthy();
    const click = async (name: string | RegExp) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); await flush(); };
    await click(/Test all skills/);
    await flush();
    expect(window.location.hash).toBe('#/placement');
    expect(screen.getByRole('heading', { name: 'About you' })).toBeTruthy();
    expect(screen.getByText(/About you · 1 of 6/)).toBeTruthy();
    await click('Start');
    const kinds = new Set<string>();
    let guard = 0;
    while (!screen.queryByText('Your level') && guard++ < 80) {
      if (screen.queryByRole('button', { name: 'Start' })) await click('Start');
      else if (screen.queryByRole('group', { name: /can-do statements/ })) {
        kinds.add('selfrate');
        await act(async () => { fireEvent.click(screen.getAllByRole('checkbox')[0]); });
        await click('Continue');
      } else if (screen.queryByRole('button', { name: 'I know it' })) { kinds.add('yesno'); await click('I know it'); }
      else if (screen.queryByRole('group', { name: 'Words' })) {
        kinds.add('order');
        for (const b of screen.getAllByRole('button').filter((x) => x.closest('.ord-pool'))) await act(async () => { fireEvent.click(b); });
        await click('Check');
      } else if (document.querySelector('.ct-in')) {
        kinds.add('ctest');
        for (const inp of document.querySelectorAll<HTMLInputElement>('.ct-in')) fireEvent.change(inp, { target: { value: '口' } });
        await click('Check');
      } else if (document.querySelector('input.zh-in')) {
        const inp = document.querySelector<HTMLInputElement>('input.zh-in')!;
        expect(inp.getAttribute('lang')).toBe('zh-Hant-TW');
        kinds.add(inp.getAttribute('aria-label')!.startsWith('The word') ? 'pinyin' : 'dictation');
        fireEvent.change(inp, { target: { value: '今天天氣很好' } });
        await click('Check');
      } else if (screen.queryByRole('group', { name: 'Options' })) {
        kinds.add(screen.queryByText('Which word fits?') ? 'gap' : screen.queryByText('Which one did you hear?') ? 'transcript' : 'choice');
        expect(screen.queryByText(/[a-zāáǎàēéěèīíǐìōóǒòūúǔù]{2,}\d?/u, { selector: 'ruby rt' })).toBeNull(); // no pinyin
        await act(async () => { fireEvent.click(screen.getAllByRole('button').find((b) => b.className.includes('opt'))!); });
        await click('Confirm');
      } else await click('Not sure, skip');
    }
    expect([...kinds].sort()).toEqual(['choice', 'ctest', 'dictation', 'gap', 'order', 'pinyin', 'selfrate', 'transcript', 'yesno']);
    expect(screen.getByText('Your level')).toBeTruthy();
    expect(screen.getByText(/words you already know/)).toBeTruthy();
    expect(screen.getByLabelText(/^Writing: /)).toBeTruthy();
    expect(screen.getByLabelText(/^Speaking: /).textContent).toContain('self-rated');
    await click('See all my levels');
    await flush();
    expect(window.location.hash).toBe('#/level');
    expect(screen.getByLabelText(/^Listening: (Pre-A1|A1|A2|B1)/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /Retest · 5 min/ })).toHaveLength(4);
    await act(async () => { navigate('#/today'); });
    await flush();
    expect(screen.queryByRole('button', { name: /Find my level/ })).toBeNull();
    expect(engine.lastPlacement()).not.toBeNull();
  });

  it('a per-skill retest from the Level page covers only that skill', async () => {
    const engine = createMockEngine({ latency: 0, persist: false, speech: false });
    await engine.setSettings({ onboarded: true, token: 'tok-alex', account: ALEX });
    window.history.replaceState(null, '', '/#/level');
    render(<App engine={engine} />);
    await flush(); await flush();
    const writing = screen.getByRole('region', { name: /^Writing/ });
    await act(async () => { fireEvent.click(writing.querySelector('button')!); });
    await flush(); await flush();
    expect(window.location.hash).toBe('#/placement?skills=writing');
    let guard = 0;
    while (!screen.queryByText('Your level') && guard++ < 20) {
      const start = screen.queryByRole('button', { name: /Start|Continue|None of these yet/ });
      if (start) await act(async () => { fireEvent.click(start); });
      else await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Not sure, skip' })); });
      await flush();
    }
    expect(engine.lastPlacement()!.skills).toEqual({});
    expect(screen.getByText(/Nothing was measured/)).toBeTruthy();
  });

  it('close = pause (with confirm); the Level page and Today then offer Resume', async () => {
    const engine = createMockEngine({ latency: 0, persist: false, speech: false });
    await engine.setSettings({ onboarded: true, token: 'tok-alex', account: ALEX });
    window.history.replaceState(null, '', '/#/placement');
    render(<App engine={engine} />);
    await flush(); await flush();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Start' })); });
    await flush();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pause the test' })); });
    expect(screen.getByText('You can resume it from the Level page.')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pause' })); });
    await flush(); await flush();
    expect(window.location.hash).toBe('#/level');
    expect(engine.placementInProgress()).toBe(true);
    expect(screen.getByRole('button', { name: /Resume level test/ })).toBeTruthy();
    await act(async () => { navigate('#/today'); });
    await flush();
    expect(screen.getByRole('button', { name: /Resume level test/ })).toBeTruthy();
  });

  it('shows a calm error while the engine has no level test yet', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    engine.placement = async () => { throw new Error('The level test is not built yet.'); };
    await engine.setSettings({ onboarded: true, token: 'tok-alex', account: ALEX });
    window.history.replaceState(null, '', '/#/placement');
    render(<App engine={engine} />);
    await flush(); await flush();
    expect(screen.getByText("The level test isn't ready yet")).toBeTruthy();
  });
});
