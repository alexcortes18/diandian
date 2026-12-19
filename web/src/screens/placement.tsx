// 07 Level test → 08 Results, at #/placement (all skills) or #/placement?skills=writing (one or more skills).
// ~5 min per skill, pausable (close = pause), retake any time from the Level page. A short intro before each part;
// Chinese text is hanzi only (the word bubble stays available, as Alex chose); "Not sure, skip" on every item.
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { SKILL_NAME } from '../engine/cefr';
import type {
  Placement, PlacementAnswer, PlacementItem, PlacementProgress, PlacementResult, PlacementSection, Recording, Skill,
} from '../engine/types';
import { Button, Confirm, Option } from '../ui/components';
import { endSession } from '../ui/auth';
import { useEngine, useSettings } from '../ui/engine-context';
import { Icon, PlayGlyph } from '../ui/icons';
import { navigate } from '../ui/router';
import { HanziText, Pinyin } from '../ui/ruby';
import { useKeys } from '../ui/session-store';
import { canRecord, play, scoreSpeech, startRecording, stopAudio } from '../ui/voice';
import { rangeText, tocflText } from '../engine/cefr';
import { BandTags, CefrLadder } from './level';

export const SECTION: Record<PlacementSection, { name: string; what: string; minutes: number }> = {
  self: { name: 'About you', what: 'Tick what you can already do. It only picks where each test starts.', minutes: 1 },
  vocab: { name: 'Vocabulary', what: 'Do you know these words? A few are made up, so tap “I know it” only when you know what the word means.', minutes: 2 },
  reading: { name: 'Reading', what: 'Sentences to understand, a word to fill in, and words to finish.', minutes: 5 },
  listening: { name: 'Listening', what: 'Listen and pick the meaning or the exact words, or type what you hear. Easier ones play twice; harder ones once, as in TOCFL.', minutes: 5 },
  writing: { name: 'Writing', what: 'Type characters from pinyin, put words in order, and type what you hear.', minutes: 5 },
  speaking: { name: 'Speaking', what: 'Repeat what you hear, then read two sentences aloud. Each one is recorded and scored.', minutes: 4 },
};
const SPEAK_SELF = 'Scores need the speech key, so for now tick what you can do. Your band will be marked “self-rated”.';
const SPEAK_SELF_NO_AI = 'Talk & Speaking are off for your account (ask the admin to turn them on), so for now tick what you can do. Your band will be marked “self-rated”.';

type View =
  | { kind: 'loading' }
  | { kind: 'error'; msg: string }
  | { kind: 'intro'; section: PlacementSection; item: PlacementItem }
  | { kind: 'item'; item: PlacementItem }
  | { kind: 'results'; result: PlacementResult };

type Answer = (item: PlacementItem, a: PlacementAnswer) => void;

