// Cards tab (#/decks, CONTRACTS §11): the deck library, Anki-home style — today's mixed deck as the hero, a decks
// table (Due today · My red words · the seven TOCFL levels), topic tiles and the New words per day stepper.
// Also the pieces Home shares: the "Today's cards" hero, deck rows with New / Learning / Due counts, the known bar
// and the current-level rule. All CSS lives in home.css.
import { useMemo, type ReactNode } from 'react';
import { CEFR_OF_LEVEL } from '../engine/cefr';
import type { Deck, DeckOverview, DeckStats, LevelIndex, TodayPlan } from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { useEngine, useEngineQuery, useEngineVersion, useSettings } from '../ui/engine-context';
import { levelShort } from '../ui/format';
import { Icon } from '../ui/icons';
import { cardsHash, navigate } from '../ui/router';
import { MyWordsBox } from './words';
import './home.css';
import './read.css';

/* ───────────── data helpers ───────────── */

/** Every deck's counts, re-read after each engine change. */
export function useDecks(): DeckOverview {
  const engine = useEngine();
  const v = useEngineVersion();
  return useMemo(() => engine.decks(), [engine, v]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** §11 The current level: the lowest level with fresh words whose known share is under 90 %,
 *  else the level after the last mostly known one. */
export function currentLevel(levels: Pick<DeckStats, 'words' | 'known' | 'fresh'>[]): LevelIndex {
  const share = (l: Pick<DeckStats, 'words' | 'known'>) => (l.words ? l.known / l.words : 0);
  for (let i = 0; i < levels.length && i < 7; i++) {
    if (levels[i].words > 0 && levels[i].fresh > 0 && share(levels[i]) < 0.9) return i as LevelIndex;
  }
  let last = -1;
  levels.forEach((l, i) => { if (l.words > 0 && share(l) >= 0.9) last = i; });
  return Math.max(0, Math.min(6, last + 1)) as LevelIndex;
}

/** Rough session length: ~10 s per review card, ~30 s per new word (intro + learning steps). */
export function estMinutes(due: number, fresh: number): number {
  return Math.max(1, Math.round((due * 10 + fresh * 30) / 60));
}

const n = (x: number) => x.toLocaleString('en-US');
const pct = (part: number, whole: number) => (whole > 0 ? Math.max(0, Math.min(100, (part / whole) * 100)) : 0);
const cardSteps = (plan?: TodayPlan) => plan?.steps.filter((s) => s.id === 'review' || s.id === 'new') ?? [];

/* ───────────── small parts ───────────── */

/** Thin known (green) + learning (amber) bar over the deck's words. */
export function KnownBar({ s, className = '' }: { s: Pick<DeckStats, 'words' | 'known' | 'learning'>; className?: string }) {
  const k = pct(s.known, s.words);
  const l = pct(s.learning, s.words);
  const w = (p: number, c: number) => (c > 0 ? `max(3px, ${p.toFixed(2)}%)` : '0');
  return (
    <span className={`dk-bar ${className}`} role="img" aria-label={`${n(s.known)} of ${n(s.words)} known, ${n(s.learning)} learning`}>
      <i className="k" style={{ width: w(k, s.known) }} />
      <i className="l" style={{ width: w(l, s.learning) }} />
    </span>
  );
}

/** New · Learning · Due, Anki colors; zero counts faint. */
export function Counts({ s }: { s: Pick<DeckStats, 'fresh' | 'learning' | 'due'> }) {
  const c = (v: number, cls: string) => <span className={`${cls}${v ? '' : ' z'}`}>{n(v)}</span>;
  return (
    <span className="dk-n num" aria-hidden="true">
      {c(s.fresh, 'c-new')}{c(s.learning, 'c-lrn')}{c(s.due, 'c-due')}
    </span>
  );
}

/** Column labels above a list of deck rows. */
export function CountsHead() {
  return (
    <div className="dk-head" aria-hidden="true">
      <span />
      <span className="dk-n"><span className="c-new">New</span><span className="c-lrn">Learn</span><span className="c-due">Due</span></span>
    </div>
  );
}

const countsLabel = (s: DeckStats) => `${n(s.fresh)} new, ${n(s.learning)} learning, ${n(s.due)} due`;

/** One deck: icon, name, sub line, known bar, counts. Opens the deck's Cards session. */
export function DeckRow({ icon, title, sub, s, deck, disabled, current, bar = true, label, name: nameProp }: {
  icon: ReactNode; title: ReactNode; sub: ReactNode; s: DeckStats; deck: Deck; disabled?: boolean; current?: boolean;
  /** The deck's name for screen readers when `title` isn't plain text. */
  name?: string;
  /** The known/learning bar (off for ⑫ Read sentences, whose words are all known). */
  bar?: boolean;
  /** What the counts say to a screen reader (default: new, learning, due). */
  label?: string;
}) {
  const name = typeof title === 'string' ? title : nameProp ?? '';
  return (
    <button type="button" className={`dk-row press${disabled ? ' off' : ''}${current ? ' cur' : ''}`}
      aria-disabled={disabled || undefined}
      aria-label={`${name}${current ? ' (current level)' : ''}: ${disabled ? 'empty' : label ?? countsLabel(s)}`}
      onClick={() => { if (!disabled) navigate(cardsHash(deck)); }}>
      <span className="dk-ic" aria-hidden="true">{icon}</span>
      <span className="dk-t">
        <b>{title}</b>
        <small>{sub}</small>
        {bar && <KnownBar s={s} />}
      </span>
      <Counts s={s} />
    </button>
  );
}

export const LevelBadge = ({ level, on }: { level: number; on?: boolean }) => (
  <span className={`lv-badge${on ? ' on' : ''}`}>{levelShort(level)}</span>
);

export function TodayRow({ d }: { d: DeckOverview }) {
  const t = d.today;
  const left = t.due + t.fresh;
  return (
    <DeckRow deck={{ kind: 'today' }} s={t} title="Due today"
      icon={<span className="ic-today"><Icon name="cards" size={20} /></span>}
      sub={left ? <>≈ {estMinutes(t.due, t.fresh)} min · <span className="lg">reviews and new, </span>mixed</> : 'All caught up'} />
  );
}

export function RedRow({ d }: { d: DeckOverview }) {
  const r = d.red;
  return (
    <DeckRow deck={{ kind: 'red' }} s={r} title="My red words" disabled={!r.words}
      icon={<span className="ic-red"><i /></span>}
      sub={r.words ? <>{n(r.words)} <span className="lg">words you marked </span>Don’t know</> : <><span className="lg">Mark words Don’t know while reading</span><span className="sh">None marked yet</span></>} />
  );
}

/** ⑫ Read sentences: read cards for due words, then extra reading of known words. */
export function ReadRow({ d }: { d: DeckOverview }) {
  const r = d.read;
  if (!r) return null;
  return (
    <DeckRow deck={{ kind: 'read' }} s={r} name="Read sentences" disabled={!r.sentences} bar={false}
      title={<><span className="lg">Read sentences</span><span className="sh">Reading</span></>}
      label={`about ${n(r.sentences)} sentences you can read, ${n(r.due)} due`}
      icon={<span className="ic-read" lang="zh-Hant-TW">讀</span>}
      sub={r.sentences
        ? <>~{n(r.sentences)} <span className="lg">sentences you can read · {r.due ? `${n(r.due)} due` : 'extra reading'}</span><span className="sh">to read</span></>
        : <>Learn a few more words first</>} />
  );
}

export function LevelRow({ d, level, current }: { d: DeckOverview; level: LevelIndex; current?: boolean }) {
  const s = d.levels[level];
  if (!s) return null;
  return (
    <DeckRow deck={{ kind: 'level', level }} s={s} title={LEVEL_NAMES[level]} current={current}
      icon={<LevelBadge level={level} on={current} />}
      sub={<>{CEFR_OF_LEVEL[level]} · <span className="lg">{n(s.known)} of {n(s.words)} known</span><span className="sh">{n(s.known)}/{n(s.words)}</span>{current && <span className="cur-tag">Now</span>}</>} />
  );
}

/** Box title row with an optional link on the right. */
export function BoxHead({ id, title, link, sub }: { id?: string; title: ReactNode; sub?: ReactNode; link?: [string, string] }) {
  return (
    <header className="bx-h">
      <div>
        <h2 id={id}>{title}</h2>
        {sub && <p className="bx-sub">{sub}</p>}
      </div>
      {link && (
        <a href={link[1]} className="bx-link press" onClick={(e) => { if (e.metaKey || e.ctrlKey) return; e.preventDefault(); navigate(link[1]); }}>
          {link[0]}<Icon name="chevron" size={16} stroke={2.2} />
        </a>
      )}
    </header>
  );
}

/* ───────────── the hero: Today's cards ───────────── */

/** The main button: Start cards / Continue cards once today's cards have begun / Keep going (current level) when
 *  nothing is left. */
export function heroAction(plan: TodayPlan | undefined, d: DeckOverview): { label: string; deck: Deck } {
  const total = d.today.due + d.today.fresh;
  if (!total) {
    const cur = currentLevel(d.levels);
    return { label: `Keep going · ${LEVEL_NAMES[cur]}`, deck: { kind: 'level', level: cur } };
  }
  const started = cardSteps(plan).some((s) => s.done > 0);
  return { label: started ? 'Continue cards' : 'Start cards', deck: { kind: 'today' } };
}

/** A playful stack of three cards; the top one shows the next word. Decorative (the button is the control). */
function CardStack({ words, onOpen }: { words: string[]; onOpen: () => void }) {
  const [a = '', b = '', c = ''] = words;
  const size = [...a].length >= 4 ? ' xl' : [...a].length === 3 ? ' l' : '';
  return (
    <div className="hero-stack" aria-hidden="true" onClick={onOpen}>
      <span className="stk c3"><span className="zh">{c}</span></span>
      <span className="stk c2"><span className="zh">{b}</span></span>
      <span className="stk c1">
        <small>Next up</small>
        <b className={`zh${size}`}>{a || '點'}</b>
        <span className="stk-pips"><i /><i /><i /></span>
      </span>
    </div>
  );
}

export function CardsHero({ plan, d, className = '' }: { plan?: TodayPlan; d: DeckOverview; className?: string }) {
  const t = d.today;
  const total = t.due + t.fresh;
  const { label, deck } = heroAction(plan, d);
  const cur = currentLevel(d.levels);
  const done = cardSteps(plan).reduce((x, s) => x + s.done, 0);
  const open = () => navigate(cardsHash(deck));
  const words = total ? t.next : d.levels[cur]?.next ?? [];

  return (
    <div className={`hero-wrap ${className}`}>
      <section className={`tc-hero${total ? '' : ' caught'}`} aria-labelledby="hero-t">
        <div className="hero-main">
          <h2 className="hero-lbl" id="hero-t">Today’s cards</h2>
          {total
            ? <div className="hero-big" aria-label={`${total} cards`}><b className="num">{n(total)}</b><span>cards</span></div>
            : <div className="hero-big done">All caught{'\u00a0'}up <span aria-hidden="true">🎉</span></div>}
        </div>
        {total ? (
          <p className="hero-sub">
            <span className="hc"><i className="d-due" />{n(t.due)} {t.due === 1 ? 'review' : 'reviews'}</span>
            <span className="hc"><i className="d-new" />{n(t.fresh)} new</span>
            <span className="hc">≈ {estMinutes(t.due, t.fresh)} min</span>
          </p>
        ) : (
          <p className="hero-sub plain">{done ? `${n(done)} cards done today. ` : ''}Learn a few more from {LEVEL_NAMES[cur]}?</p>
        )}
        {total > 0 && done > 0 && (
          <div className="hero-prog">
            <span className="tr" role="progressbar" aria-label="Today’s cards done" aria-valuemin={0} aria-valuemax={100}
              aria-valuenow={Math.round(pct(done, done + total))}>
              <i style={{ width: `${pct(done, done + total)}%` }} />
            </span>
            <small className="num">{n(done)} done</small>
          </div>
        )}
        <CardStack words={words} onOpen={open} />
        <div className="hero-cta">
          <button type="button" className="hero-btn press" onClick={open}>
            {label}<Icon name="chevron" size={20} stroke={2.4} />
          </button>
        </div>
      </section>
    </div>
  );
}

/* ───────────── Cards tab ───────────── */

const LEVELS: LevelIndex[] = [0, 1, 2, 3, 4, 5, 6];

function NewPerDay() {
  const engine = useEngine();
  const { newPerDay } = useSettings();
  const set = (v: number) => void engine.setSettings({ newPerDay: Math.max(0, Math.min(100, v)) });
  const down = newPerDay % 5 ? newPerDay - (newPerDay % 5) : newPerDay - 5;
  const up = newPerDay % 5 ? newPerDay + 5 - (newPerDay % 5) : newPerDay + 5;
  return (
    <section className="box npd" aria-labelledby="npd-t">
      <div className="npd-in">
      <div className="npd-t">
        <h2 id="npd-t">New words per day</h2>
        <p>How many new words Today’s cards brings in. Reviews always come first.</p>
      </div>
      <div className="stepper" role="group" aria-label="New words per day">
        <button type="button" className="press" aria-label="Fewer new words" disabled={newPerDay <= 0} onClick={() => set(down)}>
          <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" /></svg>
        </button>
        <output className="num" aria-live="polite">{newPerDay}</output>
        <button type="button" className="press" aria-label="More new words" disabled={newPerDay >= 100} onClick={() => set(up)}>
          <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12M12 6v12" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" /></svg>
        </button>
      </div>
      </div>
    </section>
  );
}

function ListBox({ d }: { d: DeckOverview }) {
  const words = d.levels.reduce((x, l) => x + l.words, 0);
  const known = d.levels.reduce((x, l) => x + l.known, 0);
  const learning = d.levels.reduce((x, l) => x + l.learning, 0);
  const cur = currentLevel(d.levels);
  return (
    <section className="box lst" aria-labelledby="lst-t">
      <BoxHead id="lst-t" title="Your list" sub={<>Working on <b>{LEVEL_NAMES[cur]}</b> · {CEFR_OF_LEVEL[cur]}</>} />
      <div className="lst-big"><b className="num">{n(known)}</b><span>of {n(words)} words known</span></div>
      <KnownBar s={{ words, known, learning }} className="thick" />
      <div className="lst-leg">
        <span><i className="k" />{n(known)} known</span>
        <span><i className="l" />{n(learning)} learning</span>
        <span><i className="f" />{n(Math.max(0, words - known - learning))} new</span>
      </div>
      <div className="lst-lv" aria-hidden="true">
        {LEVELS.map((l) => {
          const s = d.levels[l];
          if (!s) return null;
          return (
            <span key={l} className={l === cur ? 'on' : ''} title={LEVEL_NAMES[l]}>
              <span className="col"><i style={{ height: `${Math.max(4, pct(s.known + s.learning, s.words))}%` }} /></span>
              <small>{levelShort(l)}</small>
            </span>
          );
        })}
      </div>
    </section>
  );
}

function TopicTile({ t }: { t: DeckOverview['topics'][number] }) {
  return (
    <button type="button" className="tp press" aria-label={`${t.topic} ${t.en}: ${n(t.words)} words, ${n(t.known)} known${t.due ? `, ${t.due} due` : ''}`}
      onClick={() => navigate(cardsHash({ kind: 'topic', topic: t.topic }))}>
      <span className="tp-top">
        <b className="zh">{t.topic}</b>
        {t.due > 0 && <span className="tp-due num" aria-hidden="true">{t.due}</span>}
      </span>
      <small className="tp-en">{t.en}</small>
      <span className="tp-foot"><small className="num">{n(t.words)} words</small><KnownBar s={t} /></span>
    </button>
  );
}

export function DecksScreen() {
  const plan = useEngineQuery((e) => e.today());
  const d = useDecks();
  if (!plan.data) return <div className="page hm" aria-busy="true" />;

  const cur = currentLevel(d.levels);
  const total = d.levels.reduce((x, l) => x + l.words, 0);
  const have = LEVELS.filter((l) => (d.levels[l]?.words ?? 0) > 0);
  const range = have.length ? `TOCFL ${LEVEL_NAMES[have[0]]} – ${LEVEL_NAMES[have[have.length - 1]]}` : 'TOCFL';

  return (
    <div className="page hm dk">
      <header className="hm-head">
        <h1 className="h1">Cards</h1>
        <div className="d">{n(total)} words · {range}</div>
      </header>

      <div className="hm-grid">
        <div className="hm-col">
          <CardsHero plan={plan.data} d={d} />
          <section className="box decks-box" aria-labelledby="dk-t">
            <BoxHead id="dk-t" title="Decks" sub="Tap a deck to study it" />
            <CountsHead />
            <div className="dk-list">
              <TodayRow d={d} />
              <RedRow d={d} />
              <ReadRow d={d} />
            </div>
            <div className="dk-sep">By level</div>
            <div className="dk-list">
              {LEVELS.map((l) => <LevelRow key={l} d={d} level={l} current={l === cur} />)}
            </div>
          </section>
        </div>
        <div className="hm-col">
          <MyWordsBox />
          <ListBox d={d} />
          {d.topics.length > 0 && (
            <section className="box topics" aria-labelledby="tp-t">
              <BoxHead id="tp-t" title="Topics" sub={`${d.topics.length} themes across all levels`} />
              <div className="tp-grid">
                {d.topics.map((t) => <TopicTile key={t.topic} t={t} />)}
              </div>
            </section>
          )}
          <NewPerDay />
        </div>
      </div>
    </div>
  );
}
