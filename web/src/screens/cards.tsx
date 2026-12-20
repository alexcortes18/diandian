// Cards (CONTRACTS §10): ① flip with swipe, ③ meaning, ④ English → hanzi, ⑤ listen & pick, ⑥ tone game,
// ⑦ build the word, ⑧ match-pairs bonus round. Each card answers once, shows green/red at once, and moves on
// by itself 0.8 s after a right answer (tap or Enter to go sooner); a wrong answer waits for Continue.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Grade, MatchRound, Outcome, Tone, Word } from '../engine/types';
import { Button, KeyHints, Option, type KeyHint, type OptionState } from '../ui/components';
import { useEngine, useSettings } from '../ui/engine-context';
import { isHan } from '../ui/format';
import { MAC, useMedia } from '../ui/media';
import { swipeDecision, useReducedMotion, type Swipe } from '../ui/fun';
import { Icon, PlayGlyph } from '../ui/icons';
import { BubbleScope, HanziText, Pinyin, Reading, SentenceRuby } from '../ui/ruby';
import { useKeys } from '../ui/session-store';
import { play, stopAudio } from '../ui/voice';
import type { CardProps } from './session';

/** Delay before a right answer moves on by itself. */
export const AUTO_MS = 800;

/* ───────────── shared answer flow ───────────── */

type Verdict = 'idle' | 'right' | 'wrong';

/**
 * Sends the outcome at once (the screen already shows green/red), then moves on: by itself after AUTO_MS when
 * right, on Continue when wrong. `go` never runs before the answer is saved.
 */
function useAnswerFlow(answer: CardProps<'meaning'>['answer'], next: () => void) {
  const [verdict, setVerdict] = useState<Verdict>('idle');
  const [idk, setIdk] = useState(false);
  const pending = useRef<Promise<unknown> | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const went = useRef(false);
  const nextRef = useRef(next);
  nextRef.current = next;
  useEffect(() => () => clearTimeout(timer.current), []);

  const go = useCallback(async () => {
    if (went.current || !pending.current) return;
    went.current = true;
    clearTimeout(timer.current);
    try { await pending.current; } finally { nextRef.current(); }
  }, []);
  /** `dontKnow`: "I don't know" — shown like a wrong answer, but without the red "Not quite". */
  const send = useCallback((o: Outcome, right: boolean, dontKnow = false) => {
    if (pending.current) return;
    if (dontKnow) setIdk(true);
    setVerdict(right ? 'right' : 'wrong');
    pending.current = answer(o).catch(() => undefined);
    if (right) timer.current = window.setTimeout(() => void go(), AUTO_MS);
  }, [answer, go]);
  return { verdict, answered: verdict !== 'idle', send, go, idk };
}

/** "I don't know": instead of guessing, see the answer (graded Again, so the word comes back soon). */
const IDK_KEYS: readonly KeyHint[] = [['0', 'I don’t know']];

/**
 * Bottom of a card: "I don't know" + keys hint while answering; a green line after a right answer; the sheet after
 * a wrong one (or the answer, calmly, after "I don't know").
 */
function Footer({ verdict, onContinue, wrong, idle, keys, idk, onDontKnow }: {
  verdict: Verdict; onContinue: () => void; wrong?: ReactNode; idle?: ReactNode; keys?: readonly KeyHint[];
  idk?: boolean; onDontKnow?: () => void;
}) {
  if (verdict === 'wrong') {
    return (
      <div className="sheet ck-sheet" role="status">
        <div className="h">{idk
          ? <b className="idk"><Icon name="eye" size={20} stroke={2.2} />Here’s the answer</b>
          : <b className="bad"><Icon name="close" size={20} stroke={2.6} />Not quite</b>}</div>
        {wrong && <div className="ck-answer">{wrong}</div>}
        <Button onClick={onContinue} autoFocus>Continue</Button>
      </div>
    );
  }
  if (verdict === 'right') {
    return (
      <div className="dock ck-dock">
        <button type="button" className="ck-right" onClick={onContinue} aria-label="Right. Continue">
          <Icon name="check" size={20} stroke={2.6} />Right
        </button>
      </div>
    );
  }
  const dontKnow = onDontKnow && (
    <button type="button" className="btn line ck-idk press" onClick={onDontKnow}>I don’t know</button>
  );
  return (
    <div className="dock ck-dock">
      {idle && dontKnow ? <div className="ck-idk-row">{dontKnow}{idle}</div> : idle ?? dontKnow}
      {keys && <KeyHints hints={onDontKnow ? [...keys, ...IDK_KEYS] : keys} />}
    </div>
  );
}

/** The word with its reading and meaning, for the wrong-answer sheet. */
function WordAnswer({ word }: { word: Word }) {
  return (
    <div className="ck-wa">
      <span className="zh hz"><HanziText text={word.hanzi} word={word} /></span>
      <span className="py"><Reading word={word} /></span>
      <span className="mn">{word.meanings[0] ?? ''}</span>
    </div>
  );
}

