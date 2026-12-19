// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { THEMES } from '../engine/types';
import { ThemePicker } from '../screens/settings';
import { EngineProvider } from './engine-context';
import { createMockEngine } from './mock-engine';
import { applyTheme, CANVAS, resolveTheme, THEME_KEY, ThemeSync } from './theme';

const CSS = readFileSync(resolve(__dirname, '../styles.css'), 'utf8');

/** The top-level theme blocks of styles.css: selector → body. */
function themeBlocks(): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of CSS.matchAll(/^(:root, )?\[data-theme="(\w+)"\] \{([^}]*)\}/gm)) out.set(m[2], m[3]);
  return out;
}

/** A fake matchMedia whose dark-mode answer can change. */
function fakeDark(initial: boolean) {
  let dark = initial;
  const listeners = new Set<() => void>();
  window.matchMedia = vi.fn((q: string) => ({
    get matches() { return q.includes('dark') ? dark : false; },
    media: q, onchange: null,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return { set(v: boolean) { dark = v; listeners.forEach((fn) => fn()); }, listeners };
}

afterEach(() => { cleanup(); localStorage.clear(); delete document.documentElement.dataset.theme; });

describe('resolveTheme', () => {
  it('passes the four themes through, Auto follows the system, anything else is Paper', () => {
    expect(resolveTheme('paper')).toBe('paper');
    expect(resolveTheme('mist')).toBe('mist');
    expect(resolveTheme('white')).toBe('white');
    expect(resolveTheme('night')).toBe('night');
    expect(resolveTheme('auto', false)).toBe('paper');
    expect(resolveTheme('auto', true)).toBe('night');
    expect(resolveTheme(undefined)).toBe('paper');
    expect(resolveTheme('sepia' as never)).toBe('paper');
  });
});

describe('applyTheme', () => {
  beforeEach(() => { fakeDark(false); });
  it('sets data-theme, the theme-color meta and the iOS status bar, and remembers the setting', () => {
    expect(applyTheme('night')).toBe('night');
    expect(document.documentElement.dataset.theme).toBe('night');
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content).toBe(CANVAS.night);
    expect(document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]')!.content).toBe('black-translucent');
    expect(localStorage.getItem(THEME_KEY)).toBe('night');
    applyTheme('mist');
    expect(document.documentElement.dataset.theme).toBe('mist');
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content).toBe(CANVAS.mist);
    expect(document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-status-bar-style"]')!.content).toBe('default');
  });
  it('stores Auto itself, so the next launch resolves it again', () => {
    expect(applyTheme('auto')).toBe('paper');
    expect(localStorage.getItem(THEME_KEY)).toBe('auto');
  });
});

describe('ThemeSync', () => {
  it('applies Settings.theme and follows the system while on Auto', async () => {
    const media = fakeDark(false);
    const engine = createMockEngine({ latency: 0, persist: false });
    await engine.init();
    await engine.setSettings({ theme: 'auto' });
    render(<EngineProvider engine={engine}><ThemeSync /></EngineProvider>);
    expect(document.documentElement.dataset.theme).toBe('paper');
    act(() => media.set(true));
    expect(document.documentElement.dataset.theme).toBe('night');
    await act(async () => { await engine.setSettings({ theme: 'white' }); });
    expect(document.documentElement.dataset.theme).toBe('white');
    expect(media.listeners.size).toBe(0); // stopped listening once off Auto
  });
});

describe('ThemePicker (Settings → Appearance)', () => {
  it('shows one radio per theme, each previewed in its own colors, and picks on tap', () => {
    const onChange = vi.fn();
    const { container } = render(<ThemePicker value="paper" onChange={onChange} />);
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(5);
    ['Paper', 'Mist', 'White', 'Night', 'Auto'].forEach((name, i) => expect(screen.getByRole('radio', { name })).toBe(radios[i]));
    expect(radios[0].getAttribute('aria-checked')).toBe('true');
    expect(radios.filter((r) => r.getAttribute('aria-checked') === 'true')).toHaveLength(1);
    expect([...container.querySelectorAll('.pv[data-theme]')].map((e) => e.getAttribute('data-theme')))
      .toEqual(['paper', 'mist', 'white', 'night', 'paper', 'night']);
    fireEvent.click(screen.getByRole('radio', { name: 'Night' }));
    expect(onChange).toHaveBeenCalledWith('night');
  });
});

describe('styles.css tokens (§11)', () => {
  it('has a complete block for every theme, with the same canvas as theme.ts', () => {
    const blocks = themeBlocks();
    const names = (b: string) => [...b.matchAll(/(--[\w-]+):/g)].map((m) => m[1]).sort();
    const paper = names(blocks.get('paper')!);
    for (const t of THEMES.filter((x) => x !== 'auto')) {
      const b = blocks.get(t);
      expect(b, t).toBeTruthy();
      expect(names(b!), t).toEqual(paper);
      expect(b!.match(/--bg: (#[0-9a-f]{6})/)![1], t).toBe(CANVAS[t as keyof typeof CANVAS]);
      expect(b, t).toMatch(/color-scheme: (light|dark)/);
    }
    for (const tok of ['--bg', '--card', '--soft', '--line', '--ink', '--ink2', '--ink3', '--accent', '--accent-soft', '--on-accent',
      '--good', '--good-soft', '--bad', '--bad-soft', '--warn', '--warn-soft', '--track', '--t1', '--t2', '--t3', '--t4', '--t5', '--shadow']) {
      expect(paper, tok).toContain(tok);
    }
  });

  it('names no raw color outside the theme blocks', () => {
    const rest = CSS.replace(/^(:root, )?\[data-theme="\w+"\] \{[^}]*\}/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(rest.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g)).toBeNull();
  });

  it('keeps raw colors out of the Cards and Settings screens', () => {
    for (const f of ['../screens/cards.tsx', '../screens/cards-session.tsx', '../screens/settings.tsx', './fun.tsx', './components.tsx', './ruby.tsx']) {
      const src = readFileSync(resolve(__dirname, f), 'utf8');
      expect(src.match(/['"`]#[0-9a-fA-F]{3,8}['"`]|rgba?\(/g), f).toBeNull();
    }
  });
});
