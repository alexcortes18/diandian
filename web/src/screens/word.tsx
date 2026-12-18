// 11 Word: new-word intro inside the New words step ("I know it" / "Rusty" / "Learn it"), and word detail
// (from peeks, search, Progress) at #/word/<id>.
import { useMemo, useState } from 'react';
import type { Word, WordState } from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { Button, ModeToggle, TopBar } from '../ui/components';
import { useEngine, useEngineVersion, useSettings } from '../ui/engine-context';
import { Icon } from '../ui/icons';
import { navigate } from '../ui/router';
import { BubbleScope, HanziText, Pinyin, Reading, SentenceRuby } from '../ui/ruby';
import { useKeys } from '../ui/session-store';
import { humanInterval, shortInterval } from '../ui/format';
import { play } from '../ui/voice';
import type { CardProps } from './session';
import { SpeakingCard } from './speaking';

function memoryLine(st: WordState | null, now = Date.now()): { text: string; isNew: boolean } {
  const recog = st?.cards.find((c) => c.type === 'recog');
  if (!st || !recog || recog.state === 'new') return { text: 'New word', isNew: true };
  const next = recog.due > now ? `next review in ${humanInterval(shortInterval(recog.due - now))}` : 'due now';
  if (recog.state === 'learning' || recog.state === 'relearning') return { text: `Learning · ${next}`, isNew: false };
  if (st.support === 'none') return { text: `Known · pinyin faded · ${next}`, isNew: false };
  if (st.support === 'faint') return { text: `Familiar · ${next}`, isNew: false };
  return { text: `Getting there · ${next}`, isNew: false };
}

function WordBody({ word, state }: { word: Word; state: WordState | null }) {
  const engine = useEngine();
  const { audioRate } = useSettings();
  const mem = memoryLine(state);
  const examples = word.sentences.map((id) => engine.sentence(id)).filter((s) => !!s).slice(0, 2);
  const chars = useMemo(() => {
    const seen = new Set<string>();
    return [...word.hanzi].flatMap((c, i) => {
      if (seen.has(c) || !word.syl[i]) return [];
      seen.add(c);
      const shown = new Set([word.hanzi]);
      const others = engine.search(c).filter((w) => w.hanzi.includes(c) && !shown.has(w.hanzi) && !!shown.add(w.hanzi)).slice(0, 3);
      return [{ c, syl: word.syl[i], tone: word.tones[i], others, meanings: engine.char(c)?.meanings ?? [] }];
    });
  }, [engine, word]);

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

/** New words step: meet the word, then "Learn it" (learning steps), "Rusty" (I know it but need to review it:
 *  short steps, then a short interval) or "I know it" (Easy). */
export function WordIntroCard({ card, answer, next }: CardProps<'intro'>) {
  const [busy, setBusy] = useState<null | 'know' | 'rusty' | 'learn'>(null);
  const go = async (choice: 'know' | 'rusty' | 'learn') => {
    if (busy) return;
    setBusy(choice);
    await answer(choice === 'learn' ? { kind: 'intro', known: false } : choice === 'rusty' ? { kind: 'intro', known: true, rusty: true } : { kind: 'intro', known: true });
    next();
  };
  useKeys({
    Enter: () => void go('learn'), ' ': () => void go('learn'), k: () => void go('know'), r: () => void go('rusty'),
    '1': () => void go('know'), '2': () => void go('rusty'), '3': () => void go('learn'),
  });
  return (
    <div className="card">
      <div className="stage fade-in"><BubbleScope hideMarks={card.word.id}><WordBody word={card.word} state={null} /></BubbleScope></div>
      <div className="dock">
        <div className="intro-btns" role="group" aria-label="Do you know this word?">
          <Button variant="soft" busy={busy === 'know'} disabled={!!busy} onClick={() => void go('know')}>I know it</Button>
          <Button variant="soft" busy={busy === 'rusty'} disabled={!!busy} onClick={() => void go('rusty')}
            title="I know it, but I haven't used it in a while: review it soon">Rusty</Button>
          <Button busy={busy === 'learn'} disabled={!!busy} onClick={() => void go('learn')}>Learn it</Button>
        </div>
        <div className="keys">K I know it · R Rusty, review it soon · Space learns it</div>
      </div>
    </div>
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