function useSay(word: Word) {
  const engine = useEngine();
  const { audioRate } = useSettings();
  return useCallback(() => void play(engine.audioUrl(word), { rate: audioRate, fallbackText: word.hanzi }).catch(() => undefined),
    [engine, word, audioRate]);
}

/** Tap anywhere on the card to move on once a right answer shows. */
function continueOnTap(answered: boolean, verdict: Verdict, go: () => void) {
  return answered && verdict === 'right' ? { onClick: () => go() } : {};
}

/** Two cards peeking beneath the card on top (drawn behind it, never moved with it). */
export function Stack() {
  return <div className="ck-stack" aria-hidden="true"><i /><i /></div>;
}

/** The prompt of a quiz card (③–⑦), shown as a card on its stack. */
function PromptCard({ children }: { children: ReactNode }) {
  return (
    <div className="ck-pdeck">
      <Stack />
      <div className="ck-pcard ck-prompt">{children}</div>
    </div>
  );
}

/** Number of characters, so long words shrink to fit the card (CSS --n). */
export const hzLen = (hanzi: string) => ({ ['--n' as string]: Math.max(1, [...hanzi].length) });

const PICK: readonly KeyHint[] = [['1–4', 'pick'], ['Enter', 'continue']];

/* ───────────── ① flip card and new words: flip, then swipe (Anki: Show answer → grade) ───────────── */

export interface SwipeApi {
  flipped: boolean;
  gone: Swipe | null;
  /** Answers in that direction: the card flies off, the answer saves, then the next card comes. */
  commit: (s: Swipe) => Promise<void>;
  flip: () => void;
}

/**
 * A card on the deck. Tap (or Space) flips it; swipe left / right / up answers it, from either side.
 * Shared by ① and new words, which differ only in their faces, stamps, answers, dock and keys.
 */
export function SwipeCard({ front, back, label, stamps, onSwipe, next, dock, keys, testId = 'flip-card', className = '' }: {
  front: ReactNode;
  back: (flipped: boolean) => ReactNode;
  label: (flipped: boolean) => string;
  stamps: Record<Swipe, string>;
  /** Saves the answer for that direction (ms = time on the card). */
  onSwipe: (s: Swipe, ms: number) => Promise<unknown>;
  next: () => void;
  dock: (api: SwipeApi) => ReactNode;
  keys: (api: SwipeApi) => Record<string, () => void>;
  testId?: string;
  className?: string;
}) {
  const reduced = useReducedMotion();
  const [flipped, setFlipped] = useState(false);
  const [drag, setDrag] = useState<{ dx: number; dy: number } | null>(null);
  const [gone, setGone] = useState<Swipe | null>(null);
  const t0 = useRef(performance.now());
  const start = useRef<{ x: number; y: number; t: number; id: number; moved: boolean } | null>(null);
  const suppressClick = useRef(false);
  const el = useRef<HTMLDivElement>(null);

  const goneRef = useRef(false);
  const commit = useCallback(async (s: Swipe) => {
    if (goneRef.current) return;
    goneRef.current = true;
    setGone(s);
    setDrag(null);
    const saved = onSwipe(s, Math.round(performance.now() - t0.current)).catch(() => undefined);
    await Promise.all([saved, new Promise((r) => setTimeout(r, reduced ? 0 : 230))]);
    next();
  }, [onSwipe, next, reduced]);

  const flip = useCallback(() => { if (!goneRef.current) setFlipped((f) => !f); }, []);
  const api: SwipeApi = { flipped, gone, commit, flip };

  const onPointerDown = (e: React.PointerEvent) => {
    if (gone || (e.pointerType === 'mouse' && e.button !== 0)) return;
    start.current = { x: e.clientX, y: e.clientY, t: performance.now(), id: e.pointerId, moved: false };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const s = start.current;
    if (!s || s.id !== e.pointerId) return;
    const dx = e.clientX - s.x, dy = e.clientY - s.y;
    if (!s.moved && Math.hypot(dx, dy) < 8) return;
    if (!s.moved) { s.moved = true; try { el.current?.setPointerCapture?.(e.pointerId); } catch { /* jsdom */ } }
    setDrag({ dx, dy: Math.min(dy, 40) });
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const s = start.current;
    start.current = null;
    if (!s || s.id !== e.pointerId) return;
    if (!s.moved) return; // a tap: the click handler flips
    suppressClick.current = true;
    const d = swipeDecision(e.clientX - s.x, e.clientY - s.y, performance.now() - s.t);
    if (d) void commit(d); else setDrag(null);
  };
  const onClick = (e: React.MouseEvent) => {
    if (suppressClick.current) { suppressClick.current = false; return; }
    // The back stays up (its words open the bubble); only the front flips on a tap.
    if (!flipped && !(e.target as Element).closest?.('button, a')) flip();
  };

  useKeys(keys(api));

  const dx = drag?.dx ?? 0, dy = drag?.dy ?? 0;
  const lean = drag ? swipeDecision(dx, dy, 1000) : null;
  const pull = Math.min(1, Math.max(Math.abs(dx), dy < 0 ? -dy : 0) / 96);
  let transform = drag ? `translate(${dx}px, ${dy}px) rotate(${dx / 18}deg)` : '';
  if (gone && !reduced) {
    transform = gone === 'up' ? 'translate(0, -120%) rotate(0deg)' : `translate(${gone === 'right' ? 140 : -140}%, 20px) rotate(${gone === 'right' ? 18 : -18}deg)`;
  }

  return (
    <div className={`card ck ck-flipcard${className ? ` ${className}` : ''}`}>
      <div className="stage ck-stage">
        <div className="ck-col ck-flip-col">
          <div className="ck-deck">
            <Stack />
            <div ref={el} className={`ck-flip${drag ? ' dragging' : ''}${gone ? ' gone' : ''}`}
              style={{ transform: transform || undefined, opacity: gone && reduced ? 0 : undefined }}
              onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
              onPointerCancel={() => { start.current = null; setDrag(null); }}
              onClick={onClick} data-testid={testId}
              role="group" aria-roledescription="flash card" aria-label={label(flipped)}>
              <div className={`ck-inner${flipped ? ' flipped' : ''}`}>
                <div className="ck-face front" aria-hidden={flipped}>{front}</div>
                <div className="ck-face back" aria-hidden={!flipped}>{back(flipped)}</div>
              </div>
              <i className="ck-glow good" style={{ opacity: lean === 'right' || lean === 'up' || gone === 'right' || gone === 'up' ? 1 : dx > 0 ? pull * 0.7 : 0 }} />
              <i className="ck-glow bad" style={{ opacity: lean === 'left' || gone === 'left' ? 1 : dx < 0 ? pull * 0.7 : 0 }} />
              {(lean || gone) && <span className={`ck-stamp ${lean ?? gone}`}>{stamps[(lean ?? gone)!]}</span>}
            </div>
          </div>
        </div>
      </div>
      <div className="dock ck-dock">{dock(api)}</div>
    </div>
  );
}