export function PlacementScreen({ skills, restart }: { skills?: Skill[]; restart?: boolean } = {}) {
  const engine = useEngine();
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [pausing, setPausing] = useState(false);
  const pRef = useRef<Placement | null>(null);
  const seen = useRef(new Set<PlacementSection>());
  const finished = useRef(false);
  const busy = useRef(false);
  const [resumed] = useState(() => engine.placementInProgress() && !restart);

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
    engine.placement({ skills, restart }).then((pl) => {
      if (!alive) return;
      pRef.current = pl;
      // Don't restart again on reload / back.
      if (restart) navigate(skills?.length ? `#/placement?skills=${skills.join(',')}` : '#/placement', { replace: true });
      return advance(pl);
    }).catch((e) => { if (alive) fail(e); });
    return () => { alive = false; };
  }, [engine, advance]); // eslint-disable-line react-hooks/exhaustive-deps

  // Leaving without finishing (back gesture, sidebar) pauses, so the Level page can offer "Resume".
  useEffect(() => () => {
    stopAudio();
    if (pRef.current && !finished.current) void pRef.current.pause().catch(() => undefined);
  }, []);

  const answer: Answer = useCallback((item, a) => {
    const pl = pRef.current;
    if (!pl || busy.current) return;
    busy.current = true;
    stopAudio();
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
    navigate('#/level', { replace: true });
  };

  if (view.kind === 'results') return <Results result={view.result} />;

  const pl = pRef.current;
  const prog = pl && view.kind !== 'error' ? pl.progress() : null;
  const speakSelf = view.kind !== 'loading' && view.kind !== 'error' && view.item.kind === 'selfrate' && view.item.section === 'speaking';
  return (
    <section className="session placement" aria-label="Level test" data-peek-context="placement">
      <div className="session-bar">
        <button type="button" className="icon-btn press" aria-label="Pause the test" onClick={() => (view.kind === 'error' ? navigate('#/level', { replace: true }) : setPausing(true))}>
          <Icon name="close" size={22} stroke={2} />
        </button>
        <SegBar prog={prog} sections={sectionsOf(prog)} />
        {prog && <span className="n">{SECTION[prog.section].name}{prog.sections > 1 ? ` · ${prog.sectionIndex} of ${prog.sections}` : ''}</span>}
      </div>
      {view.kind === 'loading' && <div className="card" aria-busy="true" />}
      {view.kind === 'error' && (
        <div className="card fade-in">
          <div className="center-msg"><b>The level test isn't ready yet</b><span>{view.msg}</span></div>
          <div className="dock"><Button onClick={() => navigate('#/level', { replace: true })}>Back to Level</Button></div>
        </div>
      )}
      {view.kind === 'intro' && prog && (
        <SectionIntro key={`intro-${view.section}`} section={view.section} index={prog.sectionIndex} of={prog.sections}
          minutes={prog.minutesLeft} speakSelf={speakSelf} first={prog.sectionIndex === 1 && !resumed}
          onStart={() => setView({ kind: 'item', item: view.item })} onSkip={skipPart} />
      )}
      {view.kind === 'item' && <ItemView key={view.item.id} item={view.item} onAnswer={answer} />}
      {pausing && (
        <Confirm title="Pause the test?" body="You can resume it from the Level page." confirm="Pause" cancel="Keep going"
          onConfirm={() => void pause()} onCancel={() => setPausing(false)} />
      )}
    </section>
  );
}

function sectionsOf(prog: PlacementProgress | null): number[] {
  if (!prog) return [];
  return Array.from({ length: prog.sections }, (_, i) => (i + 1 < prog.sectionIndex ? 1 : i + 1 === prog.sectionIndex ? prog.sectionFraction ?? 0 : 0));
}

/** One segment per part, each filled by that part's progress (progress per skill). */
function SegBar({ prog, sections }: { prog: PlacementProgress | null; sections: number[] }) {
  if (!prog || sections.length <= 1)
    return (
      <div className="progress" role="progressbar" aria-label="Level test progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((prog?.fraction ?? 0) * 100)}>
        <i style={{ width: `${(prog?.sectionFraction ?? prog?.fraction ?? 0) * 100}%` }} />
      </div>
    );
  return (
    <div className="segbar" role="progressbar" aria-label="Level test progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(prog.fraction * 100)}>
      {sections.map((f, i) => <span key={i}><i style={{ width: `${Math.max(0, Math.min(1, f)) * 100}%` }} /></span>)}
    </div>
  );
}

