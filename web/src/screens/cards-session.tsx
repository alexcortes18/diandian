// The Cards session (CONTRACTS §10): one runner for every card kind, with the fun layer on top: combo chip,
// XP toasts, a ⑧ match-pairs bonus round every ~10 cards, and the ⑨ session-end screen with "Keep going · 5 more".
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Card, Deck, GradeResult, LevelIndex, MatchRound, Outcome, Session, SessionSummary } from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { Button, ProgressBar } from '../ui/components';
import { useEngine, useSettings } from '../ui/engine-context';
import { beep, ComboChip, Confetti, DailyRing, useXpToasts, XpToasts } from '../ui/fun';
import { Icon } from '../ui/icons';
import { HanziText } from '../ui/ruby';
import { goBack, navigate } from '../ui/router';
import { closeSession, openSession, setLastSummary } from '../ui/session-store';
import { MatchRoundView } from './cards';
import { CardView } from './session';

/** Cards between two bonus rounds. */
export const BONUS_EVERY = 10;
/** XP per matched pair in the bonus round (§10). */
export const PAIR_XP = 5;

/** Was this answer right? Decided from the outcome, so feedback, combo and XP show at once. Intro cards: null (no combo change). */
export function isRight(card: Card, o: Outcome): boolean | null {
  switch (o.kind) {
    case 'intro': return null;
    case 'flip': return o.grade >= 3;
    case 'choice': return o.correct;
    case 'tone': return card.word.tones.every((t, i) => !t || o.picked[i] === t);
    case 'build': return o.correct;
    case 'speak': return o.score >= 60 && o.tones >= 0.5;
    case 'verify': return o.known;
  }
}

/** XP for one answer as the toast shows it (§10): 10 right (+5 at combo ≥ 5), 15 per new word learned, 2 wrong. */
export function xpFor(right: boolean | null, combo: number, o: Outcome): number {
  if (right === null) return o.kind === 'intro' && !o.known ? 15 : 0;
  return right ? 10 + (combo >= 5 ? 5 : 0) : 2;
}

export function deckTitle(deck: Deck): string {
  switch (deck.kind) {
    case 'today': return 'Cards';
    case 'red': return 'My red words';
    case 'read': return 'Read sentences';
    case 'level': return LEVEL_NAMES[deck.level];
    case 'topic': return deck.topic;
  }
}

type View = { v: 'card' } | { v: 'bonus'; round: MatchRound } | { v: 'end'; summary: SessionSummary };

