// 11 Word: new-word intro inside the New words step ("I know it" / "Rusty" / "Learn it"), and word detail
// (from peeks, search, Progress) at #/word/<id>.
import { useCallback, useMemo } from 'react';
import type { Outcome, Sentence, Word, WordState } from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { Button, KeyHints, ModeToggle, TopBar, type KeyHint } from '../ui/components';
import { useEngine, useEngineVersion, useSettings } from '../ui/engine-context';
import { Icon } from '../ui/icons';
import { navigate } from '../ui/router';
import { BubbleScope, HanziText, Pinyin, Reading, SentenceRuby } from '../ui/ruby';
import type { Swipe } from '../ui/fun';
import { MAC, useMedia } from '../ui/media';
import { humanInterval, shortInterval } from '../ui/format';
import { play } from '../ui/voice';
import type { CardProps } from './session';
import { SpeakingCard } from './speaking';
import { hzLen, SwipeCard } from './cards';

function memoryLine(st: WordState | null, now = Date.now()): { text: string; isNew: boolean } {
  const recog = st?.cards.find((c) => c.type === 'recog');
  if (!st || !recog || recog.state === 'new') return { text: 'New word', isNew: true };
  const next = recog.due > now ? `next review in ${humanInterval(shortInterval(recog.due - now))}` : 'due now';
  if (recog.state === 'learning' || recog.state === 'relearning') return { text: `Learning · ${next}`, isNew: false };
  if (st.support === 'none') return { text: `Known · pinyin faded · ${next}`, isNew: false };
  if (st.support === 'faint') return { text: `Familiar · ${next}`, isNew: false };
  return { text: `Getting there · ${next}`, isNew: false };
}

/** Each character of the word with its reading, meanings and up to 3 other words that use it. */
function useWordChars(word: Word) {
  const engine = useEngine();
  return useMemo(() => {
    const seen = new Set<string>();
    return [...word.hanzi].flatMap((c, i) => {
      if (seen.has(c) || !word.syl[i]) return [];
      seen.add(c);
      const shown = new Set([word.hanzi]);
      const others = engine.search(c).filter((w) => w.hanzi.includes(c) && !shown.has(w.hanzi) && !!shown.add(w.hanzi)).slice(0, 3);
      return [{ c, syl: word.syl[i], tone: word.tones[i], others, meanings: engine.char(c)?.meanings ?? [] }];
    });
  }, [engine, word]);
}

function WordBody({ word, state }: { word: Word; state: WordState | null }) {
  const engine = useEngine();
  const { audioRate } = useSettings();
  const mem = memoryLine(state);
  const examples = word.sentences.map((id) => engine.sentence(id)).filter((s) => !!s).slice(0, 2);
  const chars = useWordChars(word);

  return (
    <>
      <div className="hw">
        <div>
          <div className="h"><HanziText text={word.hanzi} word={word} /></div>
          <div className="py"><Reading word={word} /></div>
        </div>
        <button type="button" className="round-btn press" aria-label="Play the word"
          onClick={() => void play(engine.audioUrl(word), { rate: audioRate, fallbackText: word.hanzi })}>
          <Icon name="sound" size={20} />
        </button>
      </div>
      <div className="word-mean">{word.meanings.join('; ') || 'No meaning yet'}{word.senseNote ? ` · ${word.senseNote}` : ''}</div>
      <div className="word-meta">
        <i className={mem.isNew ? 'new' : ''} />{mem.text}
        <span className="faint">· {LEVEL_NAMES[word.level]}{word.pos ? ` · ${word.pos}` : ''}</span>
      </div>
      {word.mainland && <div className="word-meta faint">Mainland: <span className="zh">{word.mainland}</span></div>}
      {examples.length > 0 && (
        <div className="sec">
          {examples.map((s) => (
            <div className="ex" key={s.id}>
              <div className="s"><SentenceRuby sentence={s} highlight={word.id} /></div>
              <div className="tr">{s.en}</div>
            </div>
          ))}
        </div>
      )}
      {chars.length > 1 || (chars.length === 1 && chars[0].others.length) ? (
        <div className="sec" style={{ paddingTop: 8 }}>
          {chars.length > 0 && <div className="label" style={{ marginTop: 10 }}>Characters · other words</div>}
          {chars.map((ch, i) => ch.syl ? (
            <div className="ch" key={i}>
              <div className="c">{ch.c}</div>
              <div className="t">
                <Pinyin syl={[ch.syl]} tones={[ch.tone]} />
                {ch.meanings.length > 0 && <span className="cmean"> · {ch.meanings.join('; ')}</span>}
                {' '}
                <small>
                  {ch.others.length ? ch.others.map((o, j) => (
                    <span key={o.id}>{j > 0 && ' · '}<a href={`#/word/${o.id}`} className="zh" onClick={(e) => { e.preventDefault(); navigate(`#/word/${o.id}`); }}>{o.hanzi}</a></span>
                  )) : null}
                </small>
              </div>
            </div>
          ) : null)}
        </div>
      ) : null}
    </>
  );
}

