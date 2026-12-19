// @vitest-environment jsdom
// §11 Cards tab (#/decks) and Home (#/today): the current-level rule, the hero's button, deck rows, topics,
// the New words per day stepper and Home's cards.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DeckOverview, DeckStats, Engine, TodayPlan } from '../engine/types';
import { EngineProvider } from '../ui/engine-context';
import { createMockEngine } from '../ui/mock-engine';
import { currentLevel, DecksScreen, estMinutes, heroAction } from './decks';
import { TodayScreen } from './today';

afterEach(cleanup);
beforeEach(() => { window.history.replaceState(null, '', '/'); window.scrollTo = () => undefined; });

const wait = (ms = 5) => act(() => new Promise((r) => setTimeout(r, ms)));
const mock = () => createMockEngine({ latency: 0, persist: false });
const wrap = (engine: Engine, ui: ReactNode) => render(<EngineProvider engine={engine}>{ui}</EngineProvider>);
const st = (words: number, known: number, fresh: number, extra: Partial<DeckStats> = {}): DeckStats =>
  ({ words, known, fresh, learning: words - known - fresh, due: 0, next: [], ...extra });

/** The mock's overview with today's deck empty (all caught up) and no red words. */
function caughtUp(engine: Engine): Engine {
  const base = engine.decks.bind(engine);
  engine.decks = (): DeckOverview => ({ ...base(), today: { ...base().today, due: 0, fresh: 0 }, red: st(0, 0, 0) });
  return engine;
}

describe('current level (§11)', () => {
  it('is the lowest level with fresh words under 90 % known', () => {
    expect(currentLevel([st(160, 150, 10), st(233, 92, 124), st(345, 41, 289)])).toBe(1);
    expect(currentLevel([st(160, 118, 32), st(233, 92, 124)])).toBe(0);
  });
  it('skips levels that are mostly known or have nothing fresh', () => {
    expect(currentLevel([st(160, 150, 0), st(233, 100, 0), st(345, 10, 300)])).toBe(2); // N2: nothing fresh, all learning
  });
  it('else the level after the last mostly known one (capped at Level 5)', () => {
    expect(currentLevel([st(160, 160, 0), st(233, 220, 0), st(345, 100, 0)])).toBe(2);
    expect(currentLevel(Array.from({ length: 7 }, () => st(100, 95, 0)))).toBe(6);
    expect(currentLevel([])).toBe(0);
  });
  it('estimates minutes from reviews and new words', () => {
    expect(estMinutes(25, 20)).toBe(14);
    expect(estMinutes(0, 0)).toBe(1);
  });
});

describe('hero button', () => {
  const plan = (reviewDone: number, newDone: number): TodayPlan => ({
    day: '2026-12-19', minutesPlanned: 60, minutesDone: 0, week: [], due: 5, newLeft: 5,
    steps: [
      { id: 'review', title: 'Review', minutes: 20, total: 10, done: reviewDone, status: 'now', available: true },
      { id: 'new', title: 'New words', minutes: 15, total: 5, done: newDone, status: 'later', available: true },
    ],
  });
  it('Start cards, then Continue cards once today’s cards have begun, then Keep going (current level)', () => {
    const d = mock().decks();
    expect(heroAction(plan(0, 0), d)).toEqual({ label: 'Start cards', deck: { kind: 'today' } });
    expect(heroAction(plan(3, 0), d).label).toBe('Continue cards');
    const done = { ...d, today: { ...d.today, due: 0, fresh: 0 } };
    expect(heroAction(plan(10, 5), done)).toEqual({ label: 'Keep going · Novice 1', deck: { kind: 'level', level: 0 } });
  });
});

