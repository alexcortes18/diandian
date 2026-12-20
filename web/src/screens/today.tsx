// Home (#/today, CONTRACTS §11): today at a glance, Duolingo / Anki style. The "Today's cards" hero is the biggest
// thing on screen; then the daily goal, your decks (New / Learning / Due), your words, your level and more practice.
// Mac ≥ 1100 px: two columns (hero + decks | goal, words, level, practice). Phone: one column, hero first.
// Sessions never run here: every button opens its screen in the main area.
import type { MouseEvent, ReactNode } from 'react';
import { SCENARIOS } from '../../api/_scenarios';
import { bandText, CEFR_OF_LEVEL, SKILL_NAME } from '../engine/cefr';
import type { DeckOverview, FunStats, LevelIndex, Scenario, Skill, SkillBand, TodayPlan } from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { useEngine, useEngineQuery, useSettings } from '../ui/engine-context';
import { DailyRing } from '../ui/fun';
import { greeting, levelShort, longDate } from '../ui/format';
import { Icon } from '../ui/icons';
import { useMedia } from '../ui/media';
import { navigate, stepHash } from '../ui/router';
import { BoxHead, CardsHero, CountsHead, currentLevel, LevelRow, RedRow, TodayRow, useDecks } from './decks';
import { SKILL_ORDER } from './level';
import { PendingBanner } from './pending';
import './home.css';

/** "Find my level" only while no test exists (→ the Level page); "Resume level test" while one is paused. */
export function LevelTestCard() {
  const engine = useEngine();
  useSettings(); // re-render on engine changes
  const inProgress = engine.placementInProgress();
  if (!inProgress && engine.placementHistory().length) return null;
  return (
    <button type="button" className="lt-card press" onClick={() => navigate(inProgress ? '#/placement' : '#/level')}>
      <span className="t">
        <b>{inProgress ? 'Resume level test' : 'Find my level'}</b>
        <small>{inProgress ? 'Pick up where you left off' : 'A1–C2 per skill · about 5 min each'}</small>
      </span>
      <span className="go">{inProgress ? 'Resume' : 'Start'}<Icon name="chevron" size={18} stroke={2} /></span>
    </button>
  );
}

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

const fmt = (x: number) => x.toLocaleString('en-US');
const go = (hash: string) => (e: MouseEvent) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); navigate(hash); };

export function TodayScreen() {
  const plan = useEngineQuery((e) => e.today());
  const prog = useEngineQuery((e) => e.progress());
  const engine = useEngine();
  const settings = useSettings();
  const d = useDecks();
  const p = plan.data;
  if (!p) return <div className="page hm" aria-busy="true" />;

  const fun = engine.fun();
  const now = new Date();
  const cur = currentLevel(d.levels);
  const skills: Partial<Record<Skill, SkillBand>> = { ...engine.skillLevels(), ...(prog.data?.skills ?? {}) };

  return (
    <div className="page hm home">
      <header className="hm-head">
        <div className="d">{longDate(now)}</div>
        <h1 className="h1 zh">{greeting(now)}{settings.name ? `，${settings.name}` : ''}</h1>
        <div className="hm-chips">
          <span className={`chip streak${fun.streakDays ? '' : ' zero'}`} aria-label={`${fun.streakDays}-day streak`}>
            <span aria-hidden="true">🔥</span><b className="num">{fun.streakDays}</b>
          </span>
          <span className="chip xp" aria-label={`${fmt(fun.xpTotal)} XP in total`}>
            <Icon name="bolt" size={16} stroke={2.2} /><b className="num">{fmt(fun.xpTotal)}</b><small>XP</small>
          </span>
          <a href="#/settings" className="hm-avatar press" aria-label="Settings" onClick={go('#/settings')}>
            {settings.name ? [...settings.name][0].toUpperCase() : '點'}
          </a>
        </div>
      </header>

      <PendingBanner />

      <div className="hm-grid">
        <div className="hm-col">
          <CardsHero plan={p} d={d} className="o-hero" />
          <section className="box decks-box o-decks" aria-labelledby="yd-t">
            <BoxHead id="yd-t" title="Your decks" link={['All decks', '#/decks']} />
            <CountsHead />
            <div className="dk-list">
              <TodayRow d={d} />
              <RedRow d={d} />
              <LevelRow d={d} level={cur} current />
              {cur < 6 && <LevelRow d={d} level={(cur + 1) as LevelIndex} />}
            </div>
          </section>
        </div>
        <div className="hm-col">
          <GoalBox plan={p} fun={fun} goal={settings.dailyCards} />
          <WordsBox d={d} cur={cur} />
          <LevelBox skills={skills} cur={cur} />
          <MoreBox plan={p} />
        </div>
      </div>
    </div>
  );
}

