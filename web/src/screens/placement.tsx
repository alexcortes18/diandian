// 07 Level test → 08 Results, at #/placement. About 15 minutes, pausable (close = pause), can be retaken.
// A short intro before each section; items are hanzi only (no pinyin, no peeking); "Not sure, skip" everywhere.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Placement, PlacementAnswer, PlacementItem, PlacementResult, PlacementSection, Recording } from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { Button, Confirm, Option, ProgressBar, SkillBands } from '../ui/components';
import { useEngine, useSettings } from '../ui/engine-context';
import { Icon, PlayGlyph } from '../ui/icons';
import { navigate } from '../ui/router';
import { HanziText } from '../ui/ruby';
import { useKeys } from '../ui/session-store';
import { canRecord, play, scoreSpeech, startRecording, stopAudio } from '../ui/voice';

export const SECTION: Record<PlacementSection, { name: string; what: string; minutes: number }> = {
  vocab: { name: 'Vocabulary', what: 'Do you know these words? A few of them are made up, so say “I know it” only when you know what the word means.', minutes: 8 },
  reading: { name: 'Reading', what: 'Read a sentence and pick what it means.', minutes: 7 },
  listening: { name: 'Listening', what: 'Listen to a sentence and pick what it means. You can replay each one once.', minutes: 6 },
  speaking: { name: 'Speaking', what: 'Read a few sentences aloud. Each one is recorded and scored.', minutes: 4 },
};

type View =
  | { kind: 'loading' }
  | { kind: 'error'; msg: string }
  | { kind: 'intro'; section: PlacementSection; item: PlacementItem }
  | { kind: 'item'; item: PlacementItem }
  | { kind: 'results'; result: PlacementResult };

type Answer = (item: PlacementItem, a: PlacementAnswer) => void;

export function PlacementScreen() {
  const engine = useEngine();
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [pausing, setPausing] = useState(false);
  const pRef = useRef<Placement | null>(null);
  const seen = useRef(new Set<PlacementSection>());
  const finished = useRef(false);
  const busy = useRef(false);
  const [resumed] = useState(() => engine.placementInProgress());

  const fail = (e: unknown) => setView({ kind: 'error', msg: e instanceof Error ? e.message : String(e) });

  const advance = useCallback(async (pl: Placement) => {
    const item = await pl.next();
    if (!item) {
      const result = await pl.finish();
      finished.current = true;
      setView({ kind: 'results', result });
      return;
    }
    if (!seen.current.has(item.section)) {
      seen.current.add(item.section);
      setView({ kind: 'intro', section: item.section, item });
    } else setView({ kind: 'item', item });
  }, []);

  useEffect(() => {
    let alive = true;
    engine.placement().then((pl) => {
      if (!alive) return;
      pRef.current = pl;
      return advance(pl);
    }).catch((e) => { if (alive) fail(e); });
    return () => { alive = false; };
  }, [engine, advance]);

  // Leaving without finishing (back gesture, sidebar) pauses, so Today can offer "Resume".
  useEffect(() => () => {
    stopAudio();
    if (pRef.current && !finished.current) void pRef.current.pause().catch(() => undefined);
  }, []);

  const answer: Answer = useCallback((item, a) => {
    const pl = pRef.current;
    if (!pl || busy.current) return;
    busy.current = true;
    setView({ kind: 'loading' });
    pl.answer(item, a).then(() => advance(pl)).catch(fail).finally(() => { busy.current = false; });
  }, [advance]);

  const skipPart = () => {
    const pl = pRef.current;
    if (!pl || busy.current) return;
    busy.current = true;
    pl.skipSection();
    setView({ kind: 'loading' });
    advance(pl).catch(fail).finally(() => { busy.current = false; });
  };

  const pause = async () => {
    setPausing(false);
    stopAudio();
    const pl = pRef.current;
    pRef.current = null; // the unmount effect won't pause twice
    if (pl && !finished.current) await pl.pause().catch(() => undefined);
    navigate('#/today', { replace: true });
  };

  if (view.kind === 'results') return <Results result={view.result} />;

  const pl = pRef.current;
  const prog = pl && view.kind !== 'error' ? pl.progress() : null;
  return (
    <section className="session placement" aria-label="Level test" data-peek-context="placement">
      <div className="session-bar">
        <button type="button" className="icon-btn press" aria-label="Pause the test" onClick={() => (view.kind === 'error' ? navigate('#/today', { replace: true }) : setPausing(true))}>
          <Icon name="close" size={22} stroke={2} />
        </button>
        <ProgressBar value={prog?.fraction ?? 0} label="Level test progress" />
        {prog && <span className="n">{SECTION[prog.section].name} · {prog.sectionIndex} of {prog.sections}</span>}
      </div>
      {view.kind === 'loading' && <div className="card" aria-busy="true" />}
      {view.kind === 'error' && (
        <div className="card fade-in">
          <div className="center-msg"><b>The level test isn't ready yet</b><span>{view.msg}</span></div>
          <div className="dock"><Button onClick={() => navigate('#/today', { replace: true })}>Back to Today</Button></div>
        </div>
      )}
      {view.kind === 'intro' && prog && (
        <SectionIntro key={`intro-${view.section}`} section={view.section} index={prog.sectionIndex} of={prog.sections}
          first={prog.sectionIndex === 1 && !resumed} onStart={() => setView({ kind: 'item', item: view.item })} onSkip={skipPart} />
      )}
      {view.kind === 'item' && <ItemView key={view.item.id} item={view.item} onAnswer={answer} />}
      {pausing && (
        <Confirm title="Pause the test?" body="You can resume it from Today." confirm="Pause" cancel="Keep going"
          onConfirm={() => void pause()} onCancel={() => setPausing(false)} />
      )}
    </section>
  );
}

