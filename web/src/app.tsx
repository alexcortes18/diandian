// App shell: engine init, hash routes, phone layout (bottom tabs) and Mac layout (sidebar, ⌘K search).
import { useEffect, useState } from 'react';
import type { Engine } from './engine/types';
import { EngineProvider, useEngine, useSettings } from './ui/engine-context';
import { MAC, useMedia } from './ui/media';
import { Sidebar, Tabbar, type TabKey } from './ui/nav';
import { PeekProvider } from './ui/ruby';
import { navigate, useRoute, type Route } from './ui/router';
import { PracticeScreen } from './screens/practice';
import { ProgressScreen, WordSearch } from './screens/progress';
import { SessionScreen } from './screens/session';
import { SettingsScreen } from './screens/settings';
import { SummaryScreen } from './screens/summary';
import { TalkScreen } from './screens/talk';
import { TodayScreen } from './screens/today';
import { WelcomeScreen } from './screens/welcome';
import { WordScreen } from './screens/word';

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
      <PeekProvider>
        <Shell />
      </PeekProvider>
    </EngineProvider>
  );
}

function tabOf(r: Route): TabKey | 'settings' | null {
  switch (r.name) {
    case 'today': case 'practice': case 'progress': case 'settings': return r.name;
    case 'talk': return 'talk';
    default: return null;
  }
}

/** Screens that show the phone tab bar. Sessions, word detail, chat and summary are full screen. */
function hasTabbar(r: Route): boolean {
  return r.name === 'today' || r.name === 'practice' || r.name === 'progress' || (r.name === 'talk' && !r.scenario);
}

export function Shell() {
  const route = useRoute();
  const settings = useSettings();
  const mac = useMedia(MAC);
  const [search, setSearch] = useState(false);

  // First run → Welcome.
  useEffect(() => {
    if (!settings.onboarded && route.name !== 'welcome') navigate('#/welcome', { replace: true });
    if (settings.onboarded && route.name === 'welcome') navigate('#/today', { replace: true });
  }, [settings.onboarded, route.name]);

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

  if (route.name === 'welcome' || !settings.onboarded) return <WelcomeScreen />;

  const tab = tabOf(route);
  const screen = <Screen route={route} />;
  return (
    <div className={`shell${mac ? ' has-nav' : ''}`}>
      {mac && <Sidebar active={tab} onSearch={() => setSearch(true)} />}
      <main className="main" key={route.name === 'session' ? key : route.name}>{screen}</main>
      {!mac && hasTabbar(route) && <Tabbar active={tab === 'settings' ? null : tab} />}
      {search && <SearchOverlay onClose={() => setSearch(false)} />}
    </div>
  );
}

function Screen({ route }: { route: Route }) {
  switch (route.name) {
    case 'today': return <TodayScreen />;
    case 'practice': return <PracticeScreen />;
    case 'talk': return <TalkScreen key={route.scenario ?? 'list'} scenario={route.scenario} />;
    case 'progress': return <ProgressScreen />;
    case 'settings': return <SettingsScreen />;
    case 'session': return <SessionScreen key={route.mode} mode={route.mode} />;
    case 'word': return <WordScreen key={route.id + (route.say ? ':say' : '')} id={route.id} say={route.say} />;
    case 'summary': return <SummaryScreen />;
    case 'welcome': return <WelcomeScreen />;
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