const STAMP: Record<Swipe, string> = { left: 'Forgot', right: 'Got it', up: 'Too easy' };
const GRADE_OF: Record<Swipe, Grade> = { left: 1, right: 3, up: 4 };
const HOLD_EASY_MS = 550;
const FLIP_FRONT_KEYS: readonly KeyHint[] = [['Space', 'flip'], ['←', 'Forgot'], ['→', 'Got it'], ['↑', 'Too easy']];
const FLIP_BACK_KEYS: readonly KeyHint[] = [['←', 'Forgot'], ['→', 'Got it'], ['↑', 'Too easy'], ['P', 'play']];

export function FlipCard({ card, answer, next }: CardProps<'flip'>) {
  const mac = useMedia(MAC);
  const say = useSay(card.word);
  const { word, sentence, intervals } = card;
  const [holding, setHolding] = useState(false);
  const holdTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(holdTimer.current), []);
  const onSwipe = useCallback((s: Swipe, ms: number) => {
    clearTimeout(holdTimer.current);
    return answer({ kind: 'flip', grade: GRADE_OF[s], ms });
  }, [answer]);

  return (
    <SwipeCard
      label={(flipped) => (flipped ? `${word.hanzi}: ${word.meanings[0] ?? ''}. Swipe right if you got it, left if you forgot` : `${word.hanzi}. Tap to flip`)}
      stamps={STAMP} onSwipe={onSwipe} next={next}
      keys={({ flipped, commit, flip }) => ({
        ' ': flip, ArrowLeft: () => void commit('left'), ArrowRight: () => void commit('right'), ArrowUp: () => void commit('up'),
        Enter: () => (flipped ? void commit('right') : flip()), p: say,
        '1': () => void commit('left'), '3': () => void commit('right'), '4': () => void commit('up'),
      })}
      front={<>
        <BubbleScope disable={word.id}><div className="ck-hz big" style={hzLen(word.hanzi)}><HanziText text={word.hanzi} word={word} /></div></BubbleScope>
        <div className="ck-hint">{mac ? 'Click to flip' : 'Tap to flip'}</div>
      </>}
      back={(flipped) => <>
        <div className="ck-hz med" style={hzLen(word.hanzi)}><HanziText text={word.hanzi} word={word} /></div>
        <div className="ck-py-row">
          <span className="ck-py"><Reading word={word} /></span>
          <button type="button" className="ck-audio press" aria-label="Play the word (P)" onClick={(e) => { e.stopPropagation(); say(); }} tabIndex={flipped ? 0 : -1}>
            <Icon name="sound" size={16} />
          </button>
        </div>
        <div className="ck-mean">{word.meanings.slice(0, 2).join('; ') || '—'}</div>
        {sentence && (
          <div className="ck-ex">
            <div className="s"><SentenceRuby sentence={sentence} highlight={word.id} /></div>
            <div className="tr">{sentence.en}</div>
          </div>
        )}
      </>}
      dock={({ flipped, gone, commit, flip }) => {
        // Hold "Got it" for "too easy".
        const holdStart = () => {
          setHolding(true);
          holdTimer.current = window.setTimeout(() => { holdTimer.current = undefined; setHolding(false); void commit('up'); }, HOLD_EASY_MS);
        };
        const holdEnd = (fire: boolean) => {
          if (holdTimer.current === undefined) return;
          clearTimeout(holdTimer.current);
          holdTimer.current = undefined;
          setHolding(false);
          if (fire) void commit('right');
        };
        return <>
          {flipped ? (
            <div className="ck-btns">
              <button type="button" className="btn ck-bad press" disabled={!!gone} onClick={() => void commit('left')}>
                <Icon name="close" size={18} stroke={2.6} />Forgot{intervals[1] && <small className="ck-ivl">{intervals[1]}</small>}
              </button>
              <button type="button" className={`btn ck-good press${holding ? ' holding' : ''}`} disabled={!!gone}
                title={`Hold for “too easy”${intervals[4] ? ` (${intervals[4]})` : ''}`}
                onPointerDown={holdStart} onPointerUp={() => holdEnd(true)} onPointerLeave={() => holdEnd(false)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void commit('right'); } }}
                onClick={(e) => { if (e.detail === 0) void commit('right'); }}>
                <Icon name="check" size={18} stroke={2.6} />Got it{intervals[3] && <small className="ck-ivl">{intervals[3]}</small>}
              </button>
            </div>
          ) : (
            <>
              <button type="button" className="ck-swipe-hint" onClick={flip}>← swipe: forgot · swipe: got it →</button>
              <button type="button" className="btn line ck-show press" onClick={flip} tabIndex={-1}>Show answer</button>
            </>
          )}
          <KeyHints hints={flipped ? FLIP_BACK_KEYS : FLIP_FRONT_KEYS} />
        </>;
      }}
    />
  );
}