/** Daily goal (§12): ring of cards answered today of `dailyCards` (can go past it), minutes as text, XP today, the week. */
export function GoalBox({ plan, fun, goal }: { plan: TodayPlan; fun: FunStats; goal: number }) {
  const dow = (new Date().getDay() + 6) % 7;
  const done = fun.cardsToday ?? 0;
  const met = goal > 0 && done >= goal;
  const left = Math.max(0, goal - done);
  const huge = useMedia('(min-width: 1600px)');
  return (
    <section className="box goal o-goal" aria-labelledby="goal-t">
      <div className="goal-in">
      <DailyRing done={done} total={goal} size={huge ? 104 : 92} />
      <div className="goal-t">
        <h2 id="goal-t">{met ? 'Goal reached!' : 'Daily goal'}</h2>
        <p className="goal-left">{met ? `${fmt(done)} cards today${done > goal ? ` · ${fmt(done - goal)} extra` : ''}` : `${fmt(left)} more card${left === 1 ? '' : 's'} to reach ${fmt(goal)}`}</p>
        <p className="goal-sub">
          <span className="min-today"><b className="num">{fmt(fun.minutesToday ?? 0)}</b> min today</span>
          <span className="dot-sep" aria-hidden="true">·</span>
          <span className="xp-today"><Icon name="bolt" size={14} stroke={2.4} /><b className="num">+{fmt(fun.xpToday)}</b> XP</span>
        </p>
      </div>
      <div className="wk" role="list" aria-label="This week">
          {plan.week.map((on, i) => (
            <span role="listitem" key={i} className={`wk-d${on ? ' on' : ''}${i === dow ? ' today' : ''}${i > dow ? ' later' : ''}`}
              aria-label={`${DAY_NAMES[i]}${i === dow ? ' (today)' : ''}: ${on ? 'studied' : i > dow ? 'coming up' : 'not studied'}`}>
              <i>{on && <Icon name="check" size={13} stroke={3} />}</i>
              <small>{DAYS[i]}</small>
            </span>
          ))}
      </div>
      </div>
    </section>
  );
}

/** Your words: Known · Learning · Don't know · New left in the current level. Opens Progress. */
function WordsBox({ d, cur }: { d: DeckOverview; cur: LevelIndex }) {
  const known = d.levels.reduce((x, l) => x + l.known, 0);
  const learning = d.levels.reduce((x, l) => x + l.learning, 0);
  const red = d.red.words;
  const fresh = d.levels[cur]?.fresh ?? 0;
  const label = `Your words: ${fmt(known)} known, ${fmt(learning)} learning, ${fmt(red)} don’t know, ${fmt(fresh)} new left in ${LEVEL_NAMES[cur]}. Open Progress`;
  return (
    <a href="#/progress" className="box words o-words press" aria-label={label} onClick={go('#/progress')}>
      <span className="bx-h">
        <span><b className="h2">Your words</b></span>
        <span className="bx-link">Progress<Icon name="chevron" size={16} stroke={2.2} /></span>
      </span>
      <span className="wd-grid" aria-hidden="true">
        <span className="wd known"><b className="num">{fmt(known)}</b><small>Known</small></span>
        <span className="wd lrn"><b className="num">{fmt(learning)}</b><small>Learning</small></span>
        <span className="wd red"><b className="num">{fmt(red)}</b><small>Don’t know</small></span>
        <span className="wd new"><b className="num">{fmt(fresh)}</b><small>New in {levelShort(cur)}</small></span>
      </span>
    </a>
  );
}