function SectionIntro({ section, index, of, minutes, speakSelf, first, onStart, onSkip }: {
  section: PlacementSection; index: number; of: number; minutes: number; speakSelf: boolean; first: boolean; onStart: () => void; onSkip: () => void;
}) {
  const s = SECTION[section];
  const settings = useSettings();
  const noAi = !!settings.token && settings.account?.ai === false;
  const noMic = section === 'speaking' && !speakSelf && !canRecord();
  useKeys({ Enter: noMic ? onSkip : onStart });
  return (
    <div className="card fade-in">
      <div className="stage">
        <div className="pl-intro">
          <div className="label">{of > 1 ? `Part ${index} of ${of} · ` : ''}about {speakSelf ? 1 : s.minutes} min</div>
          <h1 className="h1">{s.name}</h1>
          <p className="what">{speakSelf ? (noAi ? SPEAK_SELF_NO_AI : SPEAK_SELF) : s.what}</p>
          {noMic
            ? <p className="note">This browser can't record, so this part is skipped.</p>
            : <p className="note">Not sure? Skip. Honest answers give the best level.</p>}
          {first && <p className="note">About {minutes} minutes in all. Close it any time to pause; it waits for you on the Level page.</p>}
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

export function ItemView({ item, onAnswer }: { item: PlacementItem; onAnswer: Answer }) {
  switch (item.kind) {
    case 'yesno': return <YesNoItem item={item} onAnswer={onAnswer} />;
    case 'choice': return <ChoiceItem item={item} onAnswer={onAnswer} />;
    case 'gap': return <GapItem item={item} onAnswer={onAnswer} />;
    case 'ctest': return <CTestItem item={item} onAnswer={onAnswer} />;
    case 'listen': return <ListenItem item={item} onAnswer={onAnswer} />;
    case 'transcript': return <ListenItem item={item} onAnswer={onAnswer} />;
    case 'dictation': return <DictationItem item={item} onAnswer={onAnswer} />;
    case 'pinyin': return <PinyinItem item={item} onAnswer={onAnswer} />;
    case 'order': return <OrderItem item={item} onAnswer={onAnswer} />;
    case 'repeat': return <SpeakItem item={item} onAnswer={onAnswer} />;
    case 'speak': return <SpeakItem item={item} onAnswer={onAnswer} />;
    case 'selfrate': return <SelfRateItem item={item} onAnswer={onAnswer} />;
  }
}

type ItemProps<K extends PlacementItem['kind']> = { item: Extract<PlacementItem, { kind: K }>; onAnswer: Answer };

function SkipLink({ onSkip }: { onSkip: () => void }) {
  return <button type="button" className="link-btn pl-skip press" onClick={onSkip}>Not sure, skip</button>;
}

function useT0() {
  const t0 = useRef(performance.now());
  return () => Math.round(performance.now() - t0.current);
}

function YesNoItem({ item, onAnswer }: ItemProps<'yesno'>) {
  const ms = useT0();
  const go = (yes: boolean) => onAnswer(item, { kind: 'yesno', yes, ms: ms() });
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

function Options({ options, sel, onPick, latin }: { options: string[]; sel: number | null; onPick: (i: number) => void; latin?: boolean }) {
  return (
    <div className="opts-col" role="group" aria-label="Options">
      {options.map((o, i) => (
        <Option key={i} latin={latin} state={sel === i ? 'sel' : 'idle'} onClick={() => onPick(i)} lang={latin ? undefined : 'zh-Hant-TW'}>{o}</Option>
      ))}
    </div>
  );
}

function ChoiceItem({ item, onAnswer }: ItemProps<'choice'>) {
  const ms = useT0();
  const c = useChoice(item.options.length, (index) => onAnswer(item, { kind: 'choice', index, ms: ms() }));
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
        <Options options={item.options} sel={c.sel} onPick={c.pick} latin />
      </div>
      <Dock onSkip={skip} disabled={c.sel === null} onConfirm={c.confirm} keys="1–4 picks · Enter confirms · S skips" />
    </div>
  );
}

function Dock({ onSkip, disabled, onConfirm, keys, label = 'Confirm' }: { onSkip: () => void; disabled: boolean; onConfirm: () => void; keys?: string; label?: string }) {
  return (
    <div className="dock">
      <SkipLink onSkip={onSkip} />
      <Button disabled={disabled} onClick={onConfirm}>{label}</Button>
      {keys && <div className="keys">{keys}</div>}
    </div>
  );
}

/** 選詞填空: the sentence with a blank, four words. */
function GapItem({ item, onAnswer }: ItemProps<'gap'>) {
  const ms = useT0();
  const c = useChoice(item.options.length, (index) => onAnswer(item, { kind: 'choice', index, ms: ms() }));
  const skip = () => onAnswer(item, { kind: 'skip' });
  useKeys({ ...c.keys, s: skip });
  const fill = c.sel === null ? null : item.options[c.sel];
  return (
    <div className="card fade-in">
      <div className="stage">
        <div className="pl-q">Which word fits?</div>
        <div className="pl-pass zh" lang="zh-Hant-TW">
          {item.before && <HanziText text={item.before} />}
          <span className={`pl-blank${fill ? ' filled' : ''}`} aria-label={fill ? `blank: ${fill}` : 'blank'}>{fill ?? '　　'}</span>
          {item.after && <HanziText text={item.after} />}
        </div>
        <div className="opts-grid">
          <Options options={item.options} sel={c.sel} onPick={c.pick} />
        </div>
      </div>
      <Dock onSkip={skip} disabled={c.sel === null} onConfirm={c.confirm} keys="1–4 picks · Enter confirms · S skips" />
    </div>
  );
}

/* ── typing (Chinese keyboard) ── */

const IME_KEY = 'diandian.imeHint';

/** "Use a Chinese keyboard" — open the first time a typing item shows; later behind a small link. */
function ImeHint() {
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(IME_KEY) !== '1'; } catch { return true; }
  });
  const close = () => {
    setOpen(false);
    try { localStorage.setItem(IME_KEY, '1'); } catch { /* private mode */ }
  };
  if (!open) return <button type="button" className="text-btn ime-link press" onClick={() => setOpen(true)}><Icon name="keyboard" size={16} /> Keyboard help</button>;
  return (
    <div className="ime-hint" role="note">
      <b>Use a Chinese keyboard (Pinyin or Zhuyin)</b>
      <span><b>Mac:</b> System Settings → Keyboard → Input Sources → + Chinese, Traditional (Pinyin – Traditional or Zhuyin). Switch with 🌐 or Ctrl-Space.</span>
      <span><b>iPhone:</b> Settings → General → Keyboard → Keyboards → Add → Chinese (Traditional) Pinyin or Zhuyin. Switch with 🌐.</span>
      <button type="button" className="text-btn accent press" onClick={close}>Got it</button>
    </div>
  );
}