/* ───────────── ③ ④ ⑤ choice cards ───────────── */

function optionState(i: number, right: number, picked: number | null): OptionState {
  if (picked === null) return 'idle';
  if (i === right) return 'ok';
  if (i === picked) return 'bad';
  return 'dim';
}

/** ③ What does it mean? Hanzi → 4 English options. */
export function MeaningCard({ card, answer, next }: CardProps<'meaning'>) {
  const { word } = card;
  const say = useSay(word);
  const flow = useAnswerFlow(answer, next);
  const [picked, setPicked] = useState<number | null>(null);
  const t0 = useRef(performance.now());
  const choose = (i: number) => {
    if (flow.answered || i >= card.options.length) return;
    setPicked(i);
    const ms = Math.round(performance.now() - t0.current);
    flow.send({ kind: 'choice', correct: i === card.answer, ms }, i === card.answer);
    say();
  };
  const dontKnow = () => {
    if (flow.answered) return;
    setPicked(-1);
    flow.send({ kind: 'choice', correct: false, ms: Math.round(performance.now() - t0.current), dontKnow: true }, false, true);
    say();
  };
  useKeys({ '1': () => choose(0), '2': () => choose(1), '3': () => choose(2), '4': () => choose(3), '0': dontKnow, '?': dontKnow, Enter: () => void flow.go(), ' ': () => void flow.go(), p: say });
  return (
    <div className="card ck">
      <div className="stage ck-stage" {...continueOnTap(flow.answered, flow.verdict, flow.go)}>
        <div className="ck-col ck-top">
          <PromptCard>
            {flow.answered
              ? <div className="ck-hz med" style={hzLen(word.hanzi)}><HanziText text={word.hanzi} word={word} /></div>
              : <BubbleScope disable={word.id}><div className="ck-hz med" style={hzLen(word.hanzi)}><HanziText text={word.hanzi} word={word} /></div></BubbleScope>}
            <div className="ck-py ck-reserve" aria-hidden={!flow.answered}>{flow.answered && <Reading word={word} />}</div>
          </PromptCard>
          <div className="ck-q">What does it mean?</div>
          <div className="opts-col ck-opts" role="group" aria-label="Meanings">
            {card.options.map((o, i) => (
              <Option key={i} latin state={optionState(i, card.answer, picked)} disabled={flow.answered} onClick={() => choose(i)}
                aria-label={`${i + 1}: ${o}`}>{o}</Option>
            ))}
          </div>
        </div>
      </div>
      <Footer verdict={flow.verdict} onContinue={() => void flow.go()} wrong={<WordAnswer word={word} />} keys={[...PICK, ['P', 'play']]}
        idk={flow.idk} onDontKnow={dontKnow} />
    </div>
  );
}