function SectionIntro({ section, index, of, first, onStart, onSkip }: {
  section: PlacementSection; index: number; of: number; first: boolean; onStart: () => void; onSkip: () => void;
}) {
  const s = SECTION[section];
  const noMic = section === 'speaking' && !canRecord();
  useKeys({ Enter: noMic ? onSkip : onStart });
  return (
    <div className="card fade-in">
      <div className="stage">
        <div className="pl-intro">
          <div className="label">Part {index} of {of} · about {s.minutes} min</div>
          <h1 className="h1">{s.name}</h1>
          <p className="what">{s.what}</p>
          {noMic
            ? <p className="note">This browser can't record, so this part is skipped.</p>
            : <p className="note">Not sure? Skip. Honest answers give the best level.</p>}
          {first && <p className="note">About 15 minutes in all. Close it any time to pause; it waits for you on Today.</p>}
        </div>
      </div>
      <div className="dock">
        {noMic ? <Button onClick={onSkip}>Continue</Button> : <Button onClick={onStart}>Start</Button>}
        {!noMic && <button type="button" className="link-btn press" onClick={onSkip}>Skip this part</button>}
        <div className="keys">Enter starts</div>
      </div>
    </div>
  );
}

function ItemView({ item, onAnswer }: { item: PlacementItem; onAnswer: Answer }) {
  switch (item.kind) {
    case 'yesno': return <YesNoItem item={item} onAnswer={onAnswer} />;
    case 'choice': return <ChoiceItem item={item} onAnswer={onAnswer} />;
    case 'listen': return <ListenItem item={item} onAnswer={onAnswer} />;
    case 'speak': return <SpeakItem item={item} onAnswer={onAnswer} />;
  }
}

type ItemProps<K extends PlacementItem['kind']> = { item: Extract<PlacementItem, { kind: K }>; onAnswer: Answer };

function SkipLink({ onSkip }: { onSkip: () => void }) {
  return <button type="button" className="link-btn pl-skip press" onClick={onSkip}>Not sure, skip</button>;
}

function YesNoItem({ item, onAnswer }: ItemProps<'yesno'>) {
  const t0 = useRef(performance.now());
  const go = (yes: boolean) => onAnswer(item, { kind: 'yesno', yes, ms: Math.round(performance.now() - t0.current) });
  const skip = () => onAnswer(item, { kind: 'skip' });
  useKeys({ y: () => go(true), n: () => go(false), s: skip });
  return (
    <div className="card fade-in">
      <div className="stage">
        <div className="pl-q center">Do you know this word?</div>
        <div className="pl-word" lang="zh-Hant-TW"><HanziText text={item.hanzi} /></div>
      </div>
      <div className="dock">
        <SkipLink onSkip={skip} />
        <div className="btn-row">
          <Button variant="soft" onClick={() => go(false)}>Don't know</Button>
          <Button onClick={() => go(true)}>I know it</Button>
        </div>
        <div className="keys">Y I know it · N don't know · S skip</div>
      </div>
    </div>
  );
}