/** CEFR per skill, or Find my level / Resume level test. */
function LevelBox({ skills, cur }: { skills: Partial<Record<Skill, SkillBand>>; cur: LevelIndex }) {
  const engine = useEngine();
  const inProgress = engine.placementInProgress();
  const untested = !engine.placementHistory().length;
  const anyBand = SKILL_ORDER.some((k) => skills[k]);
  return (
    <section className="box lvb o-level" aria-labelledby="lvb-t">
      <BoxHead id="lvb-t" title="Your level" link={['Level', '#/level']}
        sub={<>Cards at <b>{LEVEL_NAMES[cur]}</b> · {CEFR_OF_LEVEL[cur]}</>} />
      {anyBand && (
        <div className="lvb-tiles">
          {SKILL_ORDER.map((k) => (
            <span key={k} className={`lvb-t${skills[k] ? '' : ' none'}`} aria-label={`${SKILL_NAME[k]}: ${skills[k] ? bandText(skills[k]!) : 'not tested'}`}>
              <b>{skills[k] ? bandText(skills[k]!) : '—'}</b><small>{SKILL_NAME[k]}</small>
            </span>
          ))}
        </div>
      )}
      {(inProgress || (untested && !anyBand)) && (
        <button type="button" className="lvb-go press" onClick={() => navigate(inProgress ? '#/placement' : '#/level')}>
          <span className="ic"><Icon name="level" size={20} /></span>
          <span className="t">
            <b>{inProgress ? 'Resume level test' : 'Find my level'}</b>
            <small>{inProgress ? 'Pick up where you left off' : 'A1–C2 per skill · about 5 min each'}</small>
          </span>
          <Icon name="chevron" size={18} stroke={2.2} />
        </button>
      )}
    </section>
  );
}

/** More practice: Speaking · Listening · Fill in · Talk (greyed with the reason when unavailable). */
function MoreBox({ plan }: { plan: TodayPlan }) {
  const scenario = scenarioOfDay(plan.day);
  const sp = plan.steps.find((s) => s.id === 'speaking');
  const tk = plan.steps.find((s) => s.id === 'talk');
  const items: { key: string; icon: string; title: string; sub: ReactNode; ok: boolean; hash: string }[] = [
    { key: 'speaking', icon: 'mic', title: 'Speaking', ok: sp?.available ?? true, hash: stepHash('speaking'),
      sub: sp?.available === false ? sp.note ?? 'Not available' : 'Read aloud' },
    { key: 'listening', icon: 'sound', title: 'Listening', ok: true, hash: '#/session/listening', sub: 'Short clips' },
    { key: 'cloze', icon: 'cloze', title: 'Fill in', ok: true, hash: '#/session/cloze', sub: 'In context' },
    { key: 'talk', icon: 'talk', title: 'Talk', ok: tk?.available ?? true, hash: stepHash('talk', scenario?.key),
      sub: tk?.available === false ? tk.note ?? 'Not available' : scenario ? <span className="zh">{scenario.titleZh}</span> : 'Chat in Chinese' },
  ];
  return (
    <section className="box more o-more" aria-labelledby="more-t">
      <BoxHead id="more-t" title="More practice" link={['Practice', '#/practice']} />
      <div className="mp-grid">
        {items.map((it) => (
          <button key={it.key} type="button" className={`mp press${it.ok ? '' : ' off'}`} aria-disabled={!it.ok || undefined}
            onClick={() => { if (it.ok) navigate(it.hash); }}>
            <span className={`mp-ic ${it.key}`}><Icon name={it.icon} size={20} /></span>
            <span className="mp-t"><b>{it.title}</b><small>{it.sub}</small></span>
          </button>
        ))}
      </div>
    </section>
  );
}
