// @vitest-environment jsdom
// ⑫ Read it (CONTRACTS §10): the card (front/back, flip, swipe, keys, buttons, extra reading), the Read sentences
// deck in the Cards tab and its route, and a Read sentences session on the mock engine.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Card, Engine, Grade, GradeResult } from '../engine/types';
import { EngineProvider } from '../ui/engine-context';
import { SWIPE_PX } from '../ui/fun';
import { createMockEngine } from '../ui/mock-engine';
import { cardsHash, deckParam, parseRoute } from '../ui/router';
import { PeekProvider } from '../ui/ruby';
import { CardsSession } from './cards-session';
import { DecksScreen } from './decks';
import { ReadCard } from './read';

vi.mock('../ui/voice', async (orig) => ({ ...(await orig<typeof import('../ui/voice')>()), play: vi.fn(async () => undefined), stopAudio: vi.fn() }));

afterEach(() => { cleanup(); vi.useRealTimers(); });
beforeEach(() => { window.history.replaceState(null, '', '/'); window.scrollTo = () => undefined; });

const RESULT: GradeResult = { grade: 3 as Grade, capped: false, due: 0, interval: '5d', faded: false, again: false };
const wait = (ms = 5) => act(() => new Promise((r) => setTimeout(r, ms)));
const mock = () => createMockEngine({ latency: 0, persist: false });
const wrap = (engine: Engine, ui: ReactNode) => render(<EngineProvider engine={engine}><PeekProvider>{ui}</PeekProvider></EngineProvider>);

/** 茶 in 我喜歡喝茶。 (the mock learner knows every word of it). */
function setup(practice = false) {
  const engine = mock();
  const word = engine.word('w00010')!;
  const sentence = engine.sentence('s000002')!;
  const card: Card = { kind: 'read', cardId: 'w00010:recog', word, sentence, intervals: { 1: '10m', 2: '2d', 3: '5d', 4: '12d' }, ...(practice ? { practice: true } : {}) };
  const answer = vi.fn(async () => RESULT);
  const next = vi.fn();
  wrap(engine, <ReadCard card={card} answer={answer} next={next} />);
  return { answer, next, el: screen.getByTestId('read-card') };
}
/** The characters of a ruby sentence, without its readings. */
const hanzi = (el: Element) => [...el.childNodes].map(function text(n: Node): string {
  if (n.nodeName === 'RT') return '';
  return n.nodeType === 3 ? n.textContent ?? '' : [...n.childNodes].map(text).join('');
}).join('');
const face = (el: HTMLElement, side: 'front' | 'back') => el.querySelector<HTMLElement>(`.ck-face.${side}`)!;
const drag = (el: HTMLElement, dx: number, dy = 0) => {
  let t = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => (t += 120));
  fireEvent.pointerDown(el, { pointerId: 1, clientX: 100, clientY: 100, button: 0, pointerType: 'touch' });
  for (let i = 1; i <= 4; i++) fireEvent.pointerMove(el, { pointerId: 1, clientX: 100 + (dx * i) / 4, clientY: 100 + (dy * i) / 4, pointerType: 'touch' });
  fireEvent.pointerUp(el, { pointerId: 1, clientX: 100 + dx, clientY: 100 + dy, pointerType: 'touch' });
  clock.mockRestore();
};

