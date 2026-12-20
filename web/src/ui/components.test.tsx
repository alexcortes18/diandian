// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Card, Grade } from '../engine/types';
import { ReviewCard } from '../screens/review';
import { WordIntroCard } from '../screens/word';
import { GradeButtons } from './components';
import { EngineProvider } from './engine-context';
import { humanInterval, pinyinToZhuyin } from './format';
import { createMockEngine } from './mock-engine';
import { PeekProvider } from './ruby';

afterEach(cleanup);

describe('GradeButtons', () => {
  it('shows Again/Hard/Good/Easy with readable intervals and reports the grade', () => {
    const onGrade = vi.fn();
    render(<GradeButtons intervals={{ 1: '1m', 2: '6m', 3: '1d', 4: '4d' }} onGrade={onGrade} />);
    const buttons = screen.getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual(['Again1 min', 'Hard6 min', 'Good1 day', 'Easy4 days']);
    expect(buttons[2].className).toContain('good');
    fireEvent.click(buttons[0]);
    fireEvent.click(buttons[3]);
    expect(onGrade.mock.calls.map((c) => c[0])).toEqual([1, 4]);
  });

  it('can be disabled while an answer is saving', () => {
    const onGrade = vi.fn();
    render(<GradeButtons intervals={{ 1: '1m', 2: '6m', 3: '1d', 4: '4d' }} onGrade={onGrade} disabled />);
    fireEvent.click(screen.getAllByRole('button')[2]);
    expect(onGrade).not.toHaveBeenCalled();
  });
});

describe('Review card keyboard (Mac)', () => {
  it('Space reveals, then 1–4 grade', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    const word = engine.word('w00015')!;
    const card: Card = { kind: 'flip', cardId: 'w00015:recog', word, isNew: false, intervals: { 1: '1m', 2: '6m', 3: '3d', 4: '8d' } };
    const answer = vi.fn(async () => ({ grade: 3 as Grade, capped: false, due: 0, interval: '3d', faded: false, again: false }));
    const next = vi.fn();
    render(<EngineProvider engine={engine}><PeekProvider><ReviewCard card={card} answer={answer} next={next} /></PeekProvider></EngineProvider>);
    expect(screen.queryByText('Again')).toBeNull();
    fireEvent.keyDown(window, { key: '3' }); // ignored before reveal
    expect(answer).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(window, { key: ' ' }); });
    expect(screen.getByText('habit; to be used to')).toBeTruthy();
    await act(async () => { fireEvent.keyDown(window, { key: '3' }); });
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ kind: 'flip', grade: 3 }));
    expect(next).toHaveBeenCalled();
  });
});

describe('format', () => {
  it('turns engine intervals into words', () => {
    expect(humanInterval('1m')).toBe('1 min');
    expect(humanInterval('1d')).toBe('1 day');
    expect(humanInterval('3d')).toBe('3 days');
    expect(humanInterval('2mo')).toBe('2 mo');
  });
  it('converts pinyin syllables to zhuyin (for sentence tokens)', () => {
    expect(pinyinToZhuyin('xí')).toBe('ㄒㄧˊ');
    expect(pinyinToZhuyin('guàn')).toBe('ㄍㄨㄢˋ');
    expect(pinyinToZhuyin('zhī')).toBe('ㄓ');
    expect(pinyinToZhuyin('qù')).toBe('ㄑㄩˋ');
    expect(pinyinToZhuyin('yuè')).toBe('ㄩㄝˋ');
    expect(pinyinToZhuyin('de')).toBe('˙ㄉㄜ');
    expect(pinyinToZhuyin('nǚ')).toBe('ㄋㄩˇ');
  });
});

describe('Word intro: I know it · Rusty · Learn it', () => {
  const setup = () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    const word = engine.word('w00012')!;
    const card: Card = { kind: 'intro', cardId: 'w00012:recog', word };
    const answer = vi.fn(async () => ({ grade: 3 as Grade, capped: false, due: 0, interval: '10m', faded: false, again: true }));
    const next = vi.fn();
    render(<EngineProvider engine={engine}><PeekProvider><WordIntroCard card={card} answer={answer} next={next} /></PeekProvider></EngineProvider>);
    return { answer, next };
  };

  it('shows three choices, Learn it is the primary', () => {
    setup();
    const group = screen.getByRole('group', { name: 'Do you know this word?' });
    const buttons = [...group.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['I know it', 'Rusty', 'Learn it']);
    expect(buttons[2].className).not.toContain('soft');
    expect(buttons[1].className).toContain('soft');
  });

  it('Rusty answers known + rusty', async () => {
    const { answer, next } = setup();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Rusty' })); });
    expect(answer).toHaveBeenCalledWith({ kind: 'intro', known: true, rusty: true });
    await waitFor(() => expect(next).toHaveBeenCalled());
  });

  it('shows the word on a card on the deck', () => {
    setup();
    const card = screen.getByTestId('intro-card');
    expect(card.getAttribute('aria-roledescription')).toBe('flash card');
    expect(card.textContent).toContain('New word');
    expect(card.parentElement?.querySelector('.ck-stack')).not.toBeNull();
  });

  it('keys: K = I know it, R = Rusty, Space = Learn it', async () => {
    for (const [key, outcome] of [
      ['k', { kind: 'intro', known: true }],
      ['r', { kind: 'intro', known: true, rusty: true }],
      [' ', { kind: 'intro', known: false }],
    ] as const) {
      cleanup();
      const { answer } = setup();
      await act(async () => { fireEvent.keyDown(window, { key }); });
      expect(answer).toHaveBeenCalledWith(outcome);
    }
  });

  it('mock engine grades Rusty as Hard (learning steps) and does not count it as new', async () => {
    const engine = createMockEngine({ latency: 0, persist: false });
    const s = await engine.session('new');
    const c = (await s.next())!;
    const r = await s.answer(c, { kind: 'intro', known: true, rusty: true });
    expect(r.grade).toBe(2);
    expect(r.again).toBe(true);
    expect(s.finish().newWords).toBe(0);
  });
});
