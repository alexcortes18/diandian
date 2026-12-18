// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from './app';
import { createMockEngine } from './ui/mock-engine';
import { navigate, parseRoute, routeToHash, type Route } from './ui/router';

beforeEach(() => { window.scrollTo = () => undefined; window.history.replaceState(null, '', '/'); });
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

describe('App routing', () => {
  it('first run shows Welcome', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    render(<App engine={engine} />);
    await flush();
    expect(screen.getByText('Taiwan Mandarin, bit by bit')).toBeTruthy();
    expect(window.location.hash).toBe('#/welcome');
  });

  it('after onboarding: Today, then tabs and a session by hash', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.setSettings({ onboarded: true });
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