export function CardsSession({ deck = { kind: 'today' }, panel = false, onFinished }: { deck?: Deck; panel?: boolean; onFinished?: () => void }) {
  const engine = useEngine();
  const slot = panel ? 'panel' : 'main';
  const [session, setSession] = useState<Session | null>(null);
  const [card, setCard] = useState<Card | null | undefined>(undefined);
  const [view, setView] = useState<View>({ v: 'card' });
  const [error, setError] = useState<string | null>(null);
  const [seq, setSeq] = useState(0);
  const [combo, setCombo] = useState(0);
  const [, force] = useState(0);
  const [toasts, toast] = useXpToasts();
  const sessRef = useRef<Session | null>(null);
  const liveRef = useRef<{ card: Card | null } | null>(null);
  const answeredRef = useRef(false);
  const fun = useRef({ best: 0, bonusXp: 0, sinceBonus: 0, combo: 0 });
  /** Level of the last card shown (for "Keep going"), and the next 5 cards, prepared when the session ends. */
  const lastLevel = useRef<LevelIndex | null>(null);
  const pre = useRef<Session | null>(null);
  const [canMore, setCanMore] = useState<boolean | null>(null);
  const deckKey = JSON.stringify(deck);

  /** "Keep going · 5 more": the same deck, else (Today deck used up) the level just studied. Null when nothing is left. */
  const prepareMore = useCallback(async (): Promise<Session | null> => {
    const decks: Deck[] = [deck];
    if (deck.kind === 'today' && lastLevel.current !== null) decks.push({ kind: 'level', level: lastLevel.current });
    for (const d of decks) {
      const s = await engine.session('cards', { deck: d, size: 5 });
      if (s.total() > 0) return s;
    }
    return null;
  }, [engine, deckKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const finish = useCallback((s: Session) => {
    const sum = s.finish();
    closeSession('cards', slot, deck);
    setLastSummary(sum);
    beep('done');
    setView({ v: 'end', summary: sum });
    setCanMore(null);
    pre.current = null;
    prepareMore().then((m) => { pre.current = m; setCanMore(!!m); }, () => setCanMore(false));
  }, [slot, deckKey, prepareMore]); // eslint-disable-line react-hooks/exhaustive-deps

  const advance = useCallback(async (s: Session) => {
    try {
      const f = fun.current;
      if (f.sinceBonus >= BONUS_EVERY) {
        f.sinceBonus = 0;
        const r = engine.matchRound(5);
        if (r && r.pairs.length >= 3) { setView({ v: 'bonus', round: r }); return; }
      }
      const c = await s.next();
      if (liveRef.current) liveRef.current.card = c;
      if (!c && s.done() > 0) { finish(s); return; }
      if (c) lastLevel.current = c.word.level;
      answeredRef.current = false;
      setSeq((n) => n + 1);
      setCard(c);
      setView({ v: 'card' });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
    }
  }, [engine, finish]);

  const start = useCallback((s: Session, card: Card | null = null) => {
    sessRef.current = s;
    setSession(s);
    if (card) { setSeq((n) => n + 1); setCard(card); } else void advance(s);
  }, [advance]);

  useEffect(() => {
    let alive = true;
    setCard(undefined); setError(null); setView({ v: 'card' });
    openSession(engine, 'cards', slot, { deck }).then((live) => {
      if (!alive) return;
      liveRef.current = live;
      start(live.session, live.card);
    }, (e) => alive && setError(e instanceof Error ? e.message : 'Could not start the session.'));
    return () => { alive = false; };
  }, [engine, slot, deckKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const keepGoing = useCallback(() => {
    const s = pre.current;
    pre.current = null;
    if (!s) return;
    fun.current.best = fun.current.combo; // the combo carries on; the new end screen counts from here
    fun.current.bonusXp = 0;
    setCard(undefined);
    setView({ v: 'card' });
    liveRef.current = { card: null };
    start(s);
  }, [start]);

  const answer = useCallback(async (o: Outcome): Promise<GradeResult> => {
    const s = sessRef.current!;
    const c = card as Card;
    const f = fun.current;
    const right = isRight(c, o);
    if (right === true) {
      f.combo += 1;
      f.best = Math.max(f.best, f.combo);
      const gain = xpFor(true, f.combo, o);
      toast(f.combo >= 3 ? `+${gain} · combo ×${f.combo}` : `+${gain}`);
      beep(f.combo % 5 === 0 ? 'combo' : 'ok');
    } else if (right === false) {
      f.combo = 0;
      toast(`+${xpFor(false, 0, o)}`, 'soft');
      beep('bad');
    } else if (xpFor(null, 0, o)) {
      toast(`+${xpFor(null, 0, o)} · new word`);
    }
    if (right !== null) { f.sinceBonus += 1; setCombo(f.combo); }
    const r = await s.answer(c, o);
    answeredRef.current = true;
    force((n) => n + 1);
    return r;
  }, [card, toast]);

  const next = useCallback(() => {
    const s = sessRef.current;
    if (!s) return;
    if (card && !answeredRef.current) s.skip(card);
    void advance(s);
  }, [advance, card]);

  const onBonusDone = useCallback((matched: number) => {
    if (matched) fun.current.bonusXp += matched * PAIR_XP;
    if (sessRef.current) void advance(sessRef.current);
  }, [advance]);

  const done = session?.done() ?? 0;
  const total = Math.max(session?.total() ?? 0, done);
  const title = deckTitle(deck);
  const close = () => (panel ? onFinished?.() : goBack('#/today'));

  if (view.v === 'end') {
    return (
      <section className={`session ck-session${panel ? ' in-panel' : ''}`} aria-label={`${title} done`}>
        <CardsEnd summary={view.summary} bonusXp={fun.current.bonusXp} bestCombo={Math.max(fun.current.best, view.summary.bestCombo ?? 0)}
          canMore={canMore} onMore={keepGoing}
          onDone={() => (panel ? onFinished?.() : navigate('#/today'))} />
      </section>
    );
  }

  const bar = (
    <div className="session-bar ck-bar">
      {panel
        ? <span className="label">{title}</span>
        : <button type="button" className="icon-btn press" aria-label="Close" onClick={close}><Icon name="close" size={22} stroke={2} /></button>}
      <ProgressBar value={total ? done / total : 0} label={`${title}: ${done} of ${total} cards`} />
      <ComboChip n={combo} />
    </div>
  );

  let body;
  if (view.v === 'bonus') {
    return (
      <section className={`session ck-session${panel ? ' in-panel' : ''}`} aria-label="Bonus round">
        <MatchRoundView round={view.round} onPair={() => toast(`+${PAIR_XP}`)} onDone={onBonusDone} />
        <XpToasts list={toasts} />
      </section>
    );
  }
  if (error) {
    body = <div className="center-msg"><b>Something went wrong</b><span>{error}</span></div>;
  } else if (card === undefined) {
    body = <div className="card" aria-busy="true" />;
  } else if (card === null) {
    body = <EmptyDeck deck={deck} panel={panel} />;
  } else {
    body = <CardView key={`${card.cardId}:${seq}`} card={card} answer={answer} next={next} panel={panel} cards />;
  }

  return (
    <section className={`session ck-session${panel ? ' in-panel' : ''}`} data-peek-context="cards" aria-label={title}>
      {bar}
      <XpToasts list={toasts} />
      {body}
    </section>
  );
}

function EmptyDeck({ deck, panel }: { deck: Deck; panel: boolean }) {
  const msg = deck.kind === 'today'
    ? { b: 'All caught up', s: 'Nothing is due and today’s new words are done. Pick a deck in Practice for more.' }
    : deck.kind === 'red'
      ? { b: 'No red words', s: 'Tap a word while reading and choose “Don’t know”: it shows up here.' }
      : deck.kind === 'read'
      ? { b: 'Nothing to read yet', s: 'Read cards use only words you already know. Once a few words are solid, sentences show up here.' }
      : { b: 'Nothing here yet', s: 'This deck has no cards right now.' };
  if (panel) return <div className="panel-empty fade-in"><b>{msg.b}</b><span>{msg.s}</span></div>;
  return (
    <div className="card fade-in">
      <div className="center-msg"><b>{msg.b}</b><span>{msg.s}</span></div>
      <div className="dock">
        <Button onClick={() => navigate('#/practice')}>Practice a deck</Button>
        <button type="button" className="link-btn" onClick={() => navigate('#/today')}>Back to Today</button>
      </div>
    </div>
  );
}

/** ⑨ Session done: confetti, the daily ring, right %, best combo, XP, and the words that no longer need pinyin. */
export function CardsEnd({ summary, bonusXp = 0, bestCombo, canMore = true, onMore, onDone }: {
  summary: SessionSummary; bonusXp?: number; bestCombo?: number;
  /** More cards are ready (null: still checking). False: "That's all for today" instead of Keep going. */
  canMore?: boolean | null; onMore: () => void; onDone: () => void;
}) {
  const engine = useEngine();
  const settings = useSettings(); // re-render on engine changes
  const fun = engine.fun();
  const pct = summary.answered ? Math.round((summary.correct / summary.answered) * 100) : 0;
  const faded = summary.faded.map((id) => engine.word(id)).filter((w) => !!w);
  const xp = (summary.xp ?? 0) + bonusXp;
  const cards = fun.cardsToday ?? 0;
  const goal = settings.dailyCards;
  const met = goal > 0 && cards >= goal;
  return (
    <div className="card ck ck-end">
      <Confetti />
      <div className="stage ck-stage">
        <div className="ck-col ck-end-col">
          <div className="ck-well zh" lang="zh-Hant-TW">做得好！</div>
          <div className="ck-sub">Nice work · {summary.answered} card{summary.answered === 1 ? '' : 's'}</div>
          <DailyRing done={cards} total={goal} />
          <div className="ck-time">
            {met && <span className="met"><Icon name="check" size={14} stroke={3} />Goal reached</span>}
            <span>{fun.minutesToday ?? 0} min today</span>
          </div>
          <div className="ck-stats">
            <div><b className="num">{pct}%</b><span>right</span></div>
            <div><b className="num">{bestCombo ?? summary.bestCombo ?? 0}</b><span>best combo</span></div>
            <div><b className="num">+{xp}</b><span>XP</span></div>
            <div><b className="num">{faded.length}</b><span>words faded</span></div>
          </div>
          {faded.length > 0 && (
            <div className="ck-faded" data-peek-context="summary">
              No pinyin needed now:{' '}
              {faded.map((w, i) => <span key={w.id}>{i > 0 && ' · '}<b><HanziText text={w.hanzi} word={w} /></b></span>)}
            </div>
          )}
        </div>
      </div>
      <div className="dock ck-dock">
        {canMore === false ? (
          <>
            <div className="ck-alldone">That’s all for today. New words come back tomorrow.</div>
            <Button onClick={onDone} autoFocus>Done</Button>
            <button type="button" className="link-btn" onClick={() => navigate('#/practice')}>Practice a deck</button>
          </>
        ) : (
          <>
            <Button onClick={onMore} busy={canMore === null} autoFocus>Keep going · 5 more</Button>
            <button type="button" className="link-btn" onClick={onDone}>Done</button>
          </>
        )}
      </div>
    </div>
  );
}