/** 2×2 hanzi tiles for ④ and ⑤. Pinyin shows under the right one after answering. */
function HanziTiles({ options, right, picked, onPick, label }: {
  options: Word[]; right: number; picked: number | null; onPick: (i: number) => void; label: string;
}) {
  return (
    <div className="opts-grid ck-tiles" role="group" aria-label={label}>
      {options.map((o, i) => {
        const st = optionState(i, right, picked);
        return (
          <Option key={o.id} state={st} disabled={picked !== null} onClick={() => onPick(i)} aria-label={`${i + 1}: ${o.hanzi}`}>
            <span className="ck-tile-in">
              <span className="zh">{o.hanzi}</span>
              {picked !== null && (i === right || i === picked) && <small className="ck-tile-py"><Pinyin syl={o.syl} tones={o.tones} /></small>}
            </span>
          </Option>
        );
      })}
    </div>
  );
}

/** ④ English → hanzi: "Which one is “library”?" */
export function ReverseCard({ card, answer, next }: CardProps<'reverse'>) {
  const { word } = card;
  const say = useSay(word);
  const flow = useAnswerFlow(answer, next);
  const [picked, setPicked] = useState<number | null>(null);
  const right = card.options.findIndex((o) => o.id === word.id);
  const t0 = useRef(performance.now());
  const choose = (i: number) => {
    if (flow.answered || i >= card.options.length) return;
    setPicked(i);
    flow.send({ kind: 'choice', correct: i === right, ms: Math.round(performance.now() - t0.current) }, i === right);
    say();
  };
  const dontKnow = () => {
    if (flow.answered) return;
    setPicked(-1);
    flow.send({ kind: 'choice', correct: false, ms: Math.round(performance.now() - t0.current), dontKnow: true }, false, true);
    say();
  };
  useKeys({ '1': () => choose(0), '2': () => choose(1), '3': () => choose(2), '4': () => choose(3), '0': dontKnow, '?': dontKnow, Enter: () => void flow.go(), ' ': () => void flow.go() });
  return (
    <div className="card ck">
      <div className="stage ck-stage" {...continueOnTap(flow.answered, flow.verdict, flow.go)}>
        <div className="ck-col ck-top">
          <PromptCard>
            <div className="ck-sub">Which one is</div>
            <div className="ck-en">“{word.meanings[0] ?? '—'}”</div>
          </PromptCard>
          <HanziTiles options={card.options} right={right} picked={picked} onPick={choose} label="Words" />
        </div>
      </div>
      <Footer verdict={flow.verdict} onContinue={() => void flow.go()} wrong={<WordAnswer word={word} />} keys={PICK}
        idk={flow.idk} onDontKnow={dontKnow} />
    </div>
  );
}

