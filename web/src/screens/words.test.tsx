// @vitest-environment jsdom
// My words (#/words): the wall lists the right words per filter and order, a tile opens the big card (meaning,
// memory line, example), ←/→ and swipes move along the wall, Esc / × / backdrop / swipe down close it, and the
// Cards tab links to it with the counts.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Engine } from '../engine/types';
import { EngineProvider } from '../ui/engine-context';
import { createMockEngine } from '../ui/mock-engine';
import { WordBubbleProvider } from '../ui/ruby';
import { parseRoute, routeToHash, wordsHash } from '../ui/router';
import { DecksScreen } from './decks';
import { buildWall, filterWall, memoryLine, WordsScreen } from './words';

vi.mock('../ui/voice', async (orig) => ({ ...(await orig<typeof import('../ui/voice')>()), play: vi.fn(async () => undefined), stopAudio: vi.fn() }));

afterEach(cleanup);
beforeEach(() => {
  window.history.replaceState(null, '', '/');
  window.scrollTo = () => undefined;
  document.documentElement.style.overflow = '';
});

const mock = () => createMockEngine({ latency: 0, persist: false });
const wrap = (engine: Engine, ui: ReactNode) =>
  render(<EngineProvider engine={engine}><WordBubbleProvider>{ui}</WordBubbleProvider></EngineProvider>);
const wait = (ms = 5) => act(() => new Promise((r) => setTimeout(r, ms)));
/** Long enough for the open / close animation (a fade in jsdom: no layout, so no tile rect to fly from). */
const settle = () => wait(400);
const tiles = () => [...document.querySelectorAll<HTMLElement>('.wt')];
const shown = () => tiles().map((t) => t.querySelector('.wt-hz')!.textContent);
const card = () => screen.queryByRole('dialog');
const tile = (hanzi: string) => tiles().find((t) => t.querySelector('.wt-hz')!.textContent === hanzi)!;

// The mock learner (fixture pack): 12 known words, 朋友 learning, 計程車 and 習慣 not started.
const KNOWN = ['你', '好', '我', '是', '不', '謝謝', '學生', '喜歡', '喝', '茶', '名字', '對不起'];

describe('the wall (data)', () => {
  it('sorts words into Known · Learning · Red · All started, like the deck counts', async () => {
    const engine = mock();
    await engine.mark('w00014', false, 'test'); // 計程車: red, not started
    await engine.mark('w00003', false, 'test'); // 我: red, known
    const wall = buildWall(engine);
    expect(wall.counts).toEqual({ known: 12, learning: 1, red: 2, started: 13 });
    const hz = (f: Parameters<typeof filterWall>[1], s?: Parameters<typeof filterWall>[2]) => filterWall(wall.items, f, s).map((i) => i.hanzi);
    expect(hz('known')).toEqual(KNOWN);
    expect(hz('learning')).toEqual(['朋友']);
    expect(hz('red')).toEqual(['我', '計程車']);
    expect(hz('started')).toEqual(['你', '好', '我', '是', '不', '謝謝', '學生', '喜歡', '喝', '茶', '朋友', '名字', '對不起']);
    expect(hz('known', 'strong').slice(0, 4)).toEqual(['我', '是', '你', '好']); // by recog stability
    const due = hz('known', 'due');
    expect(due.slice(0, 4)).toEqual(['學生', '喝', '喜歡', '茶']); // most overdue first
    expect(due.indexOf('我')).toBeLessThan(due.indexOf('你')); // marked Don't know → due now
  });

  it('strength: pinyin faded 3 · familiar 2 · getting there 1 · learning 1', () => {
    const by = Object.fromEntries(buildWall(mock()).items.map((i) => [i.hanzi, i]));
    expect(by['我'].strength).toBe(3);
    expect(by['喝'].strength).toBe(2);
    expect(by['學生'].strength).toBe(1);
    expect(by['朋友']).toMatchObject({ status: 'learning', strength: 1 });
  });

  it('memory line, as on the Word page', () => {
    const engine = mock();
    expect(memoryLine(engine.wordState('w00003')).text).toMatch(/^Known · pinyin faded · next review in \d+ days$/);
    expect(memoryLine(engine.wordState('w00011')).text).toBe('Learning · due now');
    expect(memoryLine(engine.wordState('w00015'))).toEqual({ text: 'Not started yet', tone: 'new' });
  });

  it('routes: #/words with its filter and order', () => {
    expect(parseRoute('#/words')).toEqual({ name: 'words' });
    expect(parseRoute('#/words?f=red&s=strong')).toEqual({ name: 'words', filter: 'red', sort: 'strong' });
    expect(parseRoute('#/words?f=nope&s=nope')).toEqual({ name: 'words' });
    expect(wordsHash()).toBe('#/words');
    expect(wordsHash('started', 'due')).toBe('#/words?f=started&s=due');
    expect(routeToHash({ name: 'words', filter: 'learning' })).toBe('#/words?f=learning');
  });
});

