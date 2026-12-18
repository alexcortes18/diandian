// Engine access for screens: one React context + small hooks.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Engine, Settings } from '../engine/types';

interface Ctx { engine: Engine; version: number }
const EngineCtx = createContext<Ctx | null>(null);

/** Subscribes once to `engine.subscribe`; every change bumps `version`, so readers re-render. */
export function EngineProvider({ engine, children }: { engine: Engine; children: ReactNode }) {
  const [version, setVersion] = useState(0);
  useEffect(() => engine.subscribe(() => setVersion((v) => v + 1)), [engine]);
  return <EngineCtx.Provider value={{ engine, version }}>{children}</EngineCtx.Provider>;
}

export function useEngine(): Engine {
  const c = useContext(EngineCtx);
  if (!c) throw new Error('useEngine() outside <EngineProvider>');
  return c.engine;
}

/** Changes whenever the engine fires `subscribe`. Use as an effect dependency. */
export function useEngineVersion(): number {
  return useContext(EngineCtx)?.version ?? 0;
}

export function useSettings(): Settings {
  const engine = useEngine();
  useEngineVersion();
  return engine.settings();
}

export interface Query<T> { data: T | undefined; loading: boolean; error: unknown; reload: () => void }

/**
 * Runs an async engine read and re-runs it after every engine change.
 * Keeps the previous data while reloading, so nothing flickers.
 */
export function useEngineQuery<T>(fn: (e: Engine) => Promise<T>, deps: unknown[] = []): Query<T> {
  const engine = useEngine();
  const version = useEngineVersion();
  const [state, setState] = useState<{ data: T | undefined; loading: boolean; error: unknown }>({ data: undefined, loading: true, error: null });
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    fnRef.current(engine).then(
      (data) => { if (live) setState({ data, loading: false, error: null }); },
      (error) => { if (live) setState((s) => ({ ...s, loading: false, error })); },
    );
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, version, tick, ...deps]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}