describe('⑫ read card', () => {
  it('front: the sentence with the fading ruby, the target word marked, “Read it, then tap to check”', () => {
    const { el } = setup();
    const front = face(el, 'front');
    expect(front.textContent).toContain('Read it');
    expect(hanzi(front.querySelector('.rd-sent')!)).toBe('我喜歡喝茶。');
    expect(front.textContent).toMatch(/Read it, then (tap|click) to check/);
    const target = front.querySelector<HTMLElement>('.w.em')!;
    expect(target.textContent).toContain('茶');
    // the target keeps its own support (faint), it is not forced to full pinyin; well-known 我 shows none
    expect(target.dataset.support).toBe('faint');
    expect([...front.querySelectorAll<HTMLElement>('.w')].find((w) => w.textContent?.startsWith('我'))!.dataset.support).toBe('none');
    expect(face(el, 'back').getAttribute('aria-hidden')).toBe('true');
    expect(screen.queryByRole('button', { name: /Got it/ })).toBeNull();
  });

  it('tap flips: every reading, the translation, the word; buttons show the next intervals', () => {
    const { el } = setup();
    fireEvent.click(el);
    const back = face(el, 'back');
    expect(back.getAttribute('aria-hidden')).toBe('false');
    expect(back.querySelector('.rd-en')!.textContent).toBe('I like drinking tea.');
    expect([...back.querySelectorAll<HTMLElement>('.rd-sent .w')].every((w) => w.dataset.support === 'full')).toBe(true);
    expect(back.querySelector('.rd-word')!.textContent).toContain('tea');
    expect(screen.getByRole('button', { name: /Didn’t get it.*10m/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Got it.*5d/ })).toBeTruthy();
  });

  it('a tap on a faint word brightens its pinyin instead of turning the card', () => {
    const { el } = setup();
    const faint = [...face(el, 'front').querySelectorAll<HTMLElement>('.w.s-faint')].find((w) => !w.classList.contains('em'))!;
    expect(faint).toBeTruthy();
    fireEvent.click(faint);
    expect(face(el, 'back').getAttribute('aria-hidden')).toBe('true');
  });

  it('buttons: Got it = Good (3), Didn’t get it = Again (1)', async () => {
    for (const [name, grade] of [[/Got it/, 3], [/Didn’t get it/, 1]] as const) {
      cleanup();
      const { answer, next, el } = setup();
      fireEvent.click(el);
      fireEvent.click(screen.getByRole('button', { name }));
      await wait(280);
      expect(answer).toHaveBeenCalledWith(expect.objectContaining({ kind: 'flip', grade }));
      expect(next).toHaveBeenCalledTimes(1);
    }
  });

  it('swipe right = Got it (3), left = Didn’t get it (1), up = too easy (4)', async () => {
    for (const [dx, dy, grade] of [[180, 0, 3], [-180, 0, 1], [0, -180, 4]] as const) {
      cleanup();
      const { answer, next, el } = setup();
      drag(el, dx, dy);
      await wait(280);
      expect(answer).toHaveBeenCalledWith(expect.objectContaining({ kind: 'flip', grade }));
      expect(next).toHaveBeenCalledTimes(1);
    }
    cleanup();
    const { answer, el } = setup();
    drag(el, SWIPE_PX - 30);
    await wait(260);
    expect(answer).not.toHaveBeenCalled();
  });

  it('keys: Space flips; → / 3 Got it, ← / 1 Didn’t get it, ↑ too easy; Enter checks then answers Got it', async () => {
    const cases: [string[], Grade][] = [[[' ', 'ArrowRight'], 3], [[' ', '1'], 1], [['ArrowLeft'], 1], [[' ', '3'], 3], [[' ', 'ArrowUp'], 4], [['Enter', 'Enter'], 3]];
    for (const [keys, grade] of cases) {
      cleanup();
      const { answer, el } = setup();
      fireEvent.keyDown(window, { key: keys[0] });
      if (keys.length > 1) {
        expect(face(el, 'back').getAttribute('aria-hidden')).toBe('false');
        fireEvent.keyDown(window, { key: keys[1] });
      }
      await wait(280);
      expect(answer, keys.join('+')).toHaveBeenCalledWith(expect.objectContaining({ kind: 'flip', grade }));
    }
  });

  it('extra reading: tagged, no intervals, a note that reviews stay as they are', () => {
    const { el } = setup(true);
    expect(face(el, 'front').textContent).toContain('Extra reading');
    fireEvent.click(el);
    expect(face(el, 'back').textContent).toContain('your reviews stay as they are');
    const got = screen.getByRole('button', { name: /Got it/ });
    expect(got.textContent).not.toContain('5d');
  });
});

describe('⑫ Read sentences deck', () => {
  it('route: #/cards?deck=read', () => {
    expect(deckParam('deck=read')).toEqual({ kind: 'read' });
    expect(cardsHash({ kind: 'read' })).toBe('#/cards?deck=read');
    expect(parseRoute('#/cards?deck=read')).toEqual({ name: 'cards', deck: { kind: 'read' } });
  });

  it('the Cards tab shows the deck with its count and opens it', async () => {
    const engine = mock();
    const d = engine.decks().read;
    expect(d.sentences).toBeGreaterThan(0);
    wrap(engine, <DecksScreen />);
    await wait();
    const row = screen.getByRole('button', { name: new RegExp(`^Read sentences: about ${d.sentences} sentences you can read, ${d.due} due$`) });
    expect(row.textContent).toContain(`~${d.sentences} sentences you can read`);
    fireEvent.click(row);
    expect(window.location.hash).toBe('#/cards?deck=read');
  });

  it('a Read sentences session on the mock: due words graded first, then extra reading', async () => {
    const engine = mock();
    const s = await engine.session('cards', { deck: { kind: 'read' } });
    const seen: string[] = [];
    for (let c = await s.next(); c; c = await s.next()) {
      expect(c.kind).toBe('read');
      if (c.kind !== 'read') break;
      seen.push(c.practice ? 'practice' : 'graded');
      await s.answer(c, { kind: 'flip', grade: 3, ms: 2000 });
    }
    expect(seen[0]).toBe('graded');
    expect(seen).toContain('practice');
    expect(seen.indexOf('practice')).toBeGreaterThan(seen.lastIndexOf('graded'));
  });

  it('CardsSession renders read cards with the deck title', async () => {
    const engine = mock();
    wrap(engine, <CardsSession deck={{ kind: 'read' }} />);
    await wait(20);
    expect(screen.getByRole('region', { name: 'Read sentences' })).toBeTruthy();
    expect(screen.getByTestId('read-card')).toBeTruthy();
  });
});
