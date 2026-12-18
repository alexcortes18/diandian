// @vitest-environment jsdom
// The shared word bubble (CONTRACTS §8): hover/tap/keyboard, pin, the peek rule, character rows, marks.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Engine } from '../engine/types';
import { EngineProvider } from './engine-context';
import { createMockEngine } from './mock-engine';
import { BubbleScope, HanziText, Ruby, WordBubbleProvider, WordRuby } from './ruby';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

function setup(patch: Parameters<Engine['setSettings']>[0] = {}) {
  const engine = createMockEngine({ latency: 0, persist: false });
  void engine.setSettings(patch);
  const peek = vi.spyOn(engine, 'peek');
  const mark = vi.spyOn(engine, 'mark');
  const ui = (node: React.ReactNode) =>
    render(<EngineProvider engine={engine}><WordBubbleProvider><div data-peek-context="test">{node}</div></WordBubbleProvider></EngineProvider>);
  return { engine, peek, mark, ui };
}
const word = (engine: Engine, id: string) => engine.word(id)!;
const mouse = { pointerType: 'mouse' };
const hover = async (el: Element, ms = 260) => { await act(async () => { fireEvent.pointerEnter(el, mouse); vi.advanceTimersByTime(ms); }); };
const leave = async (el: Element, ms = 200) => { await act(async () => { fireEvent.pointerLeave(el, mouse); vi.advanceTimersByTime(ms); }); };
const click = async (el: Element) => { await act(async () => { fireEvent.pointerDown(el, mouse); fireEvent.pointerUp(el, mouse); fireEvent.click(el); }); };

