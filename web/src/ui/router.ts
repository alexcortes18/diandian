// Hash routes (CONTRACTS §6), no router library.
import { useEffect, useState } from 'react';
import type { Deck, LevelIndex, SessionMode, Skill } from '../engine/types';

export type Route =
  | { name: 'today' }
  /** §11 The Cards tab: the deck library (Anki home). */
  | { name: 'decks' }
  /** My words: every started word as a small card, in a grid (Cards tab). `#/words?f=learning&s=strong`. */
  | { name: 'words'; filter?: WordsFilter; sort?: WordsSort }
  | { name: 'practice' }
  | { name: 'talk'; scenario?: string }
  | { name: 'progress' }
  | { name: 'level' }
  | { name: 'settings' }
  /** §12 Users (admin only, not in the nav). */
  | { name: 'admin' }
  | { name: 'session'; mode: SessionMode }
  /** Cards (§10): `#/cards`, `#/cards?deck=red`, `#/cards?deck=level&level=2`, `#/cards?deck=topic&topic=飲食`,
   *  `#/cards?deck=read` (⑫ Read sentences). */
  | { name: 'cards'; deck: Deck }
  | { name: 'word'; id: string; say?: boolean }
  | { name: 'summary' }
  | { name: 'placement'; skills?: Skill[]; restart?: boolean }
  | { name: 'welcome' };

const SKILLS: Skill[] = ['listening', 'reading', 'speaking', 'writing'];

/** My words filters: Known (default) · Learning · Red (marked Don't know) · All started. */
export type WordsFilter = 'known' | 'learning' | 'red' | 'started';
export const WORDS_FILTERS: readonly WordsFilter[] = ['known', 'learning', 'red', 'started'];
/** My words order: by level (list order, default) · strongest first · next review first. */
export type WordsSort = 'level' | 'strong' | 'due';
export const WORDS_SORTS: readonly WordsSort[] = ['level', 'strong', 'due'];

/** `#/words`, `#/words?f=red`, `#/words?f=started&s=strong` (defaults left out). */
export function wordsHash(filter: WordsFilter = 'known', sort: WordsSort = 'level'): string {
  const q = [filter !== 'known' ? `f=${filter}` : '', sort !== 'level' ? `s=${sort}` : ''].filter(Boolean).join('&');
  return q ? `#/words?${q}` : '#/words';
}

/** `#/placement?skills=writing,reading` → the skills to test (unknown names dropped). */
function skillsParam(query: string): Skill[] | undefined {
  const m = /(?:^|&)skills=([^&]*)/.exec(query);
  if (!m) return undefined;
  const list = decodeURIComponent(m[1]).split(',').filter((s): s is Skill => SKILLS.includes(s as Skill));
  return list.length ? list : undefined;
}

const MODES: SessionMode[] = ['review', 'new', 'speaking', 'cloze', 'listening', 'mixed', 'verify', 'cards'];

function param(query: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|&)${name}=([^&]*)`).exec(query);
  return m ? decodeURIComponent(m[1]) : undefined;
}

/** `deck=red` / `deck=read` / `deck=level&level=2` / `deck=topic&topic=…` → a Deck (anything else: today). */
export function deckParam(query: string): Deck {
  const kind = param(query, 'deck');
  if (kind === 'red') return { kind: 'red' };
  if (kind === 'read') return { kind: 'read' };
  if (kind === 'level') {
    const l = Number(param(query, 'level'));
    if (Number.isInteger(l) && l >= 0 && l <= 6) return { kind: 'level', level: l as LevelIndex };
  }
  if (kind === 'topic') { const t = param(query, 'topic'); if (t) return { kind: 'topic', topic: t }; }
  return { kind: 'today' };
}

/** The Cards session for a deck. */
export function cardsHash(deck: Deck = { kind: 'today' }): string {
  switch (deck.kind) {
    case 'today': return '#/cards';
    case 'red': return '#/cards?deck=red';
    case 'read': return '#/cards?deck=read';
    case 'level': return `#/cards?deck=level&level=${deck.level}`;
    case 'topic': return `#/cards?deck=topic&topic=${encodeURIComponent(deck.topic)}`;
  }
}

export function parseRoute(hash: string): Route {
  const [path, query = ''] = hash.replace(/^#\/?/, '').split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  const [head, a, b] = parts;
  switch (head) {
    case 'practice': return { name: 'practice' };
    case 'decks': return { name: 'decks' };
    case 'words': {
      const f = param(query, 'f') as WordsFilter | undefined;
      const so = param(query, 's') as WordsSort | undefined;
      return {
        name: 'words',
        ...(f && WORDS_FILTERS.includes(f) ? { filter: f } : {}),
        ...(so && WORDS_SORTS.includes(so) ? { sort: so } : {}),
      };
    }
    case 'talk': return a ? { name: 'talk', scenario: a } : { name: 'talk' };
    case 'progress': return { name: 'progress' };
    case 'settings': return { name: 'settings' };
    case 'admin': return { name: 'admin' };
    case 'summary': return { name: 'summary' };
    case 'welcome': return { name: 'welcome' };
    case 'level': return { name: 'level' };
    case 'cards': return { name: 'cards', deck: deckParam(query) };
    case 'placement': {
      const skills = skillsParam(query);
      const restart = /(?:^|&)restart=1(?:&|$)/.test(query);
      return { name: 'placement', ...(skills ? { skills } : {}), ...(restart ? { restart } : {}) };
    }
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
    case 'cards': return cardsHash(r.deck);
    case 'words': return wordsHash(r.filter, r.sort);
    case 'word': return `#/word/${encodeURIComponent(r.id)}${r.say ? '/say' : ''}`;
    case 'placement': return placementHash(r.skills, r.restart);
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

/** Where a Today step opens. Review and New words both open the Cards session (deck today, §10). */
export function stepHash(step: 'review' | 'new' | 'speaking' | 'talk', scenario?: string): string {
  if (step === 'talk') return scenario ? `#/talk/${scenario}` : '#/talk';
  if (step === 'review' || step === 'new') return '#/cards';
  return `#/session/${step}`;
}

/** The level test for some skills (all when none given); `restart` discards a paused one. */
export function placementHash(skills?: Skill[], restart?: boolean): string {
  const q = [skills?.length ? `skills=${skills.join(',')}` : '', restart ? 'restart=1' : ''].filter(Boolean).join('&');
  return q ? `#/placement?${q}` : '#/placement';
}
