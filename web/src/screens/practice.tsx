// 14 Practice: Cards decks (§10), drills outside the plan, and Talk scenarios.
import { useMemo, useState } from 'react';
import { SCENARIOS } from '../../api/_scenarios';
import type { Deck, LevelIndex } from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { Pill } from '../ui/components';
import { useEngine, useEngineQuery, useEngineVersion } from '../ui/engine-context';
import { Icon } from '../ui/icons';
import { cardsHash, navigate } from '../ui/router';

const DRILLS = [
  { hash: '#/session/speaking', icon: 'mic', title: 'Speaking', sub: 'Read sentences aloud, tone by tone' },
  { hash: '#/session/cloze', icon: 'cloze', title: 'Fill in the blank', sub: 'Word choice in context' },
  { hash: '#/session/listening', icon: 'sound', title: 'Listening', sub: 'Short everyday clips' },
] as const;

const LEVELS: LevelIndex[] = [0, 1, 2, 3, 4, 5, 6];

/** Words marked Don't know (red), across the whole list. */
function useRedCount(): number {
  const engine = useEngine();
  const v = useEngineVersion();
  return useMemo(() => LEVELS.reduce<number>((n, l) => n + engine.words(l).filter((w) => engine.markOf(w.id) === 'unknown').length, 0),
    [engine, v]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Cards decks: Due today · My red words · By level · By topic. */
export function DeckChooser() {
  const engine = useEngine();
  const plan = useEngineQuery((e) => e.today());
  const red = useRedCount();
  const [open, setOpen] = useState<null | 'level' | 'topic'>(null);
  const levels = LEVELS.map((l) => ({ l, n: engine.words(l).length })).filter((x) => x.n > 0);
  const topics = engine.topics();
  const go = (d: Deck) => navigate(cardsHash(d));
  const due = plan.data ? plan.data.due + plan.data.newLeft : null;

  return (
    <div className="decks">
      <button type="button" className="row press" onClick={() => go({ kind: 'today' })}>
        <span className="ic ck-ic"><Icon name="practice" size={20} /></span>
        <span className="t"><b>Due today</b><small>{due === null ? 'Reviews and new words, mixed' : due ? `${due} cards · reviews and new words, mixed` : 'All caught up'}</small></span>
        <span className="chev"><Icon name="chevron" size={18} /></span>
      </button>
      <button type="button" className={`row press${red ? '' : ' disabled'}`} onClick={() => red && go({ kind: 'red' })} aria-disabled={!red}>
        <span className="ic ck-ic red"><i /></span>
        <span className="t"><b>My red words</b><small>{red ? 'Words you marked Don’t know' : 'Mark words Don’t know while reading'}</small></span>
        <span className="deck-n num">{red}</span>
        <span className="chev"><Icon name="chevron" size={18} /></span>
      </button>
      <button type="button" className="row press" aria-expanded={open === 'level'} onClick={() => setOpen(open === 'level' ? null : 'level')}>
        <span className="ic ck-ic"><Icon name="level" size={20} /></span>
        <span className="t"><b>By level</b><small>TOCFL Novice 1 – Level 5</small></span>
        <span className={`chev${open === 'level' ? ' open' : ''}`}><Icon name="chevron" size={18} /></span>
      </button>
      {open === 'level' && (
        <div className="deck-chips fade-in" role="group" aria-label="Levels">
          {levels.map(({ l, n }) => (
            <button key={l} type="button" className="deck-chip press" onClick={() => go({ kind: 'level', level: l })} aria-label={`${LEVEL_NAMES[l]}, ${n} words`}>
              <b>{LEVEL_NAMES[l]}</b><small className="num">{n}</small>
            </button>
          ))}
        </div>
      )}
      <button type="button" className="row press" aria-expanded={open === 'topic'} onClick={() => setOpen(open === 'topic' ? null : 'topic')}>
        <span className="ic ck-ic"><Icon name="talk" size={20} /></span>
        <span className="t"><b>By topic</b><small>{topics.length ? `${topics.length} topics · food, people, school…` : 'No topics yet'}</small></span>
        <span className={`chev${open === 'topic' ? ' open' : ''}`}><Icon name="chevron" size={18} /></span>
      </button>
      {open === 'topic' && (
        <div className="deck-chips fade-in" role="group" aria-label="Topics">
          {topics.map((t) => (
            <button key={t.topic} type="button" className="deck-chip press" onClick={() => go({ kind: 'topic', topic: t.topic })} aria-label={`${t.topic}, ${t.words} words`}>
              <b className="zh">{t.topic}</b><small className="num">{t.words}</small>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function PracticeScreen() {
  return (
    <div className="page">
      <header className="page-head"><h1 className="h1">Practice</h1></header>
      <div className="sec-label first">Cards</div>
      <DeckChooser />
      <div className="sec-label">One skill</div>
      <div>
        {DRILLS.map((d) => (
          <button key={d.hash} type="button" className="row press" onClick={() => navigate(d.hash)}>
            <span className="ic"><Icon name={d.icon} size={20} /></span>
            <span className="t"><b>{d.title}</b><small>{d.sub}</small></span>
            <span className="chev"><Icon name="chevron" size={18} /></span>
          </button>
        ))}
        <div className="row disabled" aria-disabled="true">
          <span className="ic"><Icon name="pen" size={20} /></span>
          <span className="t"><b>Writing</b><small>Optional · stroke order</small></span>
          <Pill grey>Next update</Pill>
        </div>
      </div>
      <div className="sec-label" style={{ marginTop: 26 }}>Talk scenarios</div>
      <div className="scen-grid">
        {SCENARIOS.slice(0, 4).map((s) => (
          <button key={s.key} type="button" className="sc press" onClick={() => navigate(`#/talk/${s.key}`)}>
            <b>{s.titleZh}</b><small>{s.title}</small>
          </button>
        ))}
      </div>
    </div>
  );
}