/** Enter submits unless the IME is composing (Enter then picks the characters). */
function enterSubmits(e: ReactKeyboardEvent, submit: () => void) {
  if (e.key !== 'Enter') return;
  const ne = e.nativeEvent as KeyboardEvent & { isComposing?: boolean };
  if (ne.isComposing || ne.keyCode === 229) return;
  e.preventDefault();
  submit();
}

function ZhInput({ value, onChange, onEnter, label, size, autoFocus = true, className = '' }: {
  value: string; onChange: (v: string) => void; onEnter: () => void; label: string; size?: number; autoFocus?: boolean; className?: string;
}) {
  return (
    <input className={`field zh-in ${className}`} lang="zh-Hant-TW" value={value} aria-label={label} autoFocus={autoFocus}
      autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} inputMode="text" size={size}
      onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => enterSubmits(e, onEnter)} />
  );
}

/** Audio with a play limit (2 up to A2, 1 from B1); device voice when there's no recording. */
function usePlayer(src: string | null, text: string, maxPlays: number, auto = true) {
  const [plays, setPlays] = useState(0);
  const [playing, setPlaying] = useState(false);
  const count = useRef(0);
  const t0 = useRef<number | null>(null);
  const listen = async () => {
    if (count.current >= maxPlays || playing) return;
    count.current += 1;
    setPlays(count.current);
    if (t0.current === null) t0.current = performance.now();
    setPlaying(true);
    try { await play(src, { fallbackText: text }); }
    catch { count.current -= 1; setPlays(count.current); } // blocked autoplay doesn't use up a play
    finally { setPlaying(false); }
  };
  // Play once when the item appears. A timer, so a double mount (React StrictMode) doesn't spend a play.
  useEffect(() => {
    if (!auto) return;
    const t = setTimeout(() => void listen(), 0);
    return () => { clearTimeout(t); stopAudio(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return { plays, playing, listen, left: maxPlays - plays, replays: () => Math.max(0, count.current - 1), ms: () => Math.round(performance.now() - (t0.current ?? performance.now())) };
}

function Player({ p, max }: { p: ReturnType<typeof usePlayer>; max: number }) {
  return (
    <div className="player pl-player">
      <button type="button" className={`play-big press${p.playing ? ' playing' : ''}`} disabled={p.left <= 0 && !p.playing}
        aria-label={p.plays ? `Play again (Space), ${p.left} left` : 'Play (Space)'} onClick={() => void p.listen()}>
        {p.playing ? <Icon name="sound" size={34} stroke={2} /> : <PlayGlyph />}
      </button>
      <div className="pl-replay" aria-live="polite">
        {p.playing ? 'Playing…' : p.plays === 0 ? 'Tap to play' : p.left > 0 ? `${p.left} more play${p.left > 1 ? 's' : ''}` : max === 1 ? 'Played once (as in TOCFL from B1)' : 'No plays left'}
      </div>
    </div>
  );
}

/** Hear → pick the meaning (listen) or the exact words (transcript). */
function ListenItem({ item, onAnswer }: ItemProps<'listen'> | ItemProps<'transcript'>) {
  const max = item.plays ?? 2;
  const p = usePlayer(item.audioUrl, item.text, max);
  const c = useChoice(item.options.length, (index) => onAnswer(item, { kind: 'choice', index, ms: p.ms(), replays: p.replays() }));
  const skip = () => { stopAudio(); onAnswer(item, { kind: 'skip' }); };
  useKeys({ ...c.keys, ' ': () => void p.listen(), s: skip });
  const words = item.kind === 'transcript';
  return (
    <div className="card fade-in">
      <div className="stage">
        <Player p={p} max={max} />
        <div className="pl-q">{words ? 'Which one did you hear?' : 'What did you hear?'}</div>
        <Options options={item.options} sel={c.sel} onPick={c.pick} latin={!words} />
      </div>
      <Dock onSkip={skip} disabled={c.sel === null} onConfirm={c.confirm} keys="Space plays · 1–4 picks · Enter confirms · S skips" />
    </div>
  );
}

/** 聽寫: hear a sentence, type it. */
function DictationItem({ item, onAnswer }: ItemProps<'dictation'>) {
  const max = item.plays ?? 2;
  const p = usePlayer(item.audioUrl, item.text, max);
  const [text, setText] = useState('');
  const submit = () => { if (text.trim()) onAnswer(item, { kind: 'typed', text, ms: p.ms(), replays: p.replays() }); };
  const skip = () => { stopAudio(); onAnswer(item, { kind: 'skip' }); };
  useKeys({ ' ': () => void p.listen() });
  return (
    <div className="card fade-in">
      <div className="stage">
        <Player p={p} max={max} />
        <div className="pl-q">Type what you hear <span className="faint">· {item.length} characters</span></div>
        <ZhInput value={text} onChange={setText} onEnter={submit} label="What you heard, in characters" autoFocus={false} />
        <ImeHint />
      </div>
      <Dock onSkip={skip} disabled={!text.trim()} onConfirm={submit} label="Check" keys="Enter checks (after picking the characters)" />
    </div>
  );
}

/** 寫漢字: the sentence with a blank glossed by pinyin and meaning; type the word. */
function PinyinItem({ item, onAnswer }: ItemProps<'pinyin'>) {
  const ms = useT0();
  const [text, setText] = useState('');
  const submit = () => { if (text.trim()) onAnswer(item, { kind: 'typed', text, ms: ms() }); };
  const skip = () => onAnswer(item, { kind: 'skip' });
  return (
    <div className="card fade-in">
      <div className="stage">
        <div className="pl-q">Type the missing word</div>
        <div className="pl-pass zh" lang="zh-Hant-TW">
          {item.before && <HanziText text={item.before} />}
          <span className="pl-blank gloss" aria-label={`blank: ${item.pinyin}`}><Pinyin syl={item.syl} tones={item.tones} /></span>
          {item.after && <HanziText text={item.after} />}
        </div>
        <p className="pl-gloss">“{item.en}” · {item.length} character{item.length > 1 ? 's' : ''}</p>
        <ZhInput value={text} onChange={setText} onEnter={submit} label={`The word for ${item.pinyin}`} size={6} className="short" />
        <ImeHint />
      </div>
      <Dock onSkip={skip} disabled={!text.trim()} onConfirm={submit} label="Check" keys="Enter checks (after picking the characters)" />
    </div>
  );
}

/** C-test: finish the words (first half shown). */
function CTestItem({ item, onAnswer }: ItemProps<'ctest'>) {
  const ms = useT0();
  const gaps = item.parts.filter((p): p is { shown: string; missing: number } => 'shown' in p).length;
  const [texts, setTexts] = useState<string[]>(() => Array(gaps).fill(''));
  const submit = () => { if (texts.some((t) => t.trim())) onAnswer(item, { kind: 'gaps', texts, ms: ms() }); };
  const skip = () => onAnswer(item, { kind: 'skip' });
  let g = -1;
  return (
    <div className="card fade-in">
      <div className="stage">
        <div className="pl-q">Finish the words</div>
        <p className="pl-sub">Each gap is the second half of a word. Type the missing characters.</p>
        <div className="pl-pass zh ctest" lang="zh-Hant-TW">
          {item.parts.map((p, i) => {
            if ('text' in p) return <HanziText key={i} text={p.text} />;
            const k = ++g;
            return (
              <span key={i} className="ct-gap">
                {p.shown}
                <input className="ct-in" lang="zh-Hant-TW" value={texts[k]} aria-label={`Gap ${k + 1}: ${p.shown}…, ${p.missing} character${p.missing > 1 ? 's' : ''}`}
                  style={{ width: `${p.missing * 1.15 + 0.5}em` }} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} autoFocus={k === 0}
                  onChange={(e) => setTexts((t) => t.map((x, j) => (j === k ? e.target.value : x)))}
                  onKeyDown={(e) => enterSubmits(e, () => {
                    const next = (e.currentTarget.closest('.ctest')?.querySelectorAll('input')[k + 1]) as HTMLInputElement | undefined;
                    if (next) next.focus(); else submit();
                  })} />
              </span>
            );
          })}
        </div>
        <ImeHint />
      </div>
      <Dock onSkip={skip} disabled={!texts.some((t) => t.trim())} onConfirm={submit} label="Check" keys="Enter goes to the next gap, then checks" />
    </div>
  );
}

/** 連詞成句: tap tiles to place them; tap a placed tile (or Undo) to take it back. */
export function OrderItem({ item, onAnswer }: ItemProps<'order'>) {
  const ms = useT0();
  const [placed, setPlaced] = useState<number[]>([]);
  const used = new Set(placed);
  const put = (i: number) => { if (!used.has(i)) setPlaced((p) => [...p, i]); };
  const remove = (pos: number) => setPlaced((p) => p.filter((_, k) => k !== pos));
  const undo = () => setPlaced((p) => p.slice(0, -1));
  const done = placed.length === item.tiles.length;
  const submit = () => { if (done) onAnswer(item, { kind: 'order', order: placed, ms: ms() }); };
  const skip = () => onAnswer(item, { kind: 'skip' });
  useKeys({ Backspace: undo, Enter: submit, s: skip });
  return (
    <div className="card fade-in">
      <div className="stage">
        <div className="pl-q">Put the words in order</div>
        <p className="pl-sub">“{item.en}”</p>
        <div className="ord-line" aria-label="Your sentence" lang="zh-Hant-TW">
          {placed.length === 0 && <span className="ord-ph">Tap the words below</span>}
          {placed.map((i, pos) => (
            <button key={`${i}-${pos}`} type="button" className="tile placed press" onClick={() => remove(pos)} aria-label={`${item.tiles[i]}, tap to take back`}>{item.tiles[i]}</button>
          ))}
        </div>
        <div className="ord-pool" role="group" aria-label="Words" lang="zh-Hant-TW">
          {item.tiles.map((t, i) => (
            <button key={i} type="button" className={`tile press${used.has(i) ? ' used' : ''}`} disabled={used.has(i)} onClick={() => put(i)}>{t}</button>
          ))}
        </div>
        <button type="button" className="text-btn press ord-undo" onClick={undo} disabled={!placed.length}><Icon name="undo" size={16} /> Undo</button>
      </div>
      <Dock onSkip={skip} disabled={!done} onConfirm={submit} label="Check" keys="Backspace undoes · Enter checks · S skips" />
    </div>
  );
}

/** Repeat what you hear (聽後重複) or read aloud; scored by /api/speech. */
function SpeakItem({ item, onAnswer }: ItemProps<'speak'> | ItemProps<'repeat'>) {
  const engine = useEngine();
  const { token } = useSettings();
  const repeat = item.kind === 'repeat';
  const ref = repeat ? item.text : item.target;
  const p = usePlayer(repeat ? item.audioUrl : null, ref, 2, repeat);
  const [phase, setPhase] = useState<'idle' | 'rec' | 'busy'>('idle');
  const [level, setLevel] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const rec = useRef<Recording | null>(null);
  const auto = useRef<ReturnType<typeof setTimeout> | null>(null);
  const t0 = useRef(performance.now());
  useEffect(() => () => { rec.current?.cancel(); if (auto.current) clearTimeout(auto.current); }, []);

  const start = async () => {
    setMsg(null);
    stopAudio();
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
    if (!token) { setPhase('idle'); setMsg('Scoring needs an account. Skip this one.'); return; }
    const res = await scoreSpeech(out.wav, ref, token);
    if (!res.ok) {
      setPhase('idle');
      setMsg(res.status === 0 ? "You're offline, so this one can't be scored. Try again or skip."
        : res.error.code === 'forbidden' ? 'Talk & Speaking are off for your account (ask the admin to turn them on). Skip this one.'
        : res.status === 401 ? 'Your session ended. Skip this one, then log in again.'
        : "Couldn't score this one. Try again or skip.");
      if (res.status === 401) void endSession(engine);
      return;
    }
    const w = res.data.words;
    const tones = w.length ? w.filter((x) => x.error === 'None' && x.accuracy >= 60).length / w.length : 0;
    onAnswer(item, {
      kind: 'speak', score: Math.round(res.data.pron), tones, accuracy: res.data.accuracy, completeness: res.data.completeness,
      ms: Math.round(performance.now() - t0.current),
    });
  };
  const mic = () => { if (phase === 'rec') void stop(); else if (phase === 'idle') void start(); };
  const skip = () => { rec.current?.cancel(); rec.current = null; stopAudio(); onAnswer(item, { kind: 'skip' }); };
  useKeys({ ' ': mic, s: skip });

  return (
    <div className="card fade-in">
      <div className="stage">
        {repeat ? (
          <>
            <div className="pl-q center">Listen, then say it back</div>
            <Player p={p} max={2} />
          </>
        ) : (
          <>
            <div className="pl-q center">Read it aloud</div>
            <div className="pl-say" lang="zh-Hant-TW"><HanziText text={item.target} /></div>
          </>
        )}
        <div className="pl-status" aria-live="polite">
          {msg ?? (phase === 'rec' ? 'Listening… tap to stop' : phase === 'busy' ? 'Checking…' : repeat ? 'Tap the mic and repeat the sentence.' : 'Tap the mic, then read the sentence.')}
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

/** CEFR can-do statements: tick the ones you can do. */
function SelfRateItem({ item, onAnswer }: ItemProps<'selfrate'>) {
  const ms = useT0();
  const [can, setCan] = useState<boolean[]>(() => item.statements.map(() => false));
  const submit = () => onAnswer(item, { kind: 'selfrate', can, ms: ms() });
  useKeys({ Enter: submit });
  const title = item.mode === 'interaction' ? 'Talking with people' : item.mode === 'production' ? 'Speaking on your own' : SKILL_NAME[item.skill];
  return (
    <div className="card fade-in">
      <div className="stage">
        <div className="pl-q">{title}: what can you do?</div>
        <p className="pl-sub">Tick every line that is true for your Chinese today.</p>
        <div className="cando" role="group" aria-label={`${title}: can-do statements`}>
          {item.statements.map((s, i) => (
            <button key={s.cefr} type="button" role="checkbox" aria-checked={can[i]} className={`cd-row press${can[i] ? ' on' : ''}`}
              onClick={() => setCan((c) => c.map((x, j) => (j === i ? !x : x)))}>
              <span className="box" aria-hidden="true">{can[i] && <Icon name="check" size={14} stroke={3} />}</span>
              <span className="tx">{s.text}</span>
              <span className="cf">{s.cefr}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="dock">
        <Button onClick={submit}>{can.some(Boolean) ? 'Continue' : 'None of these yet'}</Button>
        <div className="keys">Enter continues</div>
      </div>
    </div>
  );
}

/** 08 Results: the tested skills with their CEFR bands, back to the Level page. */
function Results({ result }: { result: PlacementResult }) {
  const back = () => navigate('#/level', { replace: true });
  useKeys({ Enter: back });
  const order: Skill[] = ['listening', 'reading', 'speaking', 'writing'];
  const tested = order.filter((s) => result.skills[s]);
  const vocab = result.skills.vocab;
  return (
    <section className="session placement" aria-label="Level test results">
      <div className="card fade-in">
        <div className="stage">
          <div className="pl-results-head"><div className="label">Level test done</div><h1 className="h1">Your level</h1></div>
          {tested.length === 0 && <p className="skills-empty">Nothing was measured this time (every part was skipped).</p>}
          <div className="res-list">
            {tested.map((s) => {
              const b = result.skills[s]!;
              return (
                <div className="res-sk" key={s} aria-label={`${SKILL_NAME[s]}: ${rangeText(b)}`}>
                  <div className="l"><b>{SKILL_NAME[s]}</b><span className="big">{rangeText(b)}</span></div>
                  <div className="res-meta"><span className="zh">≈ {tocflText(b.level)}</span><BandTags band={b} skill={s} /></div>
                  <CefrLadder band={b} labels={false} />
                </div>
              );
            })}
          </div>
          {vocab?.words !== undefined && !vocab.flags?.includes('invalid') && (
            <div className="known-box"><b className="num">≈{Math.max(vocab.words, result.knownWords).toLocaleString('en-US')}</b> <span>words you already know</span></div>
          )}
          <p className="start-at faint">Quick estimates (about ±1 band), not official TOCFL scores.</p>
        </div>
        <div className="dock">
          <Button onClick={back}>See all my levels</Button>
          <button type="button" className="link-btn press" onClick={() => navigate('#/today', { replace: true })}>Start learning</button>
        </div>
      </div>
    </section>
  );
}