/** Four options + Confirm; 1–4 pick, Enter confirms. */
function useChoice(n: number, submit: (i: number) => void) {
  const [sel, setSel] = useState<number | null>(null);
  const pick = (i: number) => { if (i < n) setSel(i); };
  const confirm = () => { if (sel !== null) submit(sel); };
  return { sel, pick, confirm, keys: { '1': () => pick(0), '2': () => pick(1), '3': () => pick(2), '4': () => pick(3), Enter: confirm } };
}

function ChoiceItem({ item, onAnswer }: ItemProps<'choice'>) {
  const t0 = useRef(performance.now());
  const c = useChoice(item.options.length, (index) => onAnswer(item, { kind: 'choice', index, ms: Math.round(performance.now() - t0.current) }));
  const skip = () => onAnswer(item, { kind: 'skip' });
  useKeys({ ...c.keys, s: skip });
  const sentence = item.section === 'reading';
  return (
    <div className="card fade-in">
      <div className="stage">
        {sentence
          ? <div className="pl-pass zh" lang="zh-Hant-TW"><HanziText text={item.hanzi} /></div>
          : <div className="pl-word sm" lang="zh-Hant-TW"><HanziText text={item.hanzi} /></div>}
        <div className="pl-q">{sentence ? 'What does it say?' : 'What does it mean?'}</div>
        <div className="opts-col" role="group" aria-label="Options">
          {item.options.map((o, i) => <Option key={i} latin state={c.sel === i ? 'sel' : 'idle'} onClick={() => c.pick(i)}>{o}</Option>)}
        </div>
      </div>
      <div className="dock">
        <SkipLink onSkip={skip} />
        <Button disabled={c.sel === null} onClick={c.confirm}>Confirm</Button>
        <div className="keys">1–4 picks · Enter confirms · S skips</div>
      </div>
    </div>
  );
}

const MAX_PLAYS = 2; // first play + one replay