/** ⑤ Listen & pick: hear the word, tap its hanzi. Plays once by itself. */
export function ListenPickCard({ card, answer, next }: CardProps<'listenpick'>) {
  const { word } = card;
  const flow = useAnswerFlow(answer, next);
  const [picked, setPicked] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const plays = useRef(0);
  const slow = useRef(false);
  const t0 = useRef<number | null>(null);
  const right = card.options.findIndex((o) => o.id === word.id);

  const listen = useCallback(async (rate: 1 | 0.8 = 1) => {
    plays.current += 1;
    if (rate === 0.8) slow.current = true;
    if (t0.current === null) t0.current = performance.now();
    setPlaying(true);
    try { await play(card.audioUrl, { rate, fallbackText: word.hanzi }); } catch { /* no audio */ } finally { setPlaying(false); }
  }, [card.audioUrl, word.hanzi]);
  useEffect(() => { void listen(); return () => stopAudio(); }, [card.cardId]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = (i: number) => {
    if (flow.answered || i >= card.options.length) return;
    setPicked(i);
    const ms = Math.round(performance.now() - (t0.current ?? performance.now()));
    flow.send({ kind: 'choice', correct: i === right, ms, replays: Math.max(0, plays.current - 1), slow: slow.current }, i === right);
  };
  const dontKnow = () => {
    if (flow.answered) return;
    setPicked(-1);
    const ms = Math.round(performance.now() - (t0.current ?? performance.now()));
    flow.send({ kind: 'choice', correct: false, ms, replays: Math.max(0, plays.current - 1), slow: slow.current, dontKnow: true }, false, true);
  };
  useKeys({
    '1': () => choose(0), '2': () => choose(1), '3': () => choose(2), '4': () => choose(3), '0': dontKnow, '?': dontKnow,
    r: () => void listen(), s: () => void listen(0.8), Enter: () => void flow.go(), ' ': () => void flow.go(),
  });
  return (
    <div className="card ck">
      <div className="stage ck-stage" {...continueOnTap(flow.answered, flow.verdict, flow.go)}>
        <div className="ck-col ck-top">
          <PromptCard>
            <div className="ck-player">
              <button type="button" className={`play-big press${playing ? ' playing' : ''}`} aria-label="Play again (R)" onClick={(e) => { e.stopPropagation(); void listen(); }}>
                {playing ? <Icon name="sound" size={32} stroke={2} /> : <PlayGlyph size={30} />}
              </button>
              <div className="ck-replay">
                <button type="button" className="text-btn accent" onClick={(e) => { e.stopPropagation(); void listen(); }}>Replay</button>
                <span aria-hidden="true">·</span>
                <button type="button" className="text-btn accent" aria-label="Replay slowly (S)" onClick={(e) => { e.stopPropagation(); void listen(0.8); }}>0.8×</button>
              </div>
            </div>
          </PromptCard>
          <HanziTiles options={card.options} right={right} picked={picked} onPick={choose} label="Which word did you hear?" />
        </div>
      </div>
      <Footer verdict={flow.verdict} onContinue={() => void flow.go()} wrong={<WordAnswer word={word} />} keys={[['R', 'replay'], ['S', 'slower'], ['1–4', 'pick']]}
        idk={flow.idk} onDontKnow={dontKnow} />
    </div>
  );
}

/* ───────────── ⑥ tone game ───────────── */

/** Pitch contour of each tone (ˉ ˊ ˇ ˋ ·), drawn so it reads at a glance. */
const CONTOUR: Record<number, ReactNode> = {
  1: <path d="M5 7h14" />,
  2: <path d="M5 17L19 7" />,
  3: <path d="M5 9c3 9 7 9 14-2" />,
  4: <path d="M5 7l14 10" />,
  5: <circle cx="12" cy="13" r="2.4" fill="currentColor" stroke="none" />,
};
function ToneGlyph({ tone }: { tone: Tone }) {
  return (
    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {CONTOUR[tone]}
    </svg>
  );
}

export const TONE_MARKS: { tone: Tone; mark: string; name: string }[] = [
  { tone: 1, mark: 'ˉ', name: 'first tone' }, { tone: 2, mark: 'ˊ', name: 'second tone' }, { tone: 3, mark: 'ˇ', name: 'third tone' },
  { tone: 4, mark: 'ˋ', name: 'fourth tone' }, { tone: 5, mark: '·', name: 'neutral tone' },
];

export function ToneCard({ card, answer, next }: CardProps<'tone'>) {
  const { word } = card;
  const say = useSay(word);
  const flow = useAnswerFlow(answer, next);
  const cps = useMemo(() => [...word.hanzi], [word.hanzi]);
  const rows = useMemo(() => cps.map((c, i) => (isHan(c) && word.tones[i] ? i : -1)).filter((i) => i >= 0), [cps, word.tones]);
  const [picked, setPicked] = useState<(Tone | null)[]>(() => cps.map(() => null));
  const [checked, setChecked] = useState(false);
  const t0 = useRef(performance.now());
  const ready = rows.every((i) => picked[i] !== null);

  const pick = (i: number, t: Tone) => { if (!checked) setPicked((p) => p.map((x, j) => (j === i ? t : x))); };
  const check = () => {
    if (checked || !ready) return;
    setChecked(true);
    const full = cps.map((_, i) => (rows.includes(i) ? picked[i]! : 0)) as Tone[];
    const right = rows.every((i) => full[i] === word.tones[i]);
    flow.send({ kind: 'tone', picked: full, ms: Math.round(performance.now() - t0.current) }, right);
    say();
  };
  const dontKnow = () => {
    if (checked) return;
    setChecked(true);
    flow.send({ kind: 'tone', picked: [], ms: Math.round(performance.now() - t0.current), dontKnow: true }, false, true);
    say();
  };
  const keyPick = (t: Tone) => {
    const i = rows.find((r) => picked[r] === null);
    if (i !== undefined) pick(i, t);
  };
  const undo = () => {
    const filled = rows.filter((r) => picked[r] !== null);
    if (filled.length) setPicked((p) => p.map((x, j) => (j === filled[filled.length - 1] ? null : x)));
  };
  useKeys({
    '1': () => keyPick(1), '2': () => keyPick(2), '3': () => keyPick(3), '4': () => keyPick(4), '5': () => keyPick(5), '0': () => keyPick(5),
    Backspace: undo, Enter: () => (checked ? void flow.go() : check()), ' ': () => checked && void flow.go(), '?': dontKnow,
  });

  return (
    <div className="card ck">
      <div className="stage ck-stage" {...continueOnTap(flow.answered, flow.verdict, flow.go)}>
        <div className="ck-col ck-top">
          <PromptCard>
            <BubbleScope disable={word.id}><div className="ck-hz med" style={hzLen(word.hanzi)}><HanziText text={word.hanzi} word={word} /></div></BubbleScope>
            <div className="ck-py ck-reserve" aria-hidden={!checked}>{checked && <Pinyin syl={word.syl} tones={word.tones} />}</div>
            <div className="ck-sub">{word.meanings[0] ?? ''} · pick the tones</div>
          </PromptCard>
          <div className="ck-tones">
            {rows.map((i) => (
              <div className="ck-tone-row" key={i} role="radiogroup" aria-label={`Tone of ${cps[i]}`}>
                <span className="s zh">{cps[i]}</span>
                {TONE_MARKS.map(({ tone, mark, name }) => {
                  const on = picked[i] === tone;
                  const isRight = checked && word.tones[i] === tone;
                  const isWrong = checked && on && !isRight;
                  const cls = ['tb', 'press', (on || isRight) && `on${tone}`, isWrong && 'bad', isRight && 'right'].filter(Boolean).join(' ');
                  return (
                    <button key={tone} type="button" role="radio" aria-checked={on} aria-label={`${cps[i]}: ${name}`}
                      className={cls} disabled={checked} onClick={() => pick(i, tone)} title={mark}><ToneGlyph tone={tone} /></button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>
      <Footer verdict={flow.verdict} onContinue={() => void flow.go()}
        wrong={<WordAnswer word={word} />}
        idle={<Button disabled={!ready} onClick={check}>Check</Button>}
        keys={[['1–4', 'tone'], ['5', 'neutral'], ['⌫', 'undo'], ['Enter', 'check'], ['?', 'I don’t know']]}
        idk={flow.idk} onDontKnow={dontKnow} />
    </div>
  );
}

/* ───────────── ⑦ build the word ───────────── */

export function BuildCard({ card, answer, next }: CardProps<'build'>) {
  const { word } = card;
  const say = useSay(word);
  const flow = useAnswerFlow(answer, next);
  const target = useMemo(() => [...word.hanzi].filter(isHan), [word.hanzi]);
  const [placed, setPlaced] = useState<number[]>([]); // tile index per filled slot
  const [mistakes, setMistakes] = useState(0);
  const [shake, setShake] = useState<{ i: number; n: number } | null>(null);
  const [gaveUp, setGaveUp] = useState(false);
  const t0 = useRef(performance.now());
  const done = flow.answered;

  const tap = (i: number) => {
    if (done || i >= card.tiles.length || placed.includes(i)) return;
    const need = target[placed.length];
    if (card.tiles[i] !== need) {
      setMistakes((m) => m + 1);
      setShake((s) => ({ i, n: (s?.n ?? 0) + 1 }));
      return;
    }
    const now = [...placed, i];
    setPlaced(now);
    if (now.length === target.length) {
      flow.send({ kind: 'build', correct: true, mistakes, ms: Math.round(performance.now() - t0.current) }, true);
      say();
    }
  };
  const undoFrom = (slot: number) => { if (!done) setPlaced((p) => p.slice(0, slot)); };
  const giveUp = () => {
    if (done) return;
    setGaveUp(true);
    flow.send({ kind: 'build', correct: false, mistakes, ms: Math.round(performance.now() - t0.current), dontKnow: true }, false, true);
    say();
  };
  const keys: Record<string, () => void> = { Backspace: () => undoFrom(Math.max(0, placed.length - 1)), Enter: () => void flow.go(), ' ': () => void flow.go(), '0': giveUp, '?': giveUp };
  card.tiles.slice(0, 9).forEach((_, i) => { keys[String(i + 1)] = () => tap(i); });
  useKeys(keys);

  return (
    <div className="card ck">
      <div className="stage ck-stage" {...continueOnTap(flow.answered, flow.verdict, flow.go)}>
        <div className="ck-col ck-top">
          <PromptCard>
            <div className="ck-sub">Build the word</div>
            <div className="ck-en sm">{word.meanings[0] ?? '—'}</div>
            <div className="ck-py"><Pinyin syl={word.syl} tones={word.tones} sep=" " /></div>
          </PromptCard>
          <div className="ck-slots" role="group" aria-label="Your word">
            {target.map((c, s) => {
              const ti = placed[s];
              const ch = ti !== undefined ? card.tiles[ti] : gaveUp ? c : '';
              const cls = ['ck-slot', 'zh', ti !== undefined && 'f', gaveUp && ti === undefined && 'reveal', done && !gaveUp && 'ok'].filter(Boolean).join(' ');
              return (
                <button key={s} type="button" className={cls} disabled={done || ti === undefined} onClick={() => undoFrom(s)}
                  aria-label={ch ? `Slot ${s + 1}: ${ch}${done ? '' : '. Tap to take it back'}` : `Slot ${s + 1}: empty`}>{ch}</button>
              );
            })}
          </div>
          <div className="ck-pool" role="group" aria-label="Characters">
            {card.tiles.map((c, i) => {
              const used = placed.includes(i);
              return (
                <button key={`${i}:${shake?.i === i ? shake.n : 0}`} type="button"
                  className={`ck-pt zh press${used ? ' used' : ''}${shake?.i === i ? ' shake' : ''}`}
                  disabled={done || used} onClick={() => tap(i)} aria-label={`${i + 1}: ${c}`}>{c}</button>
              );
            })}
          </div>
          <div className="ck-build-foot">
            <span className="ck-mistakes" aria-live="polite">{mistakes ? `${mistakes} wrong tap${mistakes > 1 ? 's' : ''}` : ''}</span>
          </div>
        </div>
      </div>
      <Footer verdict={flow.verdict} onContinue={() => void flow.go()} wrong={<WordAnswer word={word} />} keys={[['1–9', 'tap a character'], ['⌫', 'undo']]}
        idk={flow.idk} onDontKnow={giveUp} />
    </div>
  );
}

/* ───────────── ⑧ match pairs (bonus round) ───────────── */

export const MATCH_SECONDS = 30;

function shuffled<T>(a: T[], seed: number): T[] {
  const out = a.slice();
  let s = seed || 1;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 9301 + 49297) % 233280;
    const j = Math.floor((s / 233280) * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Tap a hanzi, then its meaning (or the other way round). Matched pairs fade; a wrong pair flashes red. */
export function MatchRoundView({ round, onPair, onDone, seconds = MATCH_SECONDS }: {
  round: MatchRound; onPair?: () => void; onDone: (matched: number) => void; seconds?: number;
}) {
  const left = useMemo(() => shuffled(round.pairs.map((p) => p.wordId), 7), [round]);
  const right = useMemo(() => shuffled(round.pairs.map((p) => p.wordId), 13), [round]);
  const byId = useMemo(() => new Map(round.pairs.map((p) => [p.wordId, p])), [round]);
  const [sel, setSel] = useState<{ side: 'zh' | 'en'; id: string } | null>(null);
  const [matched, setMatched] = useState<string[]>([]);
  const [bad, setBad] = useState<{ zh: string; en: string; n: number } | null>(null);
  const [left_s, setLeftS] = useState(seconds);
  const finished = useRef(false);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  const end = useCallback((n: number) => {
    if (finished.current) return;
    finished.current = true;
    doneRef.current(n);
  }, []);
  useEffect(() => {
    const t = window.setInterval(() => setLeftS((s) => Math.max(0, s - 1)), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => { if (left_s === 0) end(matched.length); }, [left_s, matched.length, end]);
  useEffect(() => {
    if (matched.length !== round.pairs.length) return;
    const t = window.setTimeout(() => end(matched.length), 650);
    return () => clearTimeout(t);
  }, [matched.length, round.pairs.length, end]);
  useEffect(() => {
    if (!bad) return;
    const t = window.setTimeout(() => setBad(null), 450);
    return () => clearTimeout(t);
  }, [bad]);

  const tap = (side: 'zh' | 'en', id: string) => {
    if (matched.includes(id) || finished.current) return;
    if (!sel || sel.side === side) { setSel({ side, id }); return; }
    const zh = side === 'zh' ? id : sel.id, en = side === 'en' ? id : sel.id;
    setSel(null);
    if (zh === en) { setMatched((m) => [...m, id]); onPair?.(); }
    else setBad((b) => ({ zh, en, n: (b?.n ?? 0) + 1 }));
  };
  const cell = (side: 'zh' | 'en', id: string) => {
    const p = byId.get(id)!;
    const isDone = matched.includes(id);
    const isSel = sel?.side === side && sel.id === id;
    const isBad = bad && (side === 'zh' ? bad.zh : bad.en) === id;
    const cls = ['ck-pr', 'press', side === 'zh' && 'zh', isDone && 'done', isSel && 'sel', isBad && 'bad'].filter(Boolean).join(' ');
    return (
      <button key={`${side}:${id}`} type="button" className={cls} disabled={isDone} aria-pressed={isSel}
        onClick={() => tap(side, id)}>{side === 'zh' ? p.hanzi : p.meaning}</button>
    );
  };
  const mm = Math.floor(left_s / 60), ss = String(left_s % 60).padStart(2, '0');

  return (
    <div className="card ck ck-match">
      <div className="session-bar ck-bar">
        <span className="ck-bonus">Bonus round</span>
        <span className="ck-timer num" role="timer" aria-label={`${left_s} seconds left`}>{mm}:{ss}</span>
      </div>
      <div className="stage ck-stage">
        <div className="ck-col ck-top">
          <div className="ck-sub center">Match the pairs</div>
          <div className="ck-pairs">
            {left.map((id, i) => [cell('zh', id), cell('en', right[i])])}
          </div>
          {matched.length === round.pairs.length && <div className="ck-allmatched" role="status">All matched! 太棒了</div>}
        </div>
      </div>
      <div className="dock ck-dock">
        <button type="button" className="link-btn" onClick={() => end(matched.length)}>Skip bonus</button>
      </div>
    </div>
  );
}
