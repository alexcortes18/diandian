// 10 Progress: words known, levels, words faded, week, forecast, and word search (any word → 11).
import { useEffect, useRef, useState } from 'react';
import type { Word } from '../engine/types';
import { SkillBands } from '../ui/components';
import { useEngine, useEngineQuery } from '../ui/engine-context';
import { shortDate } from '../ui/format';
import { Icon } from '../ui/icons';
import { navigate } from '../ui/router';
import { Pinyin } from '../ui/ruby';
import { skillBands } from './today';

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function ProgressScreen() {
  const engine = useEngine();
  const { data: p } = useEngineQuery((e) => e.progress());
  if (!p) return <div className="page" aria-busy="true" />;
  const known = p.levels.reduce((n, l) => n + l.known, 0);
  // Levels up to one past the frontier (at least 5 rows, as in the mockup).
  const frontier = p.levels.findIndex((l) => l.total > 0 && l.known < l.total);
  const shown = p.levels.filter((l) => l.total > 0 && l.index <= Math.max(4, (frontier < 0 ? 6 : frontier) + 1));
  const days = p.week.filter(Boolean).length;
  const max = Math.max(1, ...p.forecast);
  const today = new Date().getDay();
  const last = engine.lastPlacement();
  const sk = skillBands(p, last);
  const measured = !!(sk.listening || sk.reading || sk.speaking || sk.vocab);
  const inProgress = engine.placementInProgress();

  return (
    <div className="page">
      <header className="page-head" style={{ marginBottom: 4 }}><h1 className="h1">Progress</h1></header>
      <div className="known-line"><b className="num">{known.toLocaleString('en-US')}</b> words known</div>

      <div className="sec-label">Words by TOCFL level</div>
      {shown.map((l) => (
        <div className="lv" key={l.index}>
          <span>{l.name}</span>
          <div className="tr" role="progressbar" aria-label={`${l.name}: ${l.known} of ${l.total} known`} aria-valuenow={l.known} aria-valuemax={l.total}>
            <i style={{ width: `${(100 * l.known) / l.total}%` }} />
            <i className="l" style={{ width: `${(100 * l.learning) / l.total}%` }} />
          </div>
          <span className="n">{l.known} / {l.total}</span>
        </div>
      ))}

      <div className="stats">
        <div><b>{p.faded}</b><small>Words faded</small></div>
        <div><b>{p.reviewsToday}</b><small>Reviews today</small></div>
        <div><b>{days}</b><small>Days this week</small></div>
      </div>

      <div className="sec-label">Skills{last ? <span className="faint"> · level test {shortDate(last.finished)}</span> : null}</div>
      {measured ? (
        <SkillBands bands={[
          { name: 'Listening', band: sk.listening }, { name: 'Reading', band: sk.reading },
          { name: 'Speaking', band: sk.speaking }, { name: 'Vocabulary', band: sk.vocab },
        ]} />
      ) : <p className="skills-empty">A 25-minute level test measures listening, reading and speaking.</p>}
      <button type="button" className="text-btn accent press retake" onClick={() => navigate('#/placement')}>
        {inProgress ? 'Resume level test' : measured ? 'Retake level test' : 'Find my level'}
      </button>

      <div className="fc">
        <div>Next 7 days · <b>{p.forecast[1] ?? 0} reviews</b> <span>tomorrow</span></div>
        <div className="bars" aria-label="Reviews due in the next 7 days">
          {p.forecast.map((n, i) => (
            <div key={i} title={`${n} due`}>
              <i style={{ height: `${Math.max(4, (100 * n) / max)}%` }} />
              <small>{i === 0 ? 'Today' : WEEKDAY[(today + i) % 7]}</small>
            </div>
          ))}
        </div>
      </div>

      <WordSearch />
    </div>
  );
}

/** Search by hanzi, pinyin without tones, or English → Word detail. Also used by the ⌘K overlay. */
export function WordSearch({ autoFocus, onPick }: { autoFocus?: boolean; onPick?: () => void }) {
  const engine = useEngine();
  const [q, setQ] = useState('');
  const [res, setRes] = useState<Word[]>([]);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (autoFocus) input.current?.focus(); }, [autoFocus]);
  useEffect(() => {
    const t = setTimeout(() => setRes(q.trim() ? engine.search(q).slice(0, 20) : []), 120);
    return () => clearTimeout(t);
  }, [q, engine]);
  const pick = (id: string) => { onPick?.(); navigate(`#/word/${id}`); };
  return (
    <div>
      <div className="search">
        <Icon name="search" size={20} />
        <input ref={input} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a word: 茶, cha, tea"
          aria-label="Find a word" autoCapitalize="off" autoCorrect="off" spellCheck={false}
          onKeyDown={(e) => { if (e.key === 'Enter' && res[0]) pick(res[0].id); }} />
      </div>
      {q.trim() !== '' && (
        <div className="results" role="list">
          {res.length === 0 && <div className="res"><span className="e">No words found</span></div>}
          {res.map((w) => (
            <button key={w.id} role="listitem" type="button" className="res press" onClick={() => pick(w.id)}>
              <span className="c">{w.hanzi}</span>
              <span className="p"><Pinyin syl={w.syl} tones={w.tones} /></span>
              <span className="e">{w.meanings.join('; ')}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
