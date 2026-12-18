// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Engine } from '../engine/types';
import { EngineProvider } from './engine-context';
import { createMockEngine } from './mock-engine';
import { PeekProvider, Ruby, WordRuby } from './ruby';

afterEach(cleanup);

function setup(patch: Parameters<Engine['setSettings']>[0] = {}) {
  const engine = createMockEngine({ latency: 0, persist: false });
  void engine.setSettings(patch);
  const peek = vi.spyOn(engine, 'peek');
  const ui = (node: React.ReactNode) => render(<EngineProvider engine={engine}><PeekProvider>{node}</PeekProvider></EngineProvider>);
  return { engine, peek, ui };
}

const word = (engine: Engine, id: string) => engine.word(id)!;

describe('Ruby support states', () => {
  it('shows full, faint and hidden pinyin from the engine (Auto mode)', () => {
    const { engine, ui } = setup();
    const { container } = ui(<p>
      <WordRuby word={word(engine, 'w00011')} />{/* 朋友: learning → full */}
      <WordRuby word={word(engine, 'w00005')} />{/* 不: S 8 d → faint */}
      <WordRuby word={word(engine, 'w00003')} />{/* 我: S 40 d → none */}
    </p>);
    const supports = [...container.querySelectorAll('.w')].map((el) => el.getAttribute('data-support'));
    expect(supports).toEqual(['full', 'faint', 'none']);
    // hidden pinyin keeps its space: the <rt> is still rendered
    expect(container.querySelectorAll('.w.s-none rt')).toHaveLength(1);
    expect(container.querySelector('.w.s-none rt')!.textContent).toBe('wǒ');
  });

  it('colors each syllable by tone', () => {
    const { engine, ui } = setup();
    const { container } = ui(<WordRuby word={word(engine, 'w00015')} />);
    expect([...container.querySelectorAll('ruby')].map((r) => r.className)).toEqual(['r2', 'r4']);
  });

  it('拼 shows everything and 字 hides everything', () => {
    const a = setup({ readingMode: 'pinyin' });
    const r1 = a.ui(<WordRuby word={word(a.engine, 'w00003')} />);
    expect(r1.container.querySelector('.w')!.getAttribute('data-support')).toBe('full');
    cleanup();
    const b = setup({ readingMode: 'hanzi' });
    const r2 = b.ui(<WordRuby word={word(b.engine, 'w00011')} />);
    expect(r2.container.querySelector('.w')!.getAttribute('data-support')).toBe('none');
  });

  it('renders zhuyin when that script is chosen', () => {
    const { engine, ui } = setup({ script: 'zhuyin' });
    const { container } = ui(<WordRuby word={word(engine, 'w00012')} />);
    expect(container.querySelectorAll('ruby')).toHaveLength(0);
    expect(container.querySelector('.zc.t5 .nd')).not.toBeNull(); // 字 zi: neutral tone dot
    expect(container.textContent).toContain('ㄇㄧㄥ');
  });

  it('text without readings renders plain', () => {
    const { ui } = setup();
    const { container } = ui(<Ruby text="。" />);
    expect(container.querySelector('ruby')).toBeNull();
    expect(container.textContent).toBe('。');
  });
});

describe('peek', () => {
  it('tapping a hidden word opens the bubble with pinyin + meaning and records a peek', async () => {
    const { engine, peek, ui } = setup();
    ui(<div data-peek-context="cloze"><WordRuby word={word(engine, 'w00003')} /></div>);
    const el = screen.getByRole('button', { name: /我, show reading/ });
    await act(async () => { fireEvent.pointerDown(el); fireEvent.pointerUp(el); });
    const bubble = screen.getByRole('dialog');
    expect(bubble.textContent).toContain('wǒ');
    expect(bubble.textContent).toContain('I; me');
    expect(screen.getByRole('button', { name: /Open word/ })).toBeTruthy();
    expect(peek).toHaveBeenCalledWith('w00003', 'cloze');
    expect(el.className).toContain('peek');
  });

  it('a tap on a faint word brightens it and opens the bubble (a peek); holding also opens', async () => {
    vi.useFakeTimers();
    try {
      const { engine, peek, ui } = setup();
      ui(<WordRuby word={word(engine, 'w00005')} />);
      const el = screen.getByRole('button', { name: /不/ });
      await act(async () => { fireEvent.pointerDown(el); fireEvent.pointerUp(el); });
      expect(el.className).toContain('bright');
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(peek).toHaveBeenCalledTimes(1);
      // tapping it again closes it
      await act(async () => { fireEvent.pointerDown(el); fireEvent.pointerUp(el); });
      expect(screen.queryByRole('dialog')).toBeNull();
      await act(async () => { fireEvent.pointerDown(el); vi.advanceTimersByTime(400); });
      expect(screen.getByRole('dialog')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Escape closes the bubble', async () => {
    const { engine, ui } = setup();
    ui(<WordRuby word={word(engine, 'w00003')} />);
    const el = screen.getByRole('button', { name: /我/ });
    await act(async () => { fireEvent.pointerDown(el); fireEvent.pointerUp(el); });
    expect(screen.getByRole('dialog')).toBeTruthy();
    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
