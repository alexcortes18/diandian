// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Card, Grade } from '../engine/types';
import { ReviewCard } from '../screens/review';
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
