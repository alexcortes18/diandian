// 05 Listening: play / replay / 0.8×, four English options, transcript after answering.
import { useEffect, useRef, useState } from 'react';
import { Button, Option, type OptionState } from '../ui/components';
import { useSettings } from '../ui/engine-context';
import { Icon, PlayGlyph } from '../ui/icons';
import { SentenceRuby, WordRuby } from '../ui/ruby';
import { useKeys } from '../ui/session-store';
import { play, stopAudio } from '../ui/voice';
import type { CardProps } from './session';

export function ListeningCard({ card, answer, next }: CardProps<'listen'>) {
  const settings = useSettings();
  const [rate, setRate] = useState<1 | 0.8>(settings.audioRate);
  const [playing, setPlaying] = useState(false);
  const [sel, setSel] = useState<number | null>(null);
  const [checked, setChecked] = useState(false);
  const [idk, setIdk] = useState(false);
  const [busy, setBusy] = useState(false);
  const plays = useRef(0);
  const usedSlow = useRef(settings.audioRate === 0.8);
  const t0 = useRef<number | null>(null);
  const text = card.sentence?.hanzi ?? card.word.hanzi;

  const listen = async (r: 1 | 0.8 = rate) => {
    plays.current += 1;
    if (r === 0.8) usedSlow.current = true;
    if (t0.current === null) t0.current = performance.now();
    setPlaying(true);
    try { await play(card.audioUrl, { rate: r, fallbackText: text }); } finally { setPlaying(false); }
  };
  // Play once when the card appears (allowed after the tap that opened the session).
  useEffect(() => { void listen(); return () => stopAudio(); }, [card.cardId]); // eslint-disable-line react-hooks/exhaustive-deps

  const check = async () => {
    if (sel === null || checked || busy) return;
    setBusy(true);
    setChecked(true);
    const ms = Math.round(performance.now() - (t0.current ?? performance.now()));
    await answer({ kind: 'choice', correct: sel === card.answer, ms, replays: Math.max(0, plays.current - 1), slow: usedSlow.current });
    setBusy(false);
  };
  /** "I don't know": see the answer instead of guessing (graded Again). */
  const dontKnow = async () => {
    if (checked || busy) return;
    setSel(null);
    setIdk(true);
    setBusy(true);
    setChecked(true);
    const ms = Math.round(performance.now() - (t0.current ?? performance.now()));
    await answer({ kind: 'choice', correct: false, ms, replays: Math.max(0, plays.current - 1), slow: usedSlow.current, dontKnow: true });
    setBusy(false);
  };
  const pick = (i: number) => { if (!checked && i < card.options.length) setSel(i); };
  useKeys({
    '1': () => pick(0), '2': () => pick(1), '3': () => pick(2), '4': () => pick(3), '0': () => void dontKnow(), '?': () => void dontKnow(),
    Enter: () => (checked ? !busy && next() : void check()),
    r: () => void listen(), s: () => setRate((r) => (r === 1 ? 0.8 : 1)),
  });

  const stateOf = (i: number): OptionState => {
    if (!checked) return i === sel ? 'sel' : 'idle';
    if (i === card.answer) return 'ok';
    if (i === sel) return 'bad';
    return 'dim';
  };
  const correct = checked && sel === card.answer;

  return (
    <div className="card">
      <div className="stage fade-in">
        <div className="player">
          <button type="button" className={`play-big press${playing ? ' playing' : ''}`} aria-label={plays.current ? 'Play again (R)' : 'Play (R)'} onClick={() => void listen()}>
            {playing ? <Icon name="sound" size={34} stroke={2} /> : <PlayGlyph />}
          </button>
          <div className="speed" role="group" aria-label="Speed">
            {([0.8, 1] as const).map((r) => (
              <button key={r} type="button" className="press" aria-pressed={rate === r} onClick={() => { setRate(r); void listen(r); }}>{r}×</button>
            ))}
          </div>
        </div>
        <div className="listen-q"><small>{card.sentence ? 'Sentence' : 'Word'}</small>What did you hear?</div>
        <div className="opts-col" role="group" aria-label="Options">
          {card.options.map((o, i) => (
            <Option key={i} latin state={stateOf(i)} disabled={checked} onClick={() => pick(i)}>{o}</Option>
          ))}
        </div>
        {!checked && <div className="tx-note"><Icon name="lock" size={16} />Transcript after you answer</div>}
      </div>
      {checked ? (
        <div className="sheet" role="status">
          <div className="h">
            <b className={correct ? 'ok' : idk ? 'idk' : 'bad'}><Icon name={correct ? 'check' : idk ? 'eye' : 'close'} size={20} stroke={correct || !idk ? 2.6 : 2.2} />{correct ? 'Correct' : idk ? 'Here’s the answer' : 'Not quite'}</b>
            <button type="button" className="text-btn" onClick={() => void listen()}>Play again</button>
          </div>
          <div className="tx">{card.sentence ? <SentenceRuby sentence={card.sentence} highlight={card.word.id} /> : <WordRuby word={card.word} support="full" />}</div>
          <div className="tr">{card.sentence?.en ?? card.word.meanings.join('; ')}</div>
          <Button busy={busy} onClick={next} autoFocus>Continue</Button>
        </div>
      ) : (
        <div className="dock">
          <div className="ck-idk-row">
            <button type="button" className="btn line ck-idk press" disabled={busy} onClick={() => void dontKnow()}>I don’t know</button>
            <Button disabled={sel === null} onClick={() => void check()}>Check</Button>
          </div>
          <div className="keys">R replays · S slows down · 1–4 picks · 0 I don’t know · Enter checks</div>
        </div>
      )}
    </div>
  );
}
