import { useEffect, useState } from 'react';

/** True while the media query matches (e.g. the Mac layout or the wide Today panel). */
export function useMedia(query: string): boolean {
  const get = () => typeof window !== 'undefined' && !!window.matchMedia?.(query).matches;
  const [on, setOn] = useState(get);
  useEffect(() => {
    if (!window.matchMedia) return;
    const m = window.matchMedia(query);
    const fn = () => setOn(m.matches);
    fn();
    m.addEventListener?.('change', fn);
    return () => m.removeEventListener?.('change', fn);
  }, [query]);
  return on;
}

export const MAC = '(min-width: 760px)';
export const WIDE = '(min-width: 1180px)';
