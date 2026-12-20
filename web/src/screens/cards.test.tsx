// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Card, Engine, Grade, GradeResult, SessionSummary } from '../engine/types';
import { EngineProvider } from '../ui/engine-context';
import { ComboChip, swipeDecision, SWIPE_PX } from '../ui/fun';
import { createMockEngine } from '../ui/mock-engine';
import { PeekProvider } from '../ui/ruby';
import { BuildCard, FlipCard, MatchRoundView, MeaningCard, ToneCard } from './cards';
import { CardsEnd, CardsSession, isRight, xpFor } from './cards-session';

vi.mock('../ui/voice', async (orig) => ({ ...(await orig<typeof import('../ui/voice')>()), play: vi.fn(async () => undefined), stopAudio: vi.fn() }));

afterEach(() => { cleanup(); vi.useRealTimers(); });
beforeEach(() => { window.history.replaceState(null, '', '/'); });

const RESULT: GradeResult = { grade: 3 as Grade, capped: false, due: 0, interval: '3d', faded: false, again: false };
const wait = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)));
function wrap(engine: Engine, ui: ReactNode) {
  return render(<EngineProvider engine={engine}><PeekProvider>{ui}</PeekProvider></EngineProvider>);
}
const mock = () => createMockEngine({ latency: 0, persist: false });

describe('swipe rule', () => {
  it('needs the threshold distance, or a quick flick', () => {
    expect(swipeDecision(SWIPE_PX + 1, 5)).toBe('right');
    expect(swipeDecision(-(SWIPE_PX + 1), 10)).toBe('left');
    expect(swipeDecision(4, -(SWIPE_PX + 5))).toBe('up');
    expect(swipeDecision(SWIPE_PX - 20, 0, 1000)).toBeNull();     // slow and short: snap back
    expect(swipeDecision(60, 0, 50)).toBe('right');                // a flick
    expect(swipeDecision(20, 0, 10)).toBeNull();                   // a twitch is not a flick
    expect(swipeDecision(30, SWIPE_PX + 40)).toBeNull();           // down means nothing
  });
});

describe('① flip card', () => {
  const setup = () => {
    const engine = mock();
    const word = engine.word('w00011')!;
    const card: Card = { kind: 'flip', cardId: 'w00011:recog', word, isNew: false, intervals: { 1: '1m', 2: '6m', 3: '3d', 4: '8d' } };
    const answer = vi.fn(async () => RESULT);
    const next = vi.fn();
    wrap(engine, <FlipCard card={card} answer={answer} next={next} />);
    return { answer, next, el: screen.getByTestId('flip-card') };
  };
  const drag = (el: HTMLElement, dx: number, dy = 0) => {
    let t = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (t += 120)); // a slow, deliberate drag
    fireEvent.pointerDown(el, { pointerId: 1, clientX: 100, clientY: 100, button: 0, pointerType: 'touch' });
    for (let i = 1; i <= 4; i++) fireEvent.pointerMove(el, { pointerId: 1, clientX: 100 + (dx * i) / 4, clientY: 100 + (dy * i) / 4, pointerType: 'touch' });
    fireEvent.pointerUp(el, { pointerId: 1, clientX: 100 + dx, clientY: 100 + dy, pointerType: 'touch' });
    clock.mockRestore();
  };

  it('tap flips to the back (pinyin, meaning, Forgot / Got it)', async () => {
    setup();
    expect(screen.queryByRole('button', { name: /Got it/ })).toBeNull();
    fireEvent.click(screen.getByTestId('flip-card'));
    expect(screen.getByRole('button', { name: /Got it/ })).toBeTruthy();
    expect(screen.getAllByText('friend').length).toBeGreaterThan(0);
  });

  it('a drag under the threshold snaps back without an answer', async () => {
    const { answer, el } = setup();
    drag(el, SWIPE_PX - 30);
    await wait(260);
    expect(answer).not.toHaveBeenCalled();
    expect(el.style.transform).toBe('');
  });

  it('swipe right = Got it (3), left = Forgot (1), up = too easy (4)', async () => {
    for (const [dx, dy, grade] of [[180, 0, 3], [-180, 0, 1], [0, -180, 4]] as const) {
      cleanup();
      const { answer, next, el } = setup();
      drag(el, dx, dy);
      await wait(280);
      expect(answer).toHaveBeenCalledWith(expect.objectContaining({ kind: 'flip', grade }));
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  it('keys: Space flips, ← Forgot', async () => {
    const { answer } = setup();
    fireEvent.keyDown(window, { key: ' ' });
    expect(screen.getByRole('button', { name: /Forgot/ })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    await wait(280);
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ grade: 1 }));
  });
});