/** New words, Anki style: the word alone first (do you know it?), tap to check, then answer. Swipe left or
 *  "Didn't know" = learn it (learning steps) · up or "Shaky" = I know it but need to review it (short steps) ·
 *  right or "Knew it" = known (Easy: back for a real test in about a week). */
const INTRO_OF: Record<Swipe, Extract<Outcome, { kind: 'intro' }>> = {
  left: { kind: 'intro', known: false },
  up: { kind: 'intro', known: true, rusty: true },
  right: { kind: 'intro', known: true },
};
const INTRO_STAMP: Record<Swipe, string> = { left: 'New to me', up: 'Shaky', right: 'Knew it' };
const INTRO_FRONT_KEYS: readonly KeyHint[] = [['Space', 'check'], ['←', 'didn’t know'], ['→', 'knew it']];
const INTRO_BACK_KEYS: readonly KeyHint[] = [['1 ←', 'didn’t know'], ['2 ↑', 'shaky'], ['3 →', 'knew it'], ['P', 'play']];

/** The two faces shared by new words and checks: the word alone; then reading, meaning, example and characters. */
function useWordFaces(word: Word, given: Sentence | undefined, tag: string, hint: string) {
  const engine = useEngine();
  const { audioRate } = useSettings();
  const mac = useMedia(MAC);
  const sentence = given ?? word.sentences.map((id) => engine.sentence(id)).find((s) => !!s);
  const chars = useWordChars(word);
  const say = () => void play(engine.audioUrl(word), { rate: audioRate, fallbackText: word.hanzi }).catch(() => undefined);
  const tags = (
    <div className="in-tags">
      <span className="in-new">{tag}</span>
      <span>{LEVEL_NAMES[word.level]}{word.pos ? ` · ${word.pos}` : ''}</span>
    </div>
  );
  const front = <>
    {tags}
    <BubbleScope disable={word.id}><div className="ck-hz big" style={hzLen(word.hanzi)}><HanziText text={word.hanzi} word={word} /></div></BubbleScope>
    <div className="ck-hint">{hint} {mac ? 'Click' : 'Tap'} to check</div>
  </>;
  const back = (flipped: boolean) => (
    <BubbleScope hideMarks={word.id}>
      {tags}
      <div className="ck-hz med" style={hzLen(word.hanzi)}><HanziText text={word.hanzi} word={word} /></div>
      <div className="ck-py-row">
        <span className="ck-py"><Reading word={word} /></span>
        <button type="button" className="ck-audio press" aria-label="Play the word (P)" onClick={(e) => { e.stopPropagation(); say(); }} tabIndex={flipped ? 0 : -1}>
          <Icon name="sound" size={16} />
        </button>
      </div>
      <div className="ck-mean">{word.meanings.slice(0, 3).join('; ') || 'No meaning yet'}</div>
      {(word.senseNote || word.mainland) && (
        <div className="in-note">
          {word.senseNote}{word.senseNote && word.mainland ? ' · ' : ''}
          {word.mainland && <>Mainland: <span className="zh">{word.mainland}</span></>}
        </div>
      )}
      {sentence && (
        <div className="ck-ex">
          <div className="s"><SentenceRuby sentence={sentence} highlight={word.id} /></div>
          <div className="tr">{sentence.en}</div>
        </div>
      )}
      {chars.length > 1 && (
        <div className="in-chars">
          {chars.slice(0, 4).map((ch) => (
            <span className="in-ch" key={ch.c}>
              <span className="zh">{ch.c}</span> <Pinyin syl={[ch.syl]} tones={[ch.tone]} />
              {ch.meanings[0] && <small> {ch.meanings[0]}</small>}
            </span>
          ))}
        </div>
      )}
    </BubbleScope>
  );
  return { front, back, say };
}

export function WordIntroCard({ card, answer, next }: CardProps<'intro'>) {
  const { word } = card;
  const { front, back, say } = useWordFaces(word, card.sentence, 'New word', 'Know it?');
  const onSwipe = useCallback((s: Swipe) => answer(INTRO_OF[s]), [answer]);

  return (
    <SwipeCard className="ck-intro" testId="intro-card"
      label={(flipped) => (flipped ? `${word.hanzi}: ${word.meanings[0] ?? ''}. Did you know it?` : `New word: ${word.hanzi}. Do you know it? Tap to check`)}
      stamps={INTRO_STAMP} onSwipe={onSwipe} next={next}
      keys={({ flipped, commit, flip }) => ({
        ' ': flip, Enter: () => (flipped ? void commit('left') : flip()), p: say,
        ArrowLeft: () => void commit('left'), ArrowUp: () => void commit('up'), ArrowRight: () => void commit('right'),
        '1': () => void commit('left'), '2': () => void commit('up'), '3': () => void commit('right'),
        k: () => void commit('right'), r: () => void commit('up'),
      })}
      front={front} back={back}
      dock={({ flipped, gone, commit, flip }) => <>
        {flipped ? (
          <div className="intro-btns" role="group" aria-label="Did you know this word?">
            <button type="button" className="btn ck-bad press" disabled={!!gone} onClick={() => void commit('left')}>Didn’t know</button>
            <button type="button" className="btn soft press" disabled={!!gone} onClick={() => void commit('up')}
              title="I know it, but not well: review it soon">Shaky</button>
            <button type="button" className="btn ck-good press" disabled={!!gone} onClick={() => void commit('right')}>Knew it</button>
          </div>
        ) : (
          <button type="button" className="ck-swipe-hint" onClick={flip}>← swipe: didn’t know · swipe: knew it →</button>
        )}
        <KeyHints hints={flipped ? INTRO_BACK_KEYS : INTRO_FRONT_KEYS} />
      </>}
    />
  );
}

