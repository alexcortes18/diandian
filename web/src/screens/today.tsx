// 01 Today: minutes, the 4-step plan, week dots, Continue. On a wide Mac the current step runs in the
// D1 side panel next to the plan.
import { SCENARIOS } from '../../api/_scenarios';
import type { PlanStep, Progress, Scenario, TodayPlan } from '../engine/types';
import { Button, PlanStepRow, ProgressBar } from '../ui/components';
import { useEngineQuery, useSettings } from '../ui/engine-context';
import { greeting, longDate } from '../ui/format';
import { useMedia, WIDE } from '../ui/media';
import { navigate, stepHash } from '../ui/router';
import { SessionScreen } from './session';

const DAYS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** One scenario per study day, among those that suit the learner's level. */
export function scenarioOfDay(day: string, maxLevel = 1): Scenario | undefined {
  const pool = SCENARIOS.filter((s) => s.level <= maxLevel);
  const list = pool.length ? pool : SCENARIOS;
  let h = 0;
  for (const c of day) h = (h * 31 + c.charCodeAt(0)) % 9973;
  return list[h % list.length];
}

export function TodayScreen() {
  const plan = useEngineQuery((e) => e.today());
  const prog = useEngineQuery((e) => e.progress());
  const wide = useMedia(WIDE);
  const p = plan.data;
  if (!p) return <div className="page" aria-busy="true" />;

  const scenario = scenarioOfDay(p.day);
  const now = p.steps.find((s) => s.status === 'now');
  const panelMode = now && now.id !== 'talk' ? now.id : null;
  const open = (s: PlanStep) => { if (s.available) navigate(stepHash(s.id, scenario?.key)); };

  const page = <TodayPage plan={p} progress={prog.data} scenario={scenario} now={now} onOpen={open} />;
  if (!wide) return page;
  return (
    <div className="today-split">
      {page}
      <aside className="today-panel" aria-label="Current step">
        {panelMode
          ? <SessionScreen key={panelMode} mode={panelMode} panel />
          : <div className="panel-empty"><b>{now ? 'Talk is next' : 'Done for today'}</b><span>{now ? 'Open Talk to finish the plan.' : 'Everything on the plan is done. 很好！'}</span></div>}
      </aside>
    </div>
  );
}

function TodayPage({ plan, progress, scenario, now, onOpen }: {
  plan: TodayPlan; progress?: Progress; scenario?: Scenario; now?: PlanStep; onOpen: (s: PlanStep) => void;
}) {
  const settings = useSettings();
  const d = new Date();
  const dow = (d.getDay() + 6) % 7;
  const skills = progress?.skills ?? {};
  const hasSkills = !!(skills.listening || skills.reading || skills.speaking);
  const sub = (s: PlanStep) => {
    if (!s.available) return s.note ?? 'Not available';
    if (s.id === 'talk' && scenario) return <><span className="zh">{scenario.titleZh}</span> · {scenario.title}</>;
    if (s.status === 'done') return s.id === 'review' ? `${s.done} cards` : s.id === 'new' ? `${s.done} words` : s.note;
    return s.note;
  };

  return (
    <div className="page with-cta">
      <header className="page-head">
        <div>
          <div className="d">{longDate(d)}</div>
          <h1 className="h1 zh">{greeting(d)}{settings.name ? `，${settings.name}` : ''}</h1>
        </div>
        <a href="#/settings" className="avatar press" aria-label="Settings" onClick={(e) => { e.preventDefault(); navigate('#/settings'); }}>{settings.name ? [...settings.name][0].toUpperCase() : '點'}</a>
      </header>

      <div className="today-card">
        <div className="lbl">Today</div>
        <div className="big num">{plan.minutesDone} <span>of {plan.minutesPlanned} min</span></div>
        <ProgressBar value={plan.minutesPlanned ? plan.minutesDone / plan.minutesPlanned : 0} label="Minutes today" />
      </div>

      <div className="steps" role="list">
        {plan.steps.map((s) => (
          <div role="listitem" key={s.id}><PlanStepRow step={s} sub={sub(s)} onOpen={s.available ? () => onOpen(s) : undefined} /></div>
        ))}
      </div>

      <div className="today-foot">
        <div>
          <div className="week" aria-label="This week">
            {plan.week.map((on, i) => (
              <span key={i} className={`wd${on ? ' on' : ''}${i === dow ? ' today' : ''}`} aria-label={`${DAY_NAMES[i]}: ${on ? 'studied' : 'not studied'}`}>
                <i />{DAYS[i]}
              </span>
            ))}
          </div>
          {hasSkills && (
            <div className="levels-line">
              {skills.listening && <>Listening <b>L{skills.listening.level}</b></>}
              {skills.reading && <> · Reading <b>L{skills.reading.level}</b></>}
              {skills.speaking && <> · Speaking <b>L{skills.speaking.level}</b></>}
            </div>
          )}
        </div>
        <div className="cta-dock">
          {now
            ? <Button onClick={() => onOpen(now)}>Continue · {now.title}</Button>
            : <Button onClick={() => navigate('#/summary')}>Done for today</Button>}
        </div>
      </div>
    </div>
  );
}