describe('③ meaning: instant feedback and auto-advance', () => {
  it('right → green, moves on by itself; wrong → red, waits for Continue', async () => {
    const engine = mock();
    const word = engine.word('w00008')!;
    const card: Card = { kind: 'meaning', cardId: 'w00008:recog', word, options: ['to want', 'to like', 'to know', 'to wash'], answer: 1 };
    const answer = vi.fn(async () => RESULT);
    const next = vi.fn();
    wrap(engine, <MeaningCard card={card} answer={answer} next={next} />);
    fireEvent.click(screen.getByRole('button', { name: '2: to like' }));
    expect(screen.getByRole('button', { name: '2: to like' }).className).toContain('ok');
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ kind: 'choice', correct: true }));
    expect(next).not.toHaveBeenCalled();
    await wait(900);
    expect(next).toHaveBeenCalledTimes(1);

    cleanup();
    const next2 = vi.fn();
    wrap(engine, <MeaningCard card={card} answer={answer} next={next2} />);
    fireEvent.click(screen.getByRole('button', { name: '1: to want' }));
    expect(screen.getByText('Not quite')).toBeTruthy();
    await wait(900);
    expect(next2).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue' })); });
    expect(next2).toHaveBeenCalledTimes(1);
  });

  it('I don’t know (button or 0): shows the right option and the answer calmly, waits for Continue', async () => {
    const engine = mock();
    const word = engine.word('w00008')!;
    const card: Card = { kind: 'meaning', cardId: 'w00008:recog', word, options: ['to want', 'to like', 'to know', 'to wash'], answer: 1 };
    for (const how of ['button', 'key'] as const) {
      cleanup();
      const answer = vi.fn(async () => RESULT);
      const next = vi.fn();
      wrap(engine, <MeaningCard card={card} answer={answer} next={next} />);
      if (how === 'button') fireEvent.click(screen.getByRole('button', { name: 'I don’t know' }));
      else fireEvent.keyDown(window, { key: '0' });
      expect(answer).toHaveBeenCalledWith(expect.objectContaining({ kind: 'choice', correct: false, dontKnow: true }));
      expect(screen.getByRole('button', { name: '2: to like' }).className).toContain('ok');
      expect(screen.getByRole('button', { name: '1: to want' }).className).not.toContain('bad');
      expect(screen.getByText('Here’s the answer')).toBeTruthy();
      expect(screen.queryByText('Not quite')).toBeNull();
      await wait(900);
      expect(next).not.toHaveBeenCalled();
    }
  });
});

describe('⑥ tone game', () => {
  it('Check waits for every syllable, sends the picks, and shows right/wrong per syllable', async () => {
    const engine = mock();
    const word = engine.word('w00006')!; // 謝謝 xièxie: 4, 5
    const answer = vi.fn(async () => RESULT);
    wrap(engine, <ToneCard card={{ kind: 'tone', cardId: 'w00006:tone', word }} answer={answer} next={vi.fn()} />);
    const check = screen.getByRole('button', { name: 'Check' }) as HTMLButtonElement;
    const rows = screen.getAllByRole('radiogroup');
    expect(rows).toHaveLength(2);
    fireEvent.click(rows[0].querySelectorAll('button')[1]); // 2nd tone (wrong)
    expect(rows[0].querySelectorAll('button')[1].className).toContain('on2');
    expect(check.disabled).toBe(true);
    fireEvent.click(rows[1].querySelectorAll('button')[4]); // neutral (right)
    expect(check.disabled).toBe(false);
    fireEvent.click(check);
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ kind: 'tone', picked: [2, 5] }));
    const r0 = screen.getAllByRole('radiogroup')[0].querySelectorAll('button');
    expect(r0[1].className).toContain('bad');
    expect(r0[3].className).toContain('on4');   // the right tone shows in its color
    expect(r0[3].className).toContain('right');
    expect(screen.getByText('Not quite')).toBeTruthy();
  });

  it('keys 1–5 fill the rows in order; all right → green', async () => {
    const engine = mock();
    const word = engine.word('w00006')!;
    const answer = vi.fn(async () => RESULT);
    wrap(engine, <ToneCard card={{ kind: 'tone', cardId: 'w00006:tone', word }} answer={answer} next={vi.fn()} />);
    fireEvent.keyDown(window, { key: '4' });
    fireEvent.keyDown(window, { key: '5' });
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ picked: [4, 5] }));
    expect(screen.getByRole('button', { name: /Right/ })).toBeTruthy();
  });
});

