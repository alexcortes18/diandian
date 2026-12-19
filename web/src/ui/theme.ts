// Background themes (CONTRACTS §11): Paper (default), Mist, White, Night, and Auto (Paper by day, Night when the
// system is dark). The colors live in styles.css as tokens on [data-theme=…]; this file only picks the theme,
// sets data-theme on <html>, keeps the browser / iOS chrome in step, and remembers the choice for the next launch
// (index.html reads it before the first paint, so there is no flash).
import { useEffect } from 'react';
import type { Theme } from '../engine/types';
import { useSettings } from './engine-context';

export type ResolvedTheme = Exclude<Theme, 'auto'>;

/** localStorage key read by the inline script in index.html. Holds the setting itself ('auto' included). */
export const THEME_KEY = 'diandian.theme';
export const DARK_QUERY = '(prefers-color-scheme: dark)';

/** Canvas color per theme, for <meta name="theme-color">. Must match --bg in styles.css (a test checks). */
export const CANVAS: Record<ResolvedTheme, string> = {
  paper: '#f6f3ed',
  mist: '#f1f2f7',
  white: '#ffffff',
  night: '#0f1115',
};

/** The display names, in the order Settings shows them. */
export const THEME_LABEL: Record<Theme, string> = { paper: 'Paper', mist: 'Mist', white: 'White', night: 'Night', auto: 'Auto' };

function systemDark(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.(DARK_QUERY).matches;
}

/** 'auto' → Night when the system is dark, else Paper. Unknown values → Paper. */
export function resolveTheme(t: Theme | undefined | null, dark = systemDark()): ResolvedTheme {
  switch (t) {
    case 'mist': case 'white': case 'night': case 'paper': return t;
    case 'auto': return dark ? 'night' : 'paper';
    default: return 'paper';
  }
}

function meta(name: string): HTMLMetaElement {
  let m = document.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
  if (!m) {
    m = document.createElement('meta');
    m.name = name;
    document.head.appendChild(m);
  }
  return m;
}

/** Applies a theme to the page now. Returns the resolved theme. */
export function applyTheme(t: Theme | undefined | null): ResolvedTheme {
  const r = resolveTheme(t);
  if (typeof document === 'undefined') return r;
  const root = document.documentElement;
  if (root.dataset.theme !== r) root.dataset.theme = r;
  meta('theme-color').content = CANVAS[r];
  // iOS home-screen app: light status bar text over the dark canvas in Night, dark text otherwise.
  meta('apple-mobile-web-app-status-bar-style').content = r === 'night' ? 'black-translucent' : 'default';
  try { localStorage.setItem(THEME_KEY, t && t in THEME_LABEL ? t : 'paper'); } catch { /* private mode */ }
  return r;
}

/** Keeps <html data-theme> in step with Settings.theme, and with the system dark mode while on Auto. */
export function ThemeSync() {
  const { theme } = useSettings();
  useEffect(() => {
    applyTheme(theme);
    if (theme !== 'auto' || typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia(DARK_QUERY);
    const on = () => applyTheme('auto');
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, [theme]);
  return null;
}
