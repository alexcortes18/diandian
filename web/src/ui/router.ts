// Hash routes (CONTRACTS §6), no router library.
import { useEffect, useState } from 'react';
import type { SessionMode } from '../engine/types';

export type Route =
  | { name: 'today' }
  | { name: 'practice' }
  | { name: 'talk'; scenario?: string }
  | { name: 'progress' }
  | { name: 'settings' }
  | { name: 'session'; mode: SessionMode }
  | { name: 'word'; id: string; say?: boolean }
  | { name: 'summary' }
  | { name: 'placement' }
  | { name: 'welcome' };

const MODES: SessionMode[] = ['review', 'new', 'speaking', 'cloze', 'listening', 'mixed', 'verify'];

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const [head, a, b] = parts;
  switch (head) {
    case 'practice': return { name: 'practice' };
    case 'talk': return a ? { name: 'talk', scenario: a } : { name: 'talk' };
    case 'progress': return { name: 'progress' };
    case 'settings': return { name: 'settings' };
    case 'summary': return { name: 'summary' };
    case 'welcome': return { name: 'welcome' };
    case 'placement': return { name: 'placement' };
    case 'session':
      return MODES.includes(a as SessionMode) ? { name: 'session', mode: a as SessionMode } : { name: 'today' };
    case 'word':
      return a ? { name: 'word', id: a, say: b === 'say' } : { name: 'today' };
    default: return { name: 'today' };
  }
}

export function routeToHash(r: Route): string {
  switch (r.name) {
    case 'talk': return r.scenario ? `#/talk/${encodeURIComponent(r.scenario)}` : '#/talk';
    case 'session': return `#/session/${r.mode}`;
    case 'word': return `#/word/${encodeURIComponent(r.id)}${r.say ? '/say' : ''}`;
    default: return `#/${r.name}`;
  }
}

/** Go to a hash path, e.g. navigate('#/today'). `replace` keeps the back stack short (sessions → summary). */
export function navigate(hash: string, opts: { replace?: boolean } = {}) {
  if (typeof window === 'undefined') return;
  const url = window.location.href.replace(/#.*$/, '') + hash;
  if (opts.replace) window.history.replaceState(window.history.state, '', url);
  else if (window.location.hash !== hash) window.history.pushState({ inApp: true }, '', url);
  else return;
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

/** Back if the current entry was pushed inside the app, else to `fallback`
 *  (Home Screen apps have no browser back button, so Back must never leave the app). */
export function goBack(fallback = '#/today') {
  const st = window.history.state as { inApp?: boolean } | null;
  if (st?.inApp) window.history.back();
  else navigate(fallback, { replace: true });
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseRoute(typeof window === 'undefined' ? '' : window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', on);
    window.addEventListener('popstate', on);
    on();
    return () => { window.removeEventListener('hashchange', on); window.removeEventListener('popstate', on); };
  }, []);
  return route;
}

export function stepHash(step: 'review' | 'new' | 'speaking' | 'talk', scenario?: string): string {
  if (step === 'talk') return scenario ? `#/talk/${scenario}` : '#/talk';
  return `#/session/${step}`;
}