function ListenItem({ item, onAnswer }: ItemProps<'listen'>) {
  const [plays, setPlays] = useState(0);
  const [playing, setPlaying] = useState(false);
  const t0 = useRef<number | null>(null);
  const count = useRef(0);
  const listen = async () => {
    if (count.current >= MAX_PLAYS || playing) return;
    count.current += 1;
    setPlays(count.current);
    if (t0.current === null) t0.current = performance.now();
    setPlaying(true);
    try { await play(item.audioUrl, { fallbackText: item.text }); }
    catch { count.current -= 1; setPlays(count.current); } // blocked autoplay doesn't use up the replay
    finally { setPlaying(false); }
  };
  // Play once when the item appears. A timer, so a double mount (React StrictMode) doesn't spend the replay.
  useEffect(() => {
    const t = setTimeout(() => void listen(), 0);
    return () => { clearTimeout(t); stopAudio(); };
  }, [item.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const c = useChoice(item.options.length, (index) => onAnswer(item, {
    kind: 'choice', index, ms: Math.round(performance.now() - (t0.current ?? performance.now())), replays: Math.max(0, count.current - 1),
  }));
  const skip = () => { stopAudio(); onAnswer(item, { kind: 'skip' }); };
  useKeys({ ...c.keys, ' ': () => void listen(), s: skip });
  const left = MAX_PLAYS - plays;
  return (
    <div className="card fade-in">
      <div className="stage">
        <div className="player pl-player">
          <button type="button" className={`play-big press${playing ? ' playing' : ''}`} disabled={left <= 0 && !playing}
            aria-label={plays ? `Play again (Space), ${left} left` : 'Play (Space)'} onClick={() => void listen()}>
            {playing ? <Icon name="sound" size={34} stroke={2} /> : <PlayGlyph />}
          </button>
          <div className="pl-replay" aria-live="polite">{playing ? 'Playing…' : plays === 0 ? 'Tap to play' : left > 0 ? '1 replay left' : 'No replays left'}</div>
        </div>
        <div className="pl-q">What did you hear?</div>
        <div className="opts-col" role="group" aria-label="Options">
          {item.options.map((o, i) => <Option key={i} latin state={c.sel === i ? 'sel' : 'idle'} onClick={() => c.pick(i)}>{o}</Option>)}
        </div>
      </div>
      <div className="dock">
        <SkipLink onSkip={skip} />
        <Button disabled={c.sel === null} onClick={c.confirm}>Confirm</Button>
        <div className="keys">Space plays · 1–4 picks · Enter confirms · S skips</div>
      </div>
    </div>
  );
}

function SpeakItem({ item, onAnswer }: ItemProps<'speak'>) {
  const { accessCode } = useSettings();
  const [phase, setPhase] = useState<'idle' | 'rec' | 'busy'>('idle');
  const [level, setLevel] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const rec = useRef<Recording | null>(null);
  const auto = useRef<ReturnType<typeof setTimeout> | null>(null);
  const t0 = useRef(performance.now());
  useEffect(() => () => { rec.current?.cancel(); if (auto.current) clearTimeout(auto.current); }, []);

  const start = async () => {
    setMsg(null);
    if (!canRecord()) { setMsg("Recording isn't available in this browser. Skip this one."); return; }
    try {
      rec.current = await startRecording((l) => setLevel(l));
      setPhase('rec');
      auto.current = setTimeout(() => void stop(), 15_000);
    } catch {
      setMsg('Allow the microphone to record. On iPhone: Settings → Safari → Microphone.');
    }
  };
  const stop = async () => {
    if (auto.current) { clearTimeout(auto.current); auto.current = null; }
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    setPhase('busy'); setLevel(0);
    const out = await r.stop();
    if (!accessCode) { setPhase('idle'); setMsg('Scoring needs the access code. Skip this one.'); return; }
    const res = await scoreSpeech(out.wav, item.target, accessCode);
    if (!res.ok) {
      setPhase('idle');
      setMsg(res.status === 0 ? "You're offline, so this one can't be scored. Try again or skip." : "Couldn't score this one. Try again or skip.");
      return;
    }
    const w = res.data.words;
    const tones = w.length ? w.filter((x) => x.error === 'None' && x.accuracy >= 60).length / w.length : 0;
    onAnswer(item, { kind: 'speak', score: Math.round(res.data.pron), tones, ms: Math.round(performance.now() - t0.current) });
  };
  const mic = () => { if (phase === 'rec') void stop(); else if (phase === 'idle') void start(); };
  const skip = () => { rec.current?.cancel(); rec.current = null; onAnswer(item, { kind: 'skip' }); };
  useKeys({ ' ': mic, s: skip });

  return (
    <div className="card fade-in">
      <div className="stage">
        <div className="pl-q center">Read it aloud</div>
        <div className="pl-say" lang="zh-Hant-TW"><HanziText text={item.target} /></div>
        <div className="pl-status" aria-live="polite">
          {msg ?? (phase === 'rec' ? 'Listening… tap to stop' : phase === 'busy' ? 'Checking…' : 'Tap the mic, then read the sentence.')}
        </div>
      </div>
      <div className="mic-row">
        <button type="button" className="side press" onClick={skip} disabled={phase === 'busy'}>Not sure, skip</button>
        <button type="button" className={`mic press${phase === 'rec' ? ' rec' : ''}${phase === 'busy' ? ' busy' : ''}`}
          aria-label={phase === 'rec' ? 'Stop recording (Space)' : 'Record (Space)'} aria-pressed={phase === 'rec'} onClick={mic} disabled={phase === 'busy'}>
          <span className="ring" style={{ ['--lvl' as string]: String(1 + Math.min(0.35, level * 0.6)) }} />
          <Icon name={phase === 'rec' ? 'stop' : 'mic'} size={28} stroke={2} />
        </button>
        <span />
      </div>
    </div>
  );
}

/** 08 Results. */
function Results({ result }: { result: PlacementResult }) {
  const { newPerDay } = useSettings();
  const start = () => navigate('#/today', { replace: true });
  useKeys({ Enter: start });
  const sk = result.skills;
  return (
    <section className="session placement" aria-label="Level test results">
      <div className="card fade-in">
        <div className="stage">
          <div className="pl-results-head"><div className="label">Level test done</div><h1 className="h1">Your level</h1></div>
          <SkillBands bands={[
            { name: 'Listening', band: sk.listening },
            { name: 'Reading', band: sk.reading },
            ...(sk.speaking ? [{ name: 'Speaking', band: sk.speaking }] : []),
            { name: 'Vocabulary', band: sk.vocab },
          ]} />
          <div className="known-box"><b className="num">≈{result.knownWords.toLocaleString('en-US')}</b> <span>words you already know</span></div>
          <p className="start-at">You start at <b>{LEVEL_NAMES[result.startLevel]}</b>{newPerDay > 0 && <>, <b>{newPerDay} new words</b> a day</>}.</p>
        </div>
        <div className="dock"><Button onClick={start}>Start learning</Button></div>
      </div>
    </section>
  );
}