describe('Cards tab (#/decks)', () => {
  it('shows the list size, today’s hero and every deck with New · Learning · Due', async () => {
    wrap(mock(), <DecksScreen />);
    await wait();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Cards');
    expect(screen.getByText('7,186 words · TOCFL Novice 1 – Level 5')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Today’s cards' }).textContent).toContain('45');
    expect(screen.getByRole('button', { name: 'Due today: 20 new, 49 learning, 25 due' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Novice 1 (current level): 32 new, 10 learning, 6 due' })).toBeTruthy();
    for (const name of ['Novice 2', 'Level 1', 'Level 2', 'Level 3', 'Level 4', 'Level 5']) {
      expect(screen.getByRole('button', { name: new RegExp(`^${name}: \\d`) })).toBeTruthy();
    }
    const topics = within(screen.getByRole('region', { name: 'Topics' })).getAllByRole('button');
    expect(topics).toHaveLength(12);
    expect(topics[0].getAttribute('aria-label')).toMatch(/^個人資料 About me: 219 words/);
  });

  it('rows and tiles open the deck’s Cards session', async () => {
    wrap(mock(), <DecksScreen />);
    await wait();
    fireEvent.click(screen.getByRole('button', { name: /^Novice 2:/ }));
    expect(window.location.hash).toBe('#/cards?deck=level&level=1');
    fireEvent.click(screen.getByRole('button', { name: /^My red words:/ }));
    expect(window.location.hash).toBe('#/cards?deck=red');
    fireEvent.click(screen.getByRole('button', { name: /^飲食 Food & drink/ }));
    expect(decodeURIComponent(window.location.hash)).toBe('#/cards?deck=topic&topic=飲食');
    fireEvent.click(screen.getByRole('button', { name: /^Due today:/ }));
    expect(window.location.hash).toBe('#/cards');
    fireEvent.click(screen.getByRole('button', { name: /Continue cards/ }));
    expect(window.location.hash).toBe('#/cards');
  });

  it('an empty red deck is disabled with a hint; all caught up → Keep going opens the current level', async () => {
    wrap(caughtUp(mock()), <DecksScreen />);
    await wait();
    const red = screen.getByRole('button', { name: 'My red words: empty' });
    expect(red.getAttribute('aria-disabled')).toBe('true');
    expect(red.textContent).toContain('Mark words Don’t know while reading');
    fireEvent.click(red);
    expect(window.location.hash).toBe('');
    expect(screen.getByRole('region', { name: 'Today’s cards' }).textContent).toContain('All caught');
    fireEvent.click(screen.getByRole('button', { name: /Keep going · Novice 1/ }));
    expect(window.location.hash).toBe('#/cards?deck=level&level=0');
  });

  it('New words per day: steps of 5 between 0 and 100', async () => {
    const engine = mock();
    wrap(engine, <DecksScreen />);
    await wait();
    const more = screen.getByRole('button', { name: 'More new words' });
    const fewer = screen.getByRole('button', { name: 'Fewer new words' });
    await act(async () => { fireEvent.click(more); });
    expect(engine.settings().newPerDay).toBe(25);
    await act(async () => { fireEvent.click(fewer); });
    await act(async () => { fireEvent.click(fewer); });
    expect(engine.settings().newPerDay).toBe(15);
    await act(async () => { await engine.setSettings({ newPerDay: 12 }); });
    await act(async () => { fireEvent.click(more); });
    expect(engine.settings().newPerDay).toBe(15); // snaps to the next multiple of 5
    await act(async () => { await engine.setSettings({ newPerDay: 100 }); });
    expect((screen.getByRole('button', { name: 'More new words' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { await engine.setSettings({ newPerDay: 0 }); });
    expect((screen.getByRole('button', { name: 'Fewer new words' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Home (#/today)', () => {
  it('hero first: today’s total, reviews and new, Continue cards → the Cards session', async () => {
    wrap(mock(), <TodayScreen />);
    await wait();
    const hero = screen.getByRole('region', { name: 'Today’s cards' });
    expect(hero.textContent).toMatch(/45cards/);
    expect(hero.textContent).toContain('25 reviews');
    expect(hero.textContent).toContain('20 new');
    expect(document.querySelector('.today-panel')).toBeNull(); // no side panel (§11)
    fireEvent.click(within(hero).getByRole('button', { name: /Continue cards/ }));
    expect(window.location.hash).toBe('#/cards');
  });

  it('header chips, daily goal and the week', async () => {
    const engine = mock();
    wrap(engine, <TodayScreen />);
    await wait();
    const fun = engine.fun();
    expect(screen.getByLabelText(`${fun.streakDays}-day streak`)).toBeTruthy();
    expect(screen.getByLabelText(`${fun.xpTotal.toLocaleString('en-US')} XP in total`)).toBeTruthy();
    expect(screen.getByRole('img', { name: `${fun.cardsToday} of 50 cards today` })).toBeTruthy(); // §12 daily goal in cards
    expect(within(screen.getByRole('list', { name: 'This week' })).getAllByRole('listitem')).toHaveLength(7);
    expect(screen.getByRole('list', { name: 'This week' }).querySelector('[aria-label*="(today)"]')).toBeTruthy();
  });

  it('your decks: Due today · red words · current level · next level; All decks → #/decks', async () => {
    wrap(mock(), <TodayScreen />);
    await wait();
    const box = screen.getByRole('region', { name: 'Your decks' });
    const rows = within(box).getAllByRole('button').map((b) => b.getAttribute('aria-label')!.split(':')[0]);
    expect(rows).toEqual(['Due today', 'My red words', 'Novice 1 (current level)', 'Novice 2']);
    fireEvent.click(within(box).getByRole('link', { name: /All decks/ }));
    expect(window.location.hash).toBe('#/decks');
  });

  it('your words opens Progress; the level card offers Find my level until a test exists', async () => {
    wrap(mock(), <TodayScreen />);
    await wait();
    const words = screen.getByRole('link', { name: /^Your words: 262 known, 49 learning, 6 don’t know, 32 new left in Novice 1/ });
    fireEvent.click(words);
    expect(window.location.hash).toBe('#/progress');
    fireEvent.click(screen.getByRole('button', { name: /Find my level/ }));
    expect(window.location.hash).toBe('#/level');
  });

  it('more practice: greyed with the reason when unavailable', async () => {
    const engine = mock();
    await engine.setSettings({ aiEnabled: false });
    wrap(engine, <TodayScreen />);
    await wait();
    const box = screen.getByRole('region', { name: 'More practice' });
    const talk = within(box).getByRole('button', { name: /Talk/ });
    expect(talk.getAttribute('aria-disabled')).toBe('true');
    expect(talk.textContent).toContain('AI is off');
    fireEvent.click(talk);
    expect(window.location.hash).toBe('');
    fireEvent.click(within(box).getByRole('button', { name: /Listening/ }));
    expect(window.location.hash).toBe('#/session/listening');
  });
});
