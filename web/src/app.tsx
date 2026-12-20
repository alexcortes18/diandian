// App shell: engine init, hash routes, phone layout (bottom tabs) and Mac layout (sidebar, ⌘K search).
// Every screen, Cards sessions included, runs in the main area (§11: no side panel).
import { useEffect, useState } from 'react';
import type { Engine } from './engine/types';
import { isSignedIn } from './ui/auth';
import { EngineProvider, useEngine, useSettings } from './ui/engine-context';
import { MAC, useMedia } from './ui/media';
import { Sidebar, Tabbar, type TabKey } from './ui/nav';
import { WordBubbleProvider } from './ui/ruby';
import { ThemeSync } from './ui/theme';
import { navigate, useRoute, type Route } from './ui/router';
import { CardsSession } from './screens/cards-session';
import { DecksScreen } from './screens/decks';
import { LevelScreen } from './screens/level';
import { PlacementScreen } from './screens/placement';
import { PracticeScreen } from './screens/practice';
import { ProgressScreen, WordSearch } from './screens/progress';
import { AdminScreen } from './screens/admin';
import { SessionScreen } from './screens/session';
import { SettingsScreen } from './screens/settings';
import { SignInScreen } from './screens/signin';
import { SummaryScreen } from './screens/summary';
import { TalkScreen } from './screens/talk';
import { TodayScreen } from './screens/today';
import { WordScreen } from './screens/word';
import { WordsScreen } from './screens/words';

export function App({ engine }: { engine: Engine }) {
  const [state, setState] = useState<'loading' | 'ready' | Error>('loading');
  useEffect(() => {
    let live = true;
    engine.init().then(() => live && setState('ready'), (e) => live && setState(e instanceof Error ? e : new Error(String(e))));
    return () => { live = false; };
  }, [engine]);

  if (state === 'loading') return <div className="splash" aria-busy="true"><div className="logo-word">點<i>點</i></div></div>;
  if (state instanceof Error) {
    return (
      <div className="splash">
        <div className="center-msg">
          <b>Couldn't open 點點</b>
          <span>{state.message}</span>
          <button type="button" className="text-btn accent" onClick={() => location.reload()}>Try again</button>
        </div>
      </div>
    );
  }
  return (
    <EngineProvider engine={engine}>
      <ThemeSync />
      <WordBubbleProvider>
        <Shell />
      </WordBubbleProvider>
    </EngineProvider>
  );
}

function tabOf(r: Route): TabKey | 'settings' | null {
  switch (r.name) {
    case 'today': case 'decks': case 'practice': case 'progress': case 'level': case 'settings': return r.name;
    case 'admin': return 'settings';
    case 'talk': return 'talk';
    case 'cards': return 'decks'; // a Cards session belongs to the Cards tab (Mac sidebar)
    case 'words': return 'decks'; // My words is part of the Cards tab
    default: return null;
  }
}

/** Screens that show the phone tab bar. Sessions, word detail, chat and summary are full screen. */
function hasTabbar(r: Route): boolean {
  return r.name === 'today' || r.name === 'decks' || r.name === 'words' || r.name === 'practice' || r.name === 'progress'
    || r.name === 'level' || (r.name === 'talk' && !r.scenario);
}

export function Shell() {
  const route = useRoute();
  const settings = useSettings();
  const mac = useMedia(MAC);
  const [search, setSearch] = useState(false);

  // Signed out → the sign-in screen only (#/welcome). Signed in → never back to it.
  const signedIn = isSignedIn(settings);
  useEffect(() => {
    if (!signedIn && route.name !== 'welcome') navigate('#/welcome', { replace: true });
    if (signedIn && route.name === 'welcome') navigate('#/today', { replace: true });
  }, [signedIn, route.name]);

  // New screen → top of the page.
  const key = JSON.stringify(route);
  useEffect(() => { window.scrollTo(0, 0); }, [key]);

  // ⌘K / Ctrl+K searches.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setSearch((v) => !v); }
      else if (e.key === 'Escape') setSearch(false);
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);
  useEffect(() => { setSearch(false); }, [key]);

  if (!signedIn) return <SignInScreen />;
  if (route.name === 'welcome') return null; // redirecting to Today

  const tab = tabOf(route);
  const screen = <Screen route={route} />;
  return (
    <div className={`shell${mac ? ' has-nav' : ''}`}>
      {mac && <Sidebar active={tab} onSearch={() => setSearch(true)} />}
      <main className="main" key={route.name === 'session' || route.name === 'cards' ? key : route.name}>{screen}</main>
      {!mac && hasTabbar(route) && <Tabbar active={tab === 'settings' ? null : tab} />}
      {search && <SearchOverlay onClose={() => setSearch(false)} />}
    </div>
  );
}

function Screen({ route }: { route: Route }) {
  switch (route.name) {
    case 'today': return <TodayScreen />;
    case 'decks': return <DecksScreen />;
    case 'words': return <WordsScreen filter={route.filter} sort={route.sort} />;
    case 'practice': return <PracticeScreen />;
    case 'talk': return <TalkScreen key={route.scenario ?? 'list'} scenario={route.scenario} />;
    case 'progress': return <ProgressScreen />;
    case 'settings': return <SettingsScreen />;
    case 'admin': return <AdminScreen />;
    case 'session': return <SessionScreen key={route.mode} mode={route.mode} />;
    case 'cards': return <CardsSession key={JSON.stringify(route.deck)} deck={route.deck} />;
    case 'word': return <WordScreen key={route.id + (route.say ? ':say' : '')} id={route.id} say={route.say} />;
    case 'summary': return <SummaryScreen />;
    case 'level': return <LevelScreen />;
    case 'placement': return <PlacementScreen key={(route.skills ?? []).join(',')} skills={route.skills} restart={route.restart} />;
    case 'welcome': return null;
  }
}

function SearchOverlay({ onClose }: { onClose: () => void }) {
  useEngine();
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Search words" onPointerDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="box"><WordSearch autoFocus onPick={onClose} /></div>
    </div>
  );
}
