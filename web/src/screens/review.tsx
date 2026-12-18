// 02a Review front (hanzi only) → 02b back (reading, meaning, example, grades). Space reveals, 1–4 grade.
import { useEffect, useRef, useState } from 'react';
import type { Grade } from '../engine/types';
import { Button, GradeButtons } from '../ui/components';
import { useEngine, useSettings } from '../ui/engine-context';
import { Icon } from '../ui/icons';
import { navigate } from '../ui/router';
import { Reading, SentenceRuby } from '../ui/ruby';
import { useKeys } from '../ui/session-store';
import { play } from '../ui/voice';
import type { CardProps } from './session';

export function ReviewCard({ card, answer, next }: CardProps<'flip'>) {
  const engine = useEngine();
  const { audioRate } = useSettings();
  const [revealed, setRevealed] = useState(false);
  const [busy, setBusy] = useState(false);
  const shownAt = useRef(performance.now());
  const { word, sentence } = card;

  useEffect(() => { shownAt.current = performance.now(); }, [card.cardId]);

  const grade = async (g: Grade) => {
    if (busy || !revealed) return;
    setBusy(true);
    await answer({ kind: 'flip', grade: g, ms: Math.round(performance.now() - shownAt.current) });
    next();
  };
  const say = () => void play(engine.audioUrl(word), { rate: audioRate, fallbackText: word.hanzi });

  useKeys({
    ' ': () => (revealed ? undefined : setRevealed(true)),
    Enter: () => (revealed ? void grade(3) : setRevealed(true)),
    '1': () => void grade(1), '2': () => void grade(2), '3': () => void grade(3), '4': () => void grade(4),
    p: say,
  });

  return (
    <div className="card">
      <div className="stage" key={revealed ? 'back' : 'front'}>
        <div className="fade-in">
          <div className="headword">
            {revealed
              ? <button type="button" className="h press" onClick={() => navigate(`#/word/${word.id}`)} aria-label={`${word.hanzi}, open word`}>{word.hanzi}</button>
              : <div className="h" lang="zh-Hant-TW">{word.hanzi}</div>}
            {revealed && (
              <>
                <div className="py"><Reading word={word} /></div>
                <div className="mean">{word.meanings.join('; ') || '—'}</div>
                <button type="button" className="round-btn press" aria-label="Play the word (P)" onClick={say}><Icon name="sound" size={20} /></button>
              </>
            )}
          </div>
          {revealed && sentence && (
            <div className="example">
              <div className="s"><SentenceRuby sentence={sentence} highlight={word.id} /></div>
              <div className="tr">{sentence.en}</div>
            </div>
          )}
        </div>
      </div>
      <div className="dock">
        {revealed
          ? <GradeButtons intervals={card.intervals} onGrade={(g) => void grade(g)} disabled={busy} />
          : <Button tall onClick={() => setRevealed(true)}>Show answer</Button>}
        <div className="keys">{revealed ? '1–4 grades · P plays · ⌘K searches' : 'Space flips · 1–4 grades · ⌘K searches'}</div>
      </div>
    </div>
  );
}
