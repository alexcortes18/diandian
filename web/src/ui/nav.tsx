// Navigation (CONTRACTS §11). Phone tab bar (5): Home · Cards · Practice · Talk · Level.
// Mac sidebar: Home · Cards · Practice · Talk · Progress · Level · Search ⌘K · Settings.
// Home keeps the #/today route; the Cards tab is #/decks.
import type { MouseEvent } from 'react';
import { Icon } from './icons';
import { navigate } from './router';

export type TabKey = 'today' | 'decks' | 'practice' | 'talk' | 'level' | 'progress';

interface Item { key: TabKey; label: string; icon: string }
const HOME: Item = { key: 'today', label: 'Home', icon: 'today' };
const CARDS: Item = { key: 'decks', label: 'Cards', icon: 'cards' };
const PRACTICE: Item = { key: 'practice', label: 'Practice', icon: 'practice' };
const TALK: Item = { key: 'talk', label: 'Talk', icon: 'talk' };
const PROGRESS: Item = { key: 'progress', label: 'Progress', icon: 'progress' };
const LEVEL: Item = { key: 'level', label: 'Level', icon: 'level' };

const TABS: Item[] = [HOME, CARDS, PRACTICE, TALK, LEVEL];
const SIDE: Item[] = [HOME, CARDS, PRACTICE, TALK, PROGRESS, LEVEL];

function go(e: MouseEvent, hash: string) {
  if (e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  navigate(hash);
}

export function Tabbar({ active }: { active: TabKey | null }) {
  return (
    <nav className="tabbar" aria-label="Main">
      {TABS.map(({ key, label, icon }) => (
        <a key={key} href={`#/${key}`} className="tab press" aria-current={key === active ? 'page' : undefined} onClick={(e) => go(e, `#/${key}`)}>
          <Icon name={icon} size={24} />{label}
        </a>
      ))}
    </nav>
  );
}

export function Sidebar({ active, onSearch }: { active: TabKey | 'settings' | null; onSearch: () => void }) {
  return (
    <aside className="sidebar" aria-label="Main">
      <a href="#/today" className="brand" onClick={(e) => go(e, '#/today')} aria-label="點點 Diǎndiǎn, Home">
        <span className="logo" aria-hidden="true"><i /><i /></span><b>點點</b>
      </a>
      <nav className="nav">
        {SIDE.map(({ key, label, icon }) => (
          <a key={key} href={`#/${key}`} aria-current={key === active ? 'page' : undefined} onClick={(e) => go(e, `#/${key}`)}>
            <Icon name={icon} size={20} />{label}
          </a>
        ))}
        <button type="button" onClick={onSearch}><Icon name="search" size={20} />Search<span className="kbd">⌘K</span></button>
      </nav>
      <nav className="nav bottom">
        <a href="#/settings" aria-current={active === 'settings' ? 'page' : undefined} onClick={(e) => go(e, '#/settings')}>
          <Icon name="settings" size={20} />Settings
        </a>
      </nav>
    </aside>
  );
}
