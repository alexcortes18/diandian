// Phone tab bar (5 tabs: Today · Practice · Talk · Level · Progress) and Mac sidebar (D1; Level between Progress and Search).
import type { MouseEvent } from 'react';
import { Icon } from './icons';
import { navigate } from './router';

export type TabKey = 'today' | 'practice' | 'talk' | 'level' | 'progress';
const TABS: [TabKey, string][] = [['today', 'Today'], ['practice', 'Practice'], ['talk', 'Talk'], ['level', 'Level'], ['progress', 'Progress']];
const SIDE: [TabKey, string][] = [['today', 'Today'], ['practice', 'Practice'], ['talk', 'Talk'], ['progress', 'Progress'], ['level', 'Level']];

function go(e: MouseEvent, hash: string) {
  if (e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  navigate(hash);
}

export function Tabbar({ active }: { active: TabKey | null }) {
  return (
    <nav className="tabbar" aria-label="Main">
      {TABS.map(([k, label]) => (
        <a key={k} href={`#/${k}`} className="tab press" aria-current={k === active ? 'page' : undefined} onClick={(e) => go(e, `#/${k}`)}>
          <Icon name={k} size={24} />{label}
        </a>
      ))}
    </nav>
  );
}

export function Sidebar({ active, onSearch }: { active: TabKey | 'settings' | null; onSearch: () => void }) {
  return (
    <aside className="sidebar" aria-label="Main">
      <a href="#/today" className="brand" onClick={(e) => go(e, '#/today')} aria-label="點點 Diǎndiǎn, Today">
        <span className="logo" aria-hidden="true"><i /><i /></span><b>點點</b>
      </a>
      <nav className="nav">
        {SIDE.map(([k, label]) => (
          <a key={k} href={`#/${k}`} aria-current={k === active ? 'page' : undefined} onClick={(e) => go(e, `#/${k}`)}>
            <Icon name={k} size={20} />{label}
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