/** Level-test checks (§7 seeds), Anki style like new words: the word alone, tap to check, then Didn't know (back to
 *  learning) or Knew it (verified). Swipe ← / →, keys 1 / 3. */
const CHECK_OF: Record<Swipe, Extract<Outcome, { kind: 'verify' }>> = {
  left: { kind: 'verify', known: false },
  up: { kind: 'verify', known: true },
  right: { kind: 'verify', known: true },
};
const CHECK_STAMP: Record<Swipe, string> = { left: 'Didn’t know', up: 'Knew it', right: 'Knew it' };
const CHECK_FRONT_KEYS: readonly KeyHint[] = [['Space', 'check'], ['←', 'didn’t know'], ['→', 'knew it']];
const CHECK_BACK_KEYS: readonly KeyHint[] = [['1 ←', 'didn’t know'], ['3 →', 'knew it'], ['P', 'play']];

export function WordCheckCard({ card, answer, next }: CardProps<'verify'>) {
  const { word } = card;
  const { front, back, say } = useWordFaces(word, undefined, 'Check', 'Your level test says you know this.');
  const onSwipe = useCallback((s: Swipe) => answer(CHECK_OF[s]), [answer]);
  return (
    <SwipeCard className="ck-intro" testId="check-card"
      label={(flipped) => (flipped ? `${word.hanzi}: ${word.meanings[0] ?? ''}. Did you know it?` : `Check: ${word.hanzi}. Do you know it? Tap to check`)}
      stamps={CHECK_STAMP} onSwipe={onSwipe} next={next}
      keys={({ commit, flip }) => ({
        ' ': flip, p: say,
        ArrowLeft: () => void commit('left'), ArrowRight: () => void commit('right'), ArrowUp: () => void commit('up'),
        '1': () => void commit('left'), '3': () => void commit('right'),
      })}
      front={front} back={back}
      dock={({ flipped, gone, commit, flip }) => <>
        {flipped ? (
          <div className="ck-btns" role="group" aria-label="Did you know this word?">
            <button type="button" className="btn ck-bad press" disabled={!!gone} onClick={() => void commit('left')}>
              <Icon name="close" size={18} stroke={2.6} />Didn’t know
            </button>
            <button type="button" className="btn ck-good press" disabled={!!gone} onClick={() => void commit('right')}>
              <Icon name="check" size={18} stroke={2.6} />Knew it
            </button>
          </div>
        ) : (
          <button type="button" className="ck-swipe-hint" onClick={flip}>← swipe: didn’t know · swipe: knew it →</button>
        )}
        <KeyHints hints={flipped ? CHECK_BACK_KEYS : CHECK_FRONT_KEYS} />
      </>}
    />
  );
}

/** #/word/<id> (and #/word/<id>/say for a free speaking try). */
export function WordScreen({ id, say }: { id: string; say?: boolean }) {
  const engine = useEngine();
  useEngineVersion();
  const word = engine.word(id);
  if (!word) {
    return (
      <section className="sub">
        <TopBar title="Word" right={<span className="spacer" />} />
        <div className="center-msg" style={{ minHeight: '60dvh' }}><b>Word not found</b><span>It may have left the pack.</span></div>
      </section>
    );
  }
  if (say) {
    const sentence = word.sentences.map((s) => engine.sentence(s)).find(Boolean);
    return (
      <section className="session" data-peek-context="word">
        <div className="session-bar">
          <button type="button" className="icon-btn press" aria-label="Back" onClick={() => navigate(`#/word/${id}`, { replace: true })}><Icon name="back" size={22} stroke={2} /></button>
          <span className="title">Say it</span>
          <ModeToggle />
        </div>
        <SpeakingCard card={{ kind: 'speak', cardId: `${word.id}:speak`, word, sentence: undefined, target: word.hanzi }} sentenceHint={sentence} />
      </section>
    );
  }
  const state = engine.wordState(id);
  return (
    <section className="session" data-peek-context="word" aria-label={`Word ${word.hanzi}`}>
      <div className="session-bar" style={{ justifyContent: 'space-between' }}>
        <button type="button" className="icon-btn press" aria-label="Back" onClick={() => history.state?.inApp ? history.back() : navigate('#/today', { replace: true })}><Icon name="back" size={22} stroke={2} /></button>
        <span className="title">Word</span>
        <ModeToggle />
      </div>
      <div className="card">
        <div className="stage fade-in"><WordBody word={word} state={state} /></div>
        <div className="dock"><Button onClick={() => navigate(`#/word/${id}/say`)}><Icon name="mic" size={20} />Say it</Button></div>
      </div>
    </section>
  );
}