describe('word bubble · Mac hover', () => {
  it('opens after ≈ 250 ms, closes on leave; a visible-pinyin word costs no peek', async () => {
    const { engine, peek, ui } = setup();
    ui(<WordRuby word={word(engine, 'w00011')} />); // 朋友: learning → full pinyin
    const el = screen.getByRole('button', { name: /朋友/ });
    await hover(el, 200);
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(60); });
    const bubble = screen.getByRole('dialog');
    expect(bubble.textContent).toContain('friend');
    // one row per character
    expect(bubble.querySelectorAll('.chars li')).toHaveLength(2);
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(peek).not.toHaveBeenCalled();
    await leave(el);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('hidden pinyin: a peek only after the bubble stayed ≥ 600 ms', async () => {
    const { engine, peek, ui } = setup();
    ui(<WordRuby word={word(engine, 'w00003')} />); // 我: S 40 d → none
    const el = screen.getByRole('button', { name: /我/ });
    await hover(el);
    await act(async () => { vi.advanceTimersByTime(300); });
    await leave(el);
    expect(peek).not.toHaveBeenCalled(); // a quick pass is free
    await hover(el);
    await act(async () => { vi.advanceTimersByTime(650); });
    expect(peek).toHaveBeenCalledTimes(1);
    expect(peek).toHaveBeenCalledWith('w00003', 'test');
  });

  it('moving to the next word switches without the full delay; click pins until Esc / click outside', async () => {
    const { engine, peek, ui } = setup();
    ui(<p><WordRuby word={word(engine, 'w00010')} /><WordRuby word={word(engine, 'w00009')} /><span>outside</span></p>);
    const [tea, drink] = [screen.getByRole('button', { name: /茶/ }), screen.getByRole('button', { name: /喝/ })];
    await hover(tea);
    expect(screen.getByRole('dialog').textContent).toContain('tea');
    await act(async () => { fireEvent.pointerLeave(tea, mouse); fireEvent.pointerEnter(drink, mouse); vi.advanceTimersByTime(80); });
    expect(screen.getByRole('dialog').textContent).toContain('drink');
    await click(drink); // pins (喝 is faint → the click counts as a peek)
    expect(peek).toHaveBeenCalledWith('w00009', 'test');
    await leave(drink, 500);
    expect(screen.getByRole('dialog')).toBeTruthy(); // pinned: leaving doesn't close
    await hover(tea);
    expect(screen.getByRole('dialog').textContent).toContain('drink'); // nor does hovering another word
    await act(async () => { fireEvent.pointerDown(screen.getByText('outside'), mouse); });
    expect(screen.queryByRole('dialog')).toBeNull();
    await click(tea);
    expect(screen.getByRole('dialog')).toBeTruthy();
    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('word bubble · keyboard and touch', () => {
  it('words are focusable; Enter opens with focus inside; Esc closes and returns focus', async () => {
    const { engine, ui } = setup();
    ui(<WordRuby word={word(engine, 'w00010')} />);
    const el = screen.getByRole('button', { name: /茶/ });
    expect(el.tabIndex).toBe(0);
    el.focus();
    await act(async () => { fireEvent.keyDown(el, { key: 'Enter' }); });
    const bubble = screen.getByRole('dialog');
    expect(bubble.contains(document.activeElement)).toBe(true);
    expect(el.getAttribute('aria-expanded')).toBe('true');
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(el);
  });

  it('tap opens, tap elsewhere closes', async () => {
    const { engine, ui } = setup();
    ui(<p><WordRuby word={word(engine, 'w00010')} /><span>elsewhere</span></p>);
    const el = screen.getByRole('button', { name: /茶/ });
    await act(async () => { fireEvent.pointerDown(el, { pointerType: 'touch' }); fireEvent.pointerUp(el, { pointerType: 'touch' }); });
    expect(screen.getByRole('dialog')).toBeTruthy();
    await act(async () => { fireEvent.pointerDown(screen.getByText('elsewhere'), { pointerType: 'touch' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('word bubble · content', () => {
  it('a non-list Han token shows character rows only (no marks, no Open word)', async () => {
    const { ui } = setup();
    ui(<Ruby text="茶喝" syl={['chá', 'hē']} tones={[2, 1]} />);
    await click(screen.getByRole('button', { name: /茶喝/ }));
    const bubble = screen.getByRole('dialog');
    expect(bubble.querySelectorAll('.chars li')).toHaveLength(2);
    expect(bubble.textContent).toContain('Not in the word list');
    expect(screen.queryByRole('button', { name: 'Know' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Open word/ })).toBeNull();
  });

  it('a single character shows its reading and meaning', async () => {
    const { ui } = setup();
    ui(<HanziText text="茶" />);
    await click(screen.getByRole('button', { name: /茶/ }));
    const bubble = screen.getByRole('dialog');
    expect(bubble.textContent).toContain('chá');
    expect(bubble.textContent).toContain('tea');
  });

  it('the scope can disable the bubble for one word, or hide its marks', async () => {
    const { engine, ui } = setup();
    ui(<>
      <BubbleScope disable="w00010"><WordRuby word={word(engine, 'w00010')} /></BubbleScope>
      <BubbleScope hideMarks="w00009"><WordRuby word={word(engine, 'w00009')} /></BubbleScope>
    </>);
    await click(screen.getByText('茶').closest('.w')!); // faint: a click only brightens it
    expect(screen.queryByRole('dialog')).toBeNull();
    await click(screen.getByRole('button', { name: /喝/ }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Know' })).toBeNull();
  });
});

describe('word bubble · marks', () => {
  it("Know / Don't know call engine.mark, show the state and color the word", async () => {
    const { engine, mark, ui } = setup();
    ui(<WordRuby word={word(engine, 'w00014')} />); // 計程車, no card
    const el = screen.getByRole('button', { name: /計程車/ });
    await click(el);
    const know = screen.getByRole('button', { name: 'Know' });
    const dont = screen.getByRole('button', { name: "Don't know" });
    expect(know.getAttribute('aria-pressed')).toBe('false');
    await act(async () => { fireEvent.click(dont); });
    expect(mark).toHaveBeenCalledWith('w00014', false, 'test');
    expect(screen.getByRole('button', { name: "Don't know" }).getAttribute('aria-pressed')).toBe('true');
    expect(el.className).toContain('mk-unknown');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Know' })); });
    expect(el.className).toContain('mk-known');
    expect(screen.getByRole('button', { name: 'Know' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('word colors can be turned off (the mark stays)', async () => {
    const { engine, ui } = setup({ wordColors: false });
    await engine.mark('w00014', false, 'x');
    ui(<WordRuby word={word(engine, 'w00014')} />);
    const el = screen.getByRole('button', { name: /計程車/ });
    expect(el.className).not.toContain('mk-');
    expect(engine.markOf('w00014')).toBe('unknown');
  });
});
