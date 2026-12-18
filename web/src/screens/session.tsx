// Runs one Session: fetches cards, picks the screen by card.kind (02 Review, 11 Word intro, 04 Fill blank,
// 05 Listening, 03 Speaking), and goes to 16 Summary at the end. `panel` = the D1 side panel on Today (Mac).
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Card, GradeResult, Outcome, Session, SessionMode } from '../engine/types';
import { Button, ModeToggle, ProgressBar } from '../ui/components';
import { useEngine } from '../ui/engine-context';
import { Icon } from '../ui/icons';
import { goBack, navigate } from '../ui/router';
import { closeSession, openSession, setLastSummary } from '../ui/session-store';
import { BuildCard, FlipCard, ListenPickCard, MeaningCard, ReverseCard, ToneCard } from './cards';
import { CardsSession } from './cards-session';
import { ClozeCard } from './cloze';
import { ListeningCard } from './listening';
import { ReviewCard } from './review';
import { SpeakingCard } from './speaking';
import { WordIntroCard } from './word';

export interface CardProps<K extends Card['kind']> {
  card: Extract<Card, { kind: K }>;
  /** Records the outcome; resolves with the grade. */
  answer: (o: Outcome) => Promise<GradeResult>;
  /** Shows the next card. */
  next: () => void;
  panel?: boolean;
}

const MODE_TITLE: Record<SessionMode, string> = {
  review: 'Review', new: 'New words', speaking: 'Speaking', cloze: 'Fill in the blank', listening: 'Listening', mixed: 'Practice', verify: 'Check',
  cards: 'Cards',
};

/** The screen for one card. `cards` = inside a Cards session (① flip is the swipe card there). */
export function CardView({ card, cards = false, ...p }: { card: Card; answer: (o: Outcome) => Promise<GradeResult>; next: () => void; panel?: boolean; cards?: boolean }) {
  switch (card.kind) {
    case 'flip': return cards ? <FlipCard card={card} {...p} /> : <ReviewCard card={card} {...p} />;
    case 'intro': return <WordIntroCard card={card} {...p} />;
    case 'cloze': return <ClozeCard card={card} {...p} />;
    case 'listen': return <ListeningCard card={card} {...p} />;
    case 'speak': return <SpeakingCard card={card} {...p} />;
    case 'verify': return <VerifyCard card={card} {...p} />;
    case 'meaning': return <MeaningCard card={card} {...p} />;
    case 'reverse': return <ReverseCard card={card} {...p} />;
    case 'listenpick': return <ListenPickCard card={card} {...p} />;
    case 'tone': return <ToneCard card={card} {...p} />;
    case 'build': return <BuildCard card={card} {...p} />;
  }
}

export function SessionScreen({ mode, panel = false, onFinished }: { mode: SessionMode; panel?: boolean; onFinished?: () => void }) {
  if (mode === 'cards') return <CardsSession panel={panel} onFinished={onFinished} />;
  return <ClassicSession mode={mode} panel={panel} onFinished={onFinished} />;
}

