// ⑫ Read it (CONTRACTS §10): read a sentence made of words you already know, tap to check, then Got it / Didn't get
// it. The ① swipe card with sentence faces. Front: the sentence with the normal fading ruby (pinyin only on words you
// don't know well), the target word marked. Back: every reading, the translation and the target word. The answer
// grades the target word's recog card like ①; an extra-reading card (`practice`) changes no schedule.
import { useCallback, type MouseEvent } from 'react';
import type { Grade } from '../engine/types';
import { KeyHints, type KeyHint } from '../ui/components';
import { useEngine, useSettings } from '../ui/engine-context';
import type { Swipe } from '../ui/fun';
import { Icon } from '../ui/icons';
import { MAC, useMedia } from '../ui/media';
import { BubbleScope, HanziText, Reading, SentenceRuby } from '../ui/ruby';
import { play } from '../ui/voice';
import { SwipeCard } from './cards';
import type { CardProps } from './session';
import './read.css';

const STAMP: Record<Swipe, string> = { left: 'Didn’t get it', right: 'Got it', up: 'Too easy' };
const GRADE_OF: Record<Swipe, Grade> = { left: 1, right: 3, up: 4 };
const FRONT_KEYS: readonly KeyHint[] = [['Space', 'check'], ['←', 'didn’t get it'], ['→', 'got it']];
const BACK_KEYS: readonly KeyHint[] = [['1 ←', 'didn’t get it'], ['3 →', 'got it'], ['↑', 'too easy'], ['P', 'play']];

/** A tap on a faint word brightens its pinyin (help while reading) instead of turning the card. */
function keepFaintTaps(e: MouseEvent) {
  if ((e.target as Element).closest?.('.w.s-faint')) e.stopPropagation();
}

export function ReadCard({ card, answer, next }: CardProps<'read'>) {
  const engine = useEngine();
  const { audioRate } = useSettings();
  const mac = useMedia(MAC);
  const { word, sentence, intervals, practice } = card;
  const say = useCallback(
    () => void play(engine.audioUrl(sentence), { rate: audioRate, fallbackText: sentence.hanzi }).catch(() => undefined),
    [engine, sentence, audioRate],
  );
  const onSwipe = useCallback((s: Swipe, ms: number) => answer({ kind: 'flip', grade: GRADE_OF[s], ms }), [answer]);
  const ivl = (g: Grade) => (!practice && intervals[g] ? <small className="ck-ivl">{intervals[g]}</small> : null);
  const tags = (
    <div className="in-tags">
      <span className="rd-tag">Read it</span>
      {practice && <span className="rd-extra">Extra reading</span>}
    </div>
  );

  return (
    <SwipeCard className="rd-card" testId="read-card"
      label={(flipped) => (flipped
        ? `${sentence.hanzi}: ${sentence.en}. Swipe right if you got it, left if you didn’t`
        : `Read it: ${sentence.hanzi}. Tap to check`)}
      stamps={STAMP} onSwipe={onSwipe} next={next}
      keys={({ flipped, commit, flip }) => ({
        ' ': flip, Enter: () => (flipped ? void commit('right') : flip()), p: say,
        ArrowLeft: () => void commit('left'), ArrowRight: () => void commit('right'), ArrowUp: () => void commit('up'),
        '1': () => void commit('left'), '3': () => void commit('right'), '4': () => void commit('up'),
      })}
      front={<>
        {tags}
        <BubbleScope off>
          <div className="rd-sent front" onClick={keepFaintTaps}><SentenceRuby sentence={sentence} emphasis={word.id} /></div>
        </BubbleScope>
        <div className="ck-hint">Read it, then {mac ? 'click' : 'tap'} to check</div>
      </>}
      back={(flipped) => (
        <BubbleScope hideMarks={word.id}>
          {tags}
          <div className="rd-sent back"><SentenceRuby sentence={sentence} emphasis={word.id} forceMode="pinyin" /></div>
          <div className="rd-en-row">
            <span className="rd-en">{sentence.en}</span>
            <button type="button" className="ck-audio press" aria-label="Play the sentence (P)" tabIndex={flipped ? 0 : -1}
              onClick={(e) => { e.stopPropagation(); say(); }}>
              <Icon name="sound" size={16} />
            </button>
          </div>
          <div className="rd-word">
            <span className="hz zh"><HanziText text={word.hanzi} word={word} /></span>
            <span className="py"><Reading word={word} /></span>
            <span className="mn">{word.meanings.slice(0, 2).join('; ') || '—'}</span>
          </div>
          {practice && <div className="rd-note">Extra reading: your reviews stay as they are</div>}
        </BubbleScope>
      )}
      dock={({ flipped, gone, commit, flip }) => <>
        {flipped ? (
          <div className="ck-btns" role="group" aria-label="Did you understand the sentence?">
            <button type="button" className="btn ck-bad press" disabled={!!gone} onClick={() => void commit('left')}>
              <Icon name="close" size={18} stroke={2.6} />Didn’t get it{ivl(1)}
            </button>
            <button type="button" className="btn ck-good press" disabled={!!gone} onClick={() => void commit('right')}
              title={`Swipe up or ↑: too easy${!practice && intervals[4] ? ` (${intervals[4]})` : ''}`}>
              <Icon name="check" size={18} stroke={2.6} />Got it{ivl(3)}
            </button>
          </div>
        ) : (
          <>
            <button type="button" className="ck-swipe-hint" onClick={flip}>← swipe: didn’t get it · swipe: got it →</button>
            <button type="button" className="btn line ck-show press" onClick={flip} tabIndex={-1}>Check</button>
          </>
        )}
        <KeyHints hints={flipped ? BACK_KEYS : FRONT_KEYS} />
      </>}
    />
  );
}
