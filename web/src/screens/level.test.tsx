// @vitest-environment jsdom
// Level page (CONTRACTS §9): empty state, four-skill profile with ranges/tags/history, Speaking without the key;
// the 5-tab phone bar and the sidebar order; word-order tiles (place, take back, undo).
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiResult, PlacementAnswer, PlacementItem, PlacementResult, SkillBand, StatusResponse } from '../engine/types';
import { EngineProvider } from '../ui/engine-context';
import { createMockEngine } from '../ui/mock-engine';
import { Sidebar, Tabbar } from '../ui/nav';
import { WordBubbleProvider } from '../ui/ruby';
import { ALEX, MEI, okStatus } from '../ui/testing';
import { clearStatusCache } from '../ui/status';
import { getStatus } from '../ui/voice';
import { LevelScreen, overallBand } from './level';
import { OrderItem } from './placement';

vi.mock('../ui/voice', async (orig) => ({ ...(await orig<typeof import('../ui/voice')>()), getStatus: vi.fn(), play: vi.fn(async () => undefined), stopAudio: vi.fn() }));

const status = (speech: boolean, account = ALEX): ApiResult<StatusResponse> => okStatus(account, { sync: true, speech, talk: false });

beforeEach(() => {
  window.history.replaceState(null, '', '/#/level');
  localStorage.clear();
  clearStatusCache();
  vi.mocked(getStatus).mockImplementation(async () => status(false));
});
afterEach(cleanup);
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

const band = (cefr: SkillBand['cefr'], level: number, extra: Partial<SkillBand> = {}): SkillBand =>
  ({ level: level as SkillBand['level'], label: '', measured: '2026-12-10T10:00:00.000Z', cefr, ...extra });
const result = (id: string, finished: string, skills: PlacementResult['skills']): PlacementResult =>
  ({ id, finished, skills, seeded: 0, knownWords: 0, startLevel: 0 });

async function renderLevel(history: PlacementResult[] = [], account = ALEX) {
  const engine = createMockEngine({ latency: 0, persist: false, seed: false, history });
  await engine.setSettings({ onboarded: true, token: 'tok', account });
  render(<EngineProvider engine={engine}><WordBubbleProvider><LevelScreen /></WordBubbleProvider></EngineProvider>);
  await flush(); await flush();
  return engine;
}