function ClassicSession({ mode, panel = false, onFinished }: { mode: SessionMode; panel?: boolean; onFinished?: () => void }) {
  const engine = useEngine();
  const slot = panel ? 'panel' : 'main';
  const [session, setSession] = useState<Session | null>(null);
  const [card, setCard] = useState<Card | null | undefined>(undefined); // undefined = loading
  const [error, setError] = useState<string | null>(null);
  const [, force] = useState(0);
  const [seq, setSeq] = useState(0); // one per card shown, so answering never remounts the card
  const sessRef = useRef<Session | null>(null);
  const liveRef = useRef<{ card: Card | null } | null>(null);
  /** The shown card was graded (so moving on needs no skip). */
  const answeredRef = useRef(false);

  const finish = useCallback((s: Session) => {
    const sum = s.finish();
    closeSession(mode, slot);
    setLastSummary(sum);
    if (panel) { setCard(null); onFinished?.(); }
    else navigate('#/summary', { replace: true });
  }, [mode, slot, panel, onFinished]);

  const advance = useCallback(async (s: Session) => {
    try {
      const c = await s.next();
      if (liveRef.current) liveRef.current.card = c;
      if (!c && s.done() > 0) { finish(s); return; }
      answeredRef.current = false;
      setSeq((n) => n + 1);
      setCard(c);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
    }
  }, [finish]);

  useEffect(() => {
    let alive = true;
    setCard(undefined); setError(null);
    openSession(engine, mode, slot).then((live) => {
      if (!alive) return;
      sessRef.current = live.session;
      liveRef.current = live;
      setSession(live.session);
      if (live.card) { setSeq((n) => n + 1); setCard(live.card); } else void advance(live.session);
    }, (e) => alive && setError(e instanceof Error ? e.message : 'Could not start the session.'));
    return () => { alive = false; };
  }, [engine, mode, slot, advance]);

  const answer = useCallback(async (o: Outcome) => {
    const s = sessRef.current!;
    const r = await s.answer(card as Card, o);
    answeredRef.current = true;
    force((n) => n + 1);
    return r;
  }, [card]);
  const next = useCallback(() => {
    const s = sessRef.current;
    if (!s) return;
    // Moving on without a grade (e.g. Speaking with no speech key): the card stays due.
    if (card && !answeredRef.current) s.skip(card);
    void advance(s);
  }, [advance, card]);

  const done = session?.done() ?? 0;
  const total = Math.max(session?.total() ?? 0, done);
  const close = () => goBack('#/today');

  let bar;
  if (panel) {
    bar = (
      <div className="session-bar">
        <span className="label">{MODE_TITLE[mode]}</span>
        <ProgressBar value={total ? done / total : 0} label={`${MODE_TITLE[mode]} progress`} />
        <span className="n num">{Math.min(done + 1, total) || 0} / {total}</span>
      </div>
    );
  } else if (card?.kind === 'speak') {
    bar = (
      <div className="session-bar">
        <button type="button" className="icon-btn press" aria-label="Close" onClick={close}><Icon name="back" size={22} stroke={2} /></button>
        <span className="title">Speaking · {Math.min(done + 1, total)} of {total}</span>
        <ModeToggle />
      </div>
    );
  } else {
    bar = (
      <div className="session-bar">
        <button type="button" className="icon-btn press" aria-label="Close" onClick={close}><Icon name="close" size={22} stroke={2} /></button>
        <ProgressBar value={total ? done / total : 0} label={`${MODE_TITLE[mode]} progress`} />
        {card && card.kind !== 'cloze' && <span className="n num" aria-label={`Card ${Math.min(done + 1, total)} of ${total}`}>{Math.min(done + 1, total)} / {total}</span>}
        {card && (card.kind === 'cloze' || card.kind === 'flip' || card.kind === 'listen') && <ModeToggle />}
      </div>
    );
  }

  let body;
  if (error) {
    body = <div className="center-msg"><b>Something went wrong</b><span>{error}</span></div>;
  } else if (card === undefined) {
    body = <div className="card" aria-busy="true" />;
  } else if (card === null) {
    body = panel ? (
      <div className="panel-empty fade-in"><b>{MODE_TITLE[mode]} done</b><span>Nice work. The plan moves on by itself.</span></div>
    ) : (
      <div className="card fade-in">
        <div className="center-msg"><b>Nothing here right now</b><span>{mode === 'review' ? 'No cards are due. Come back later today.' : 'There are no cards for this practice yet.'}</span></div>
        <div className="dock"><Button onClick={() => navigate('#/today')}>Back to Today</Button></div>
      </div>
    );
  } else {
    body = <CardView key={`${card.cardId}:${seq}`} card={card} answer={answer} next={next} panel={panel} />;
  }

  return (
    <section className="session" data-peek-context={mode} aria-label={MODE_TITLE[mode]}>
      {bar}
      {body}
    </section>
  );
}

/** Placement-seeded check (Wave 2 placement makes these). Kept minimal: do you know it? */
function VerifyCard({ card, answer, next }: CardProps<'verify'>) {
  const [busy, setBusy] = useState(false);
  const go = async (known: boolean) => { setBusy(true); await answer({ kind: 'verify', known }); next(); };
  return (
    <div className="card fade-in">
      <div className="stage"><div className="headword"><div className="h">{card.word.hanzi}</div><div className="mean">Do you know this word?</div></div></div>
      <div className="dock split">
        <Button variant="soft" disabled={busy} onClick={() => go(false)}>Not sure</Button>
        <Button disabled={busy} onClick={() => go(true)}>I know it</Button>
      </div>
    </div>
  );
}