describe('⑦ build the word', () => {
  const setup = () => {
    const engine = mock();
    const word = engine.word('w00013')!; // 對不起
    const answer = vi.fn(async () => RESULT);
    wrap(engine, <BuildCard card={{ kind: 'build', cardId: 'w00013:recall', word, tiles: ['起', '茶', '對', '好', '不'] }} answer={answer} next={vi.fn()} />);
    const tile = (c: string) => screen.getAllByRole('button').find((b) => b.className.includes('ck-pt') && b.textContent === c)!;
    return { answer, tile };
  };

  it('a wrong tap shakes and counts; a slot tap takes characters back; solving sends the mistakes', () => {
    const { answer, tile } = setup();
    fireEvent.click(tile('茶'));
    expect(tile('茶').className).toContain('shake');
    expect(screen.getByText('1 wrong tap')).toBeTruthy();
    fireEvent.click(tile('對'));
    fireEvent.click(tile('不'));
    expect((tile('對') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Slot 1: 對/ })); // undo from slot 1
    expect((tile('對') as HTMLButtonElement).disabled).toBe(false);
    expect((tile('不') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(tile('對')); fireEvent.click(tile('不')); fireEvent.click(tile('起'));
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ kind: 'build', correct: true, mistakes: 1 }));
  });

  it('I don’t know sends correct: false and reveals the word', () => {
    const { answer } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'I don’t know' }));
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ kind: 'build', correct: false, mistakes: 0, dontKnow: true }));
    expect(screen.getByText('Here’s the answer')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Slot 3: 起/ })).toBeTruthy();
  });
});

