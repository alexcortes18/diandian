// The mockups' 24 px line icons (common.js), 1.8 px rounded strokes.
import type { ReactNode } from 'react';

const PATHS: Record<string, ReactNode> = {
  today: <path d="M4 11l8-7 8 7v9a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z" />,
  practice: <><rect x="4" y="4" width="16" height="16" rx="3" /><path d="M9 9h6M9 13h6M9 17h3" /></>,
  talk: <path d="M5 17l-1 4 4-2a9 9 0 1 0-3-2z" />,
  progress: <path d="M5 20V10M12 20V4M19 20v-7" />,
  /** Cards (§11): two stacked rounded cards. */
  cards: <><rect x="4" y="7.5" width="12" height="13.5" rx="2.5" /><path d="M8 7.5V5.5A2.5 2.5 0 0 1 10.5 3h7A2.5 2.5 0 0 1 20 5.5v9a2.5 2.5 0 0 1-2.5 2.5H16" /></>,
  /** XP: a small bolt. */
  bolt: <path d="M13.5 3L5.5 13.5h6l-1 7.5 8-10.5h-6z" />,
  /** Level: a small ladder (CEFR steps). */
  level: <path d="M7 3v18M17 3v18M7 7.5h10M7 12h10M7 16.5h10" />,
  undo: <><path d="M9 14L4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></>,
  keyboard: <><rect x="3" y="6" width="18" height="12" rx="2" /><path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10" /></>,
  back: <path d="M15 5l-7 7 7 7" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  mic: <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></>,
  sound: <><path d="M11 5L6 9H3v6h3l5 4z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 6a9 9 0 0 1 0 12" /></>,
  check: <path d="M5 12l5 5 9-10" />,
  chevron: <path d="M9 6l6 6-6 6" />,
  pen: <path d="M4 20l4-1 11-11-3-3L5 16z" />,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1" /></>,
  cloze: <><path d="M4 8h16M4 16h4M16 16h4" /><rect x="10" y="13" width="4" height="6" rx="1" /></>,
  lock: <><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="M20 20l-4.2-4.2" /></>,
  stop: <rect x="7" y="7" width="10" height="10" rx="2" />,
  send: <path d="M5 12h13M13 6l6 6-6 6" />,
  replay: <><path d="M4 12a8 8 0 1 0 2.4-5.7" /><path d="M4 4v4h4" /></>,
  sync: <><path d="M20 12a8 8 0 0 1-14 5.3M4 12a8 8 0 0 1 14-5.3" /><path d="M18 3v4h-4M6 21v-4h4" /></>,
};

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 24, stroke = 1.8, className }: { name: IconName | string; size?: number; stroke?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={stroke}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" className={className}>
      {PATHS[name]}
    </svg>
  );
}

/** Solid play triangle used inside the big indigo listening button. */
export function PlayGlyph({ size = 34 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor" /></svg>
  );
}
