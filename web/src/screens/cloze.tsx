// 04 Fill blank: sentence with Fading Ruby and a blank, 4 word options, feedback sheet.
import { useRef, useState } from 'react';
import { Button, Option, type OptionState } from '../ui/components';
import { useEngine, useSettings } from '../ui/engine-context';
import { Icon } from '../ui/icons';
import { navigate } from '../ui/router';
import { HanziText, SentenceRuby } from '../ui/ruby';
import { useKeys } from '../ui/session-store';
import type { CardProps } from './session';

export function ClozeCard({ card, answer, next }: CardProps<'cloze'>) {
  const engine = useEngine();
  const { readingMode } = useSettings();
  const [picked, setPicked] = useState<number | null>(null);
  const [hint, setHint] = useState(false);
  const [idk, setIdk] = useState(false);
  const [busy, setBusy] = useState(false);
  const t0 = useRef(performance.now());
  const { sentence, options, word } = card;
  const right = options.findIndex((o) => o.id === word.id);
  const answered = picked !== null;
  const correct = picked === right;

  const choose = async (i: number) => {
    if (answered || busy || i >= options.length) return;
    setPicked(i);
    setBusy(true);
    const ms = Math.round(performance.now() - t0.current);
    await answer({ kind: 'choice', correct: i === right, ms, hint, slow: ms > 15000 });
    setBusy(false);
  };
  /** "I don't know": see the answer instead of guessing (graded Again). */
  const dontKnow = async () => {
    if (answered || busy) return;
    setPicked(-1);
    setIdk(true);
    setBusy(true);
    const ms = Math.round(performance.now() - t0.current);
    await answer({ kind: 'choice', correct: false, ms, hint, slow: ms > 15000, dontKnow: true });
    setBusy(false);
  };
  useKeys({
    '1': () => void choose(0), '2': () => void choose(1), '3': () => void choose(2), '4': () => void choose(3),
    '0': () => void dontKnow(), '?': () => void dontKnow(),
    Enter: () => answered && !busy && next(), ' ': () => answered && !busy && next(),
  });

  const stateOf = (i: number): OptionState => {
    if (!answered) return 'idle';
    if (i === right) return 'ok';
    if (i === picked) return 'bad';
    return 'dim';
  };
  const showPinyin = (id: string) => readingMode === 'pinyin' || (readingMode === 'auto' && engine.supportFor(id) !== 'none');

  return (
    <div className="card">
      <div className="stage fade-in">
        <div className="q">
          <div className="lbl">
            <span>Fill in the blank</span>
            {!answered && !hint && <button type="button" className="text-btn" onClick={() => setHint(true)}>Hint</button>}
          </div>
          <div className="cloze-sent">
            <SentenceRuby sentence={sentence} blank={card.blank} renderBlank={() => (
              <span className={`blank${answered ? ' ok' : ''}`} aria-label={answered ? word.hanzi : 'blank'}>
                {answered ? <HanziText text={word.hanzi} word={word} /> : '　'}
              </span>
            )} />
          </div>
          {hint && !answered && <div className="cloze-hint fade-in">{sentence.en}</div>}
        </div>
        <div className="opts-grid" role="group" aria-label="Options">
          {options.map((o, i) => (
            <Option key={o.id} state={stateOf(i)} disabled={answered} onClick={() => void choose(i)}
              sub={showPinyin(o.id) ? o.pinyin : undefined} aria-label={`${i + 1}: ${o.hanzi}`}>
              {o.hanzi}
            </Option>
          ))}
        </div>
      </div>
      {answered ? (
        <div className="sheet" role="status">
          <div className="h">
            <b className={correct ? 'ok' : idk ? 'idk' : 'bad'}>
              <Icon name={correct ? 'check' : idk ? 'eye' : 'close'} size={20} stroke={correct || !idk ? 2.6 : 2.2} />{correct ? 'Correct' : `It's ${word.hanzi}`}
            </b>
            <button type="button" className="text-btn" onClick={() => navigate(`#/word/${word.id}`)}>Why?</button>
          </div>
          <div className="tr">{sentence.en}</div>
          <Button busy={busy} onClick={next} autoFocus>Continue</Button>
        </div>
      ) : (
        <div className="dock">
          <button type="button" className="btn line ck-idk press" disabled={busy} onClick={() => void dontKnow()}>I don’t know</button>
          <div className="keys">1–4 picks · 0 I don’t know · Enter continues</div>
        </div>
      )}
    </div>
  );
}