describe('My words screen', () => {
  it('Known by default: one small card per known word, by level, with the counts', () => {
    wrap(mock(), <WordsScreen />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('My words');
    expect(screen.getByText('12 known · 1 learning')).toBeTruthy();
    expect(shown()).toEqual(KNOWN);
    expect(screen.getByRole('heading', { level: 2 }).textContent).toMatch(/^N1Novice 1/);
    expect(tile('我').getAttribute('aria-label')).toBe('我 wǒ: I. known, pinyin faded');
    expect(tile('我').querySelector('.wt-m')!.className).toContain('s3');
    expect(screen.getByRole('button', { name: /^Known/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('the chips switch filters (in the address, so Back keeps them)', () => {
    const { rerender } = wrap(mock(), <WordsScreen />);
    fireEvent.click(screen.getByRole('button', { name: 'Learning1' }));
    expect(window.location.hash).toBe('#/words?f=learning');
    const engine = mock();
    rerender(<EngineProvider engine={engine}><WordBubbleProvider><WordsScreen filter="learning" /></WordBubbleProvider></EngineProvider>);
    expect(shown()).toEqual(['朋友']);
    expect(tile('朋友').className).toContain('k-learning');
    rerender(<EngineProvider engine={engine}><WordBubbleProvider><WordsScreen filter="red" /></WordBubbleProvider></EngineProvider>);
    expect(tiles()).toHaveLength(0);
    expect(screen.getByText('No red words')).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort words' }), { target: { value: 'strong' } });
    expect(window.location.hash).toBe('#/words?f=red&s=strong');
  });

  it('red words show in red, also on Known', async () => {
    const engine = mock();
    await engine.mark('w00003', false, 'test');
    wrap(engine, <WordsScreen filter="red" />);
    expect(shown()).toEqual(['我']);
    expect(tile('我').className).toContain('red');
    expect(tile('我').querySelector('.wt-red')).toBeTruthy();
  });

  it('tap a tile → the big card comes forward with the meaning, reading, example and memory line', async () => {
    wrap(mock(), <WordsScreen />);
    fireEvent.click(tile('喜歡'));
    const dlg = card()!;
    expect(dlg.getAttribute('aria-label')).toBe('喜歡 xǐhuān: to like');
    expect(dlg.getAttribute('aria-modal')).toBe('true');
    expect(within(dlg).getByText('to like; to be fond of')).toBeTruthy();
    expect(dlg.textContent).toContain('Known · familiar · due now');
    expect(dlg.textContent).toContain('Novice 1');
    expect(dlg.querySelector('.ck-ex .tr')!.textContent).toBeTruthy(); // one example with its English
    expect(dlg.querySelectorAll('.wf-ch')).toHaveLength(2); // 喜 and 歡 with their readings
    expect(within(dlg).getByText('8 / 12')).toBeTruthy();
    expect(within(dlg).getByRole('link', { name: /Open word/ }).getAttribute('href')).toBe('#/word/w00008');
    expect(document.activeElement).toBe(dlg); // focus moves into the card
    expect(tile('喜歡').className).toContain('away'); // its spot on the wall waits for it
    expect(document.documentElement.style.overflow).toBe('hidden'); // the page under it holds still
    await settle();
  });

  it('the big card flips the mark: Mark as don’t know on a known word, Mark as known on a red one', async () => {
    const engine = mock();
    wrap(engine, <WordsScreen />);
    fireEvent.click(tile('喜歡'));
    const dlg = card()!;
    expect(within(dlg).queryByRole('button', { name: /Mark as known/ })).toBeNull();
    await act(async () => { fireEvent.click(within(dlg).getByRole('button', { name: /Mark as don’t know/ })); });
    await wait();
    expect(engine.markOf('w00008')).toBe('unknown');
    expect(dlg.textContent).toContain('comes back in today’s cards');
    await act(async () => { fireEvent.click(within(card()!).getByRole('button', { name: /Mark as known/ })); });
    await wait();
    expect(engine.markOf('w00008')).toBe('known');
    expect(within(card()!).getByRole('button', { name: /Mark as don’t know/ })).toBeTruthy();
    await settle();
  });

  it('←/→ move along the wall and stay big; Escape shrinks it back into its tile', async () => {
    wrap(mock(), <WordsScreen />);
    fireEvent.click(tile('喜歡'));
    await settle();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(card()!.getAttribute('aria-label')).toMatch(/^喝 /);
    expect(within(card()!).getByText('9 / 12')).toBeTruthy();
    expect(tile('喝').className).toContain('away');
    expect(tile('喜歡').className).not.toContain('away');
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(card()!.getAttribute('aria-label')).toMatch(/^學生 /);
    fireEvent.keyDown(window, { key: 'Escape' });
    await settle();
    expect(card()).toBeNull();
    expect(tiles().some((t) => t.className.includes('away'))).toBe(false);
    expect(document.documentElement.style.overflow).toBe('');
  });

  it('the ends: no previous before the first word, no next after the last', async () => {
    wrap(mock(), <WordsScreen />);
    fireEvent.click(tile('你'));
    await settle();
    const prev = within(card()!).getAllByRole('button', { name: 'Previous word' });
    expect(prev.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(card()!.getAttribute('aria-label')).toMatch(/^你 /);
    fireEvent.click(within(card()!).getAllByRole('button', { name: 'Next word' })[0]);
    expect(card()!.getAttribute('aria-label')).toMatch(/^好 /);
  });

  it('swipe left = next, swipe right = previous, swipe down closes', async () => {
    wrap(mock(), <WordsScreen />);
    fireEvent.click(tile('好'));
    await settle();
    const swipe = (dx: number, dy: number) => {
      const el = card()!;
      fireEvent.pointerDown(el, { pointerId: 1, clientX: 200, clientY: 300, button: 0, pointerType: 'touch' });
      for (let i = 1; i <= 4; i++) fireEvent.pointerMove(el, { pointerId: 1, clientX: 200 + (dx * i) / 4, clientY: 300 + (dy * i) / 4, pointerType: 'touch' });
      fireEvent.pointerUp(el, { pointerId: 1, clientX: 200 + dx, clientY: 300 + dy, pointerType: 'touch' });
    };
    swipe(-140, 6);
    expect(card()!.getAttribute('aria-label')).toMatch(/^我 /);
    swipe(140, -4);
    swipe(140, 0);
    expect(card()!.getAttribute('aria-label')).toMatch(/^你 /);
    swipe(30, 2); // too short: stays
    expect(card()!.getAttribute('aria-label')).toMatch(/^你 /);
    swipe(0, 180);
    await settle();
    expect(card()).toBeNull();
  });

  it('× and the backdrop close it too', async () => {
    wrap(mock(), <WordsScreen />);
    fireEvent.click(tile('茶'));
    await settle();
    fireEvent.click(within(card()!).getByRole('button', { name: 'Close' }));
    await settle();
    expect(card()).toBeNull();
    fireEvent.click(tile('茶'));
    await settle();
    const scrim = document.querySelector('.wf-scrim')!;
    fireEvent.pointerDown(scrim);
    fireEvent.click(scrim);
    await settle();
    expect(card()).toBeNull();
  });

  it('Open word goes to the word page', async () => {
    wrap(mock(), <WordsScreen />);
    fireEvent.click(tile('名字'));
    await settle();
    fireEvent.click(within(card()!).getByRole('link', { name: /Open word/ }));
    expect(window.location.hash).toBe('#/word/w00012');
  });
});

describe('Cards tab entry', () => {
  it('My words with its counts opens #/words', async () => {
    const engine = mock();
    await engine.mark('w00003', false, 'test');
    wrap(engine, <DecksScreen />);
    await wait();
    const link = screen.getByRole('link', { name: 'My words: 12 known, 1 learning, 1 red. See them all' });
    expect(link.textContent).toContain('12 known');
    expect(link.querySelectorAll('.mw-t').length).toBeGreaterThan(0);
    expect(link.querySelector('.mw-t')!.textContent).toBe('我'); // strongest first
    fireEvent.click(link);
    expect(window.location.hash).toBe('#/words');
  });
});