describe('Level page', () => {
  it('§12 an account without Talk & Speaking: Speaking asks for the admin, not the key', async () => {
    vi.mocked(getStatus).mockImplementation(async () => status(true, MEI));
    await renderLevel([], MEI);
    expect(screen.getByText('Ask the admin to turn on Talk & Speaking for your account — self-rated for now.')).toBeTruthy();
    expect(screen.queryByText('Needs the speech key — self-rated for now.')).toBeNull();
    cleanup(); clearStatusCache();
    vi.mocked(getStatus).mockImplementation(async () => status(true, ALEX));
    await renderLevel([], ALEX);
    expect(screen.queryByText(/self-rated for now/)).toBeNull(); // speech configured + ai: real scores
  });

  it('empty state: intro, Test all, one card per skill to test on its own', async () => {
    await renderLevel();
    expect(screen.getByText(/Where you stand in each skill on the CEFR scale/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Test all skills · about 20 min/ })).toBeTruthy();
    expect(screen.getByText(/Or test one skill/)).toBeTruthy();
    for (const s of ['Listening', 'Reading', 'Speaking', 'Writing']) expect(screen.getByRole('region', { name: `${s}: not tested` })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Test · 5 min' })).toHaveLength(4);
    expect(screen.getByText('Needs the speech key — self-rated for now.')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Test · 5 min' })[3]);
    expect(window.location.hash).toBe('#/placement?skills=writing');
  });

  it('after tests: CEFR band (range when uncertain), TOCFL level, tags, history, words known, overall', async () => {
    const history = [
      result('p1', '2026-12-01T10:00:00.000Z', {
        reading: band('A1', 2), listening: band('A1', 2), writing: band('Pre-A1', 1),
        speaking: band('A2', 3, { flags: ['self-rated'] }), vocab: band('A1', 2, { words: 900 }),
      }),
      result('p2', '2026-12-18T10:00:00.000Z', {
        reading: band('A2', 3, { range: ['A2', 'B1'] }), vocab: band('A2', 3, { words: 1240 }),
      }),
      result('p3', '2026-12-19T10:00:00.000Z', { listening: band('B1', 4, { flags: ['provisional'] }), writing: band('B1', 4, { flags: ['capped'] }) }),
    ];
    await renderLevel(history);
    expect(screen.getByRole('region', { name: 'Reading: A2–B1' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Listening: B1' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Writing: B1+' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Speaking: A2' })).toBeTruthy();
    expect(screen.getByText('self-rated')).toBeTruthy();
    expect(screen.getByText('provisional')).toBeTruthy();
    expect(screen.getByText('B1+ needs a graded task')).toBeTruthy();
    expect(screen.getAllByText(/基礎級 Level 2/)).toHaveLength(2); // reading A2, speaking A2
    expect(screen.getAllByRole('img', { name: /^History: / })).toHaveLength(3); // reading, listening, writing have 2 tests
    expect(screen.getAllByRole('button', { name: 'Retest · 5 min' })).toHaveLength(4);
    // overall = median of measured (self-rated speaking left out): A2, B1, B1 → B1
    expect(screen.getByText(/overall/).textContent).toMatch(/B1 overall · ≈ 1,240 words known/);
    expect(screen.getByText(/What do A1–C2 mean\?/)).toBeTruthy();
    expect(screen.getByText(/Understand short, simple texts and clear, slow speech/)).toBeTruthy();
  });

  it('a paused test shows Resume; starting another asks first', async () => {
    const engine = await renderLevel([result('p1', '2026-12-01T10:00:00.000Z', { reading: band('A1', 2) })]);
    await act(async () => {
      const pl = await engine.placement({ skills: ['reading'] });
      await pl.answer((await pl.next())!, { kind: 'skip' });
    });
    await flush();
    expect(screen.getByRole('button', { name: /Resume level test/ })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Retest · 5 min/ })[0]);
    expect(screen.getByText('Replace the paused test?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start new' }));
    expect(window.location.hash).toBe('#/placement?skills=reading&restart=1');
  });

  it('overallBand: lower median of measured skills', () => {
    expect(overallBand({})).toBeNull();
    expect(overallBand({ reading: band('A2', 3), listening: band('B1', 4) })).toBe('A2');
    expect(overallBand({ reading: band('A2', 3), speaking: band('C1', 6, { flags: ['self-rated'] }) })).toBe('A2');
  });
});

describe('navigation', () => {
  it('phone: 5 tabs Home · Cards · Practice · Talk · Level; Mac: Home · Cards · Practice · Talk · Progress · Level · Search (§11)', () => {
    render(<Tabbar active="level" />);
    const tabs = screen.getAllByRole('link');
    expect(tabs.map((t) => t.textContent)).toEqual(['Home', 'Cards', 'Practice', 'Talk', 'Level']);
    expect(tabs.map((t) => t.getAttribute('href'))).toEqual(['#/today', '#/decks', '#/practice', '#/talk', '#/level']);
    expect(tabs[4].getAttribute('aria-current')).toBe('page');
    cleanup();
    render(<Sidebar active="level" onSearch={() => undefined} />);
    const items = [...document.querySelectorAll('.nav a, .nav button')].map((x) => x.textContent?.replace('⌘K', ''));
    expect(items).toEqual(['Home', 'Cards', 'Practice', 'Talk', 'Progress', 'Level', 'Search', 'Settings']);
  });
});

describe('word-order tiles', () => {
  it('tap to place, tap a placed tile to take it back, Undo, Check sends the order', () => {
    const item: Extract<PlacementItem, { kind: 'order' }> = { kind: 'order', id: 'o1', section: 'writing', tiles: ['喝', '我', '茶', '喜歡'], en: 'I like drinking tea.' };
    const got: PlacementAnswer[] = [];
    render(<OrderItem item={item} onAnswer={(_, a) => got.push(a)} />);
    const pool = () => screen.getByRole('group', { name: 'Words' });
    const tile = (t: string) => [...pool().querySelectorAll('button')].find((b) => b.textContent === t)!;
    const check = screen.getByRole('button', { name: 'Check' }) as HTMLButtonElement;
    expect(check.disabled).toBe(true);
    for (const t of ['我', '茶']) fireEvent.click(tile(t));
    expect((tile('我') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '茶, tap to take back' })); // take back
    expect((tile('茶') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(tile('喝'));
    fireEvent.click(screen.getByRole('button', { name: /Undo/ }));
    for (const t of ['喜歡', '喝', '茶']) fireEvent.click(tile(t));
    expect(screen.getByLabelText('Your sentence').textContent).toBe('我喜歡喝茶');
    expect(check.disabled).toBe(false);
    fireEvent.click(check);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ kind: 'order', order: [1, 3, 0, 2] });
  });
});