describe('combo chip and XP', () => {
  it('pulses when the combo goes up, grey at 0', () => {
    const { rerender, container } = render(<ComboChip n={0} />);
    expect(container.querySelector('.ck-chip')!.className).toContain('zero');
    rerender(<ComboChip n={1} />);
    expect(container.querySelector('.ck-chip')!.className).toContain('pulse');
    expect(container.textContent).toContain('1');
  });

  it('XP: 10 right, 15 at combo ≥ 5, 2 wrong, 15 per new word learned', () => {
    expect(xpFor(true, 1, { kind: 'choice', correct: true, ms: 1 })).toBe(10);
    expect(xpFor(true, 5, { kind: 'choice', correct: true, ms: 1 })).toBe(15);
    expect(xpFor(false, 0, { kind: 'choice', correct: false, ms: 1 })).toBe(2);
    expect(xpFor(null, 0, { kind: 'intro', known: false })).toBe(15);
    expect(xpFor(null, 0, { kind: 'intro', known: true })).toBe(0);
  });

  it('tone rightness ignores non-Han positions', () => {
    const engine = mock();
    const card: Card = { kind: 'tone', cardId: 'w00006:tone', word: engine.word('w00006')! };
    expect(isRight(card, { kind: 'tone', picked: [4, 5], ms: 1 })).toBe(true);
    expect(isRight(card, { kind: 'tone', picked: [4, 4], ms: 1 })).toBe(false);
  });

  it('in a session: right answers raise the combo, a wrong answer resets it', async () => {
    const engine = mock();
    wrap(engine, <CardsSession deck={{ kind: 'today' }} />);
    await wait(10);
    const chip = () => document.querySelector('.ck-chip')!.textContent!.replace(/\D/g, '');
    expect(chip()).toBe('0');
    // The first due card is the learning word (① flip): Got it → combo 1.
    expect(document.querySelector('.ck-flip')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    await wait(400);
    expect(chip()).toBe('1');
    // Next card: answer wrong (← on a flip, or a wrong option) → back to 0; a right option → 2.
    if (document.querySelector('.ck-flip')) { fireEvent.keyDown(window, { key: 'ArrowLeft' }); await wait(300); expect(chip()).toBe('0'); }
    else {
      fireEvent.click(document.querySelector<HTMLElement>('.opt')!);
      await wait(20);
      expect(chip()).toBe(screen.queryByText('Not quite') ? '0' : '2');
    }
    expect(document.querySelector('.ck-toast')).toBeTruthy();
  });
});

describe('mock Cards session', () => {
  it('shows every card kind of the ladder, and the summary has XP and best combo', async () => {
    const engine = mock();
    const s = await engine.session('cards', { deck: { kind: 'today' } });
    const kinds = new Set<string>();
    let last = '';
    let repeats = 0;
    for (let i = 0; i < 80; i++) {
      const c = await s.next();
      if (!c) break;
      kinds.add(c.kind);
      if (c.kind === last && c.kind !== 'intro') repeats++;
      last = c.kind;
      await s.answer(c, c.kind === 'intro' ? { kind: 'intro', known: false } : c.kind === 'flip' ? { kind: 'flip', grade: 3, ms: 2000 }
        : c.kind === 'tone' ? { kind: 'tone', picked: c.word.tones, ms: 2000 } : c.kind === 'build' ? { kind: 'build', correct: true, mistakes: 0, ms: 2000 }
        : c.kind === 'speak' ? { kind: 'speak', score: 90, tones: 1, ms: 2000 } : c.kind === 'verify' ? { kind: 'verify', known: true }
        : { kind: 'choice', correct: true, ms: 2000 });
    }
    for (const k of ['intro', 'flip', 'meaning', 'reverse', 'listenpick', 'tone', 'build', 'cloze']) expect(kinds, k).toContain(k);
    expect(repeats).toBeLessThan(3);
    const sum = s.finish();
    expect(sum.xp).toBeGreaterThan(0);
    expect(sum.bestCombo).toBeGreaterThan(3);
    expect(engine.fun().xpToday).toBeGreaterThan(sum.xp - 1);
    expect(engine.matchRound(5)!.pairs.length).toBe(5);
    expect(engine.topics()[0].words).toBeGreaterThan(1);
  });

  it('decks: red words and a topic', async () => {
    const engine = mock();
    await engine.mark('w00009', false, 'test');
    const red = await engine.session('cards', { deck: { kind: 'red' } });
    expect((await red.next())!.word.id).toBe('w00009');
    const topic = await engine.session('cards', { deck: { kind: 'topic', topic: '飲食' } });
    expect(['w00009', 'w00010']).toContain((await topic.next())!.word.id);
  });
});

describe('⑧ match pairs', () => {
  it('a right pair fades, a wrong pair flashes red; all matched ends the round', async () => {
    const onDone = vi.fn();
    const onPair = vi.fn();
    render(<MatchRoundView round={{ pairs: [
      { wordId: 'a', hanzi: '茶', meaning: 'tea' }, { wordId: 'b', hanzi: '喝', meaning: 'to drink' }, { wordId: 'c', hanzi: '朋友', meaning: 'friend' },
    ] }} onPair={onPair} onDone={onDone} />);
    const btn = (t: string) => screen.getByRole('button', { name: t });
    fireEvent.click(btn('茶')); fireEvent.click(btn('friend'));
    expect(btn('friend').className).toContain('bad');
    fireEvent.click(btn('茶')); fireEvent.click(btn('tea'));
    expect(btn('茶').className).toContain('done');
    fireEvent.click(btn('to drink')); fireEvent.click(btn('喝'));
    fireEvent.click(btn('朋友')); fireEvent.click(btn('friend'));
    expect(onPair).toHaveBeenCalledTimes(3);
    await wait(700);
    expect(onDone).toHaveBeenCalledWith(3);
  });
});

describe('⑨ session end', () => {
  it('shows right %, best combo, XP (with the bonus) and the faded words', async () => {
    const engine = mock();
    const summary: SessionSummary = { mode: 'cards', answered: 20, correct: 17, newWords: 2, faded: ['w00008', 'w00006'], minutes: 6, hardest: [], xp: 240, bestCombo: 12 };
    const onMore = vi.fn();
    wrap(engine, <CardsEnd summary={summary} bonusXp={15} onMore={onMore} onDone={vi.fn()} />);
    await wait(5);
    expect(screen.getByText('85%')).toBeTruthy();
    expect(screen.getByText('12')).toBeTruthy();
    expect(screen.getByText('+255')).toBeTruthy();
    expect(screen.getByText(/No pinyin needed now/).textContent).toMatch(/喜歡.*謝謝/);
    const ring = screen.getByRole('img', { name: /cards today/ });
    expect(ring.getAttribute('aria-label')).toBe(`${engine.fun().cardsToday} of 50 cards today`); // §12 the goal is cards
    expect(screen.getByText(`${engine.fun().minutesToday} min today`)).toBeTruthy();
    expect(screen.queryByText('Goal reached')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Keep going · 5 more' }));
    expect(onMore).toHaveBeenCalled();
  });
});

// The deck chooser moved to the Cards tab (#/decks, §11): see decks.test.tsx.

describe('⑨ Keep going', () => {
  it('offers 5 more when the deck has cards, "That’s all for today" when it has none', async () => {
    const engine = mock();
    const summary: SessionSummary = { mode: 'cards', answered: 5, correct: 5, newWords: 0, faded: [], minutes: 1, hardest: [], xp: 50, bestCombo: 5 };
    wrap(engine, <CardsEnd summary={summary} canMore={false} onMore={vi.fn()} onDone={vi.fn()} />);
    expect(screen.getByText(/That’s all for today/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Keep going/ })).toBeNull();
    cleanup();
    wrap(engine, <CardsEnd summary={summary} canMore={null} onMore={vi.fn()} onDone={vi.fn()} />);
    expect((screen.getByRole('button', { name: /Keep going/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('a red-words session ends on ⑨; with nothing left, Keep going turns into “That’s all for today”', async () => {
    const engine = mock();
    await engine.mark('w00014', false, 'test');
    await engine.mark('w00015', false, 'test');
    wrap(engine, <CardsSession deck={{ kind: 'red' }} />);
    await wait(10);
    for (let i = 0; i < 4 && !document.querySelector('.ck-end'); i++) {
      await act(async () => { fireEvent.keyDown(window, { key: 'ArrowRight' }); }); // new word: knew it
      await wait(280); // the card flies off the deck first
    }
    expect(screen.getByText(/Nice work · 2 cards/)).toBeTruthy();
    await wait(10);
    expect(screen.getByText(/That’s all for today/)).toBeTruthy(); // both words now known: the red deck is empty
  });

  it('Keep going starts 5 more cards when the deck has them', async () => {
    const engine = mock();
    await engine.mark('w00014', false, 'test');
    wrap(engine, <CardsSession deck={{ kind: 'level', level: 1 }} />); // 計程車 only
    await wait(10);
    await act(async () => { fireEvent.keyDown(window, { key: 'ArrowLeft' }); }); // new word: didn't know → learn it
    await wait(280);
    // Learn it brings the word back as ① later; the mock queues it, so answer it to finish
    for (let i = 0; i < 4 && !document.querySelector('.ck-end'); i++) {
      if (document.querySelector('.ck-flip')) fireEvent.keyDown(window, { key: 'ArrowRight' });
      await wait(320);
    }
    expect(document.querySelector('.ck-end')).toBeTruthy();
    await wait(10);
    const more = screen.getByRole('button', { name: /Keep going/ }); // the level deck still has its card
    await act(async () => { fireEvent.click(more); });
    await wait(10);
    expect(document.querySelector('.ck-end')).toBeNull();
    expect(document.querySelector('.ck-flip, .ck-q, .ck-tiles')).toBeTruthy();
  });
});
