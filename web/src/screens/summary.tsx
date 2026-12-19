// 16 Summary: after a session (and at the end of the day).
import { Button, ProgressBar } from '../ui/components';
import { useEngine, useEngineQuery } from '../ui/engine-context';
import { navigate, stepHash } from '../ui/router';
import { lastSummary } from '../ui/session-store';
import { HanziText } from '../ui/ruby';
import { Icon } from '../ui/icons';
import type { Word } from '../engine/types';
import { scenarioOfDay } from './today';

/** A word with the bubble on its hanzi (Know / Don't know there) and a chevron that opens it. */
function WordRow({ w }: { w: Word }) {
  return (
    <div className="fade-row" data-peek-context="summary">
      <span className="c"><HanziText text={w.hanzi} word={w} /></span>
      <span className="e">{w.meanings[0]}</span>
      <button type="button" className="icon-btn press open-w" aria-label={`Open ${w.hanzi}`} onClick={() => navigate(`#/word/${w.id}`)}>
        <Icon name="chevron" size={18} />
      </button>
    </div>
  );
}

export function SummaryScreen() {
  const engine = useEngine();
  const { data } = useEngineQuery(async (e) => ({ plan: await e.today(), progress: await e.progress() }));
  const s = lastSummary();
  if (!data) return <div className="sub" aria-busy="true" />;
  const { plan, progress } = data;
  const fun = engine.fun();
  const goal = engine.settings().dailyCards;
  const cards = fun.cardsToday ?? 0;
  const next = plan.steps.find((x) => x.status === 'now');
  const allDone = !next;
  const step = (id: string) => plan.steps.find((x) => x.id === id);
  const faded = (s?.faded ?? []).map((id) => engine.word(id)).filter((w) => !!w);
  const nums = [
    { n: step('review')?.done ?? 0, l: 'reviews' },
    { n: step('new')?.done ?? 0, l: 'new words' },
    { n: step('speaking')?.done ?? 0, l: 'speaking' },
  ];
  const scenario = scenarioOfDay(plan.day);

  return (
    <section className="sub">
      <div style={{ padding: '0 24px' }}>
        <div className="summary-head">
          <h1 className="h1">{allDone ? 'Done for today' : s ? 'Nice work' : 'Today so far'}</h1>
          <div className="time"><span>Today · {fun.minutesToday ?? plan.minutesDone} min</span><span><b>{cards}</b> of {goal} cards{goal > 0 && cards >= goal ? ' · goal reached' : ''}</span></div>
          <ProgressBar value={goal ? cards / goal : 0} label="Cards today" />
        </div>
        <div className="nums">
          {nums.map((x) => <div key={x.l}><b>{x.n}</b><small>{x.l}</small></div>)}
        </div>
        {s && s.answered > 0 && (
          <div className="tmr">This session: <b>{s.correct} of {s.answered}</b> right{s.newWords ? <>, <b>{s.newWords}</b> new words</> : null}</div>
        )}
        {faded.length > 0 && (
          <div style={{ marginTop: 30 }}>
            <div className="label" style={{ marginBottom: 4 }}>Faded today · no pinyin needed</div>
            {faded.map((w) => <WordRow key={w.id} w={w} />)}
          </div>
        )}
        {s && s.hardest.length > 0 && (
          <div style={{ marginTop: 24 }}>
            <div className="label" style={{ marginBottom: 4 }}>Coming back soon</div>
            {s.hardest.map((id) => engine.word(id)).filter((w) => !!w).map((w) => <WordRow key={w.id} w={w} />)}
          </div>
        )}
        <div className="tmr">Tomorrow: <b>{progress.forecast[1] ?? 0} reviews</b></div>
      </div>
      <div style={{ padding: '32px 24px 0' }}>
        {allDone ? (
          <>
            <Button onClick={() => navigate('#/today')}>Back to Today</Button>
            <button type="button" className="link-btn" onClick={() => navigate(stepHash('talk', scenario?.key))}>Bonus talk</button>
          </>
        ) : (
          <>
            <Button onClick={() => navigate(stepHash(next!.id, scenario?.key), { replace: true })}>Continue · {next!.title}</Button>
            <button type="button" className="link-btn" onClick={() => navigate('#/today')}>Back to Today</button>
          </>
        )}
      </div>
    </section>
  );
}
