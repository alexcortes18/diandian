// 03 Speaking: read the sentence aloud. Records with a level ring (startRecording), plays your voice back,
// scores with /api/speech when the speech key is set, shows the tone check when checkTones() can judge.
// §14 With an own Azure key (Settings → My keys) scoring uses it ("your key"): no admin switch, no app minutes.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Card, GradeResult, Outcome, Sentence, SpeechScore, Tone, ToneResult } from '../engine/types';
import { useEngine, useSettings } from '../ui/engine-context';
import { Icon } from '../ui/icons';
import { goBack } from '../ui/router';
import { HanziText, Pinyin, Ruby } from '../ui/ruby';
import { useKeys } from '../ui/session-store';
import { endSession } from '../ui/auth';
import { useMyKeys } from '../ui/my-keys';
import { AI_OFF, aiOff, useApiStatus } from '../ui/status';
import { canRecord, checkTones, play, scoreSpeech, startRecording, stopAudio } from '../ui/voice';
import type { Recording } from '../engine/types';

interface Syl { c: string; syl: string; tone: Tone }
interface Result {
  url: string;
  ms: number;
  score: SpeechScore | null;
  scoreError: string | null;
  tones: ToneResult | null;
}

const TONE_DID: Record<number, string> = { 1: 'stayed flat', 2: 'went up', 3: 'dipped', 4: 'went down', 5: 'was light' };
const TONE_TAG: Record<number, string> = { 1: 'flat', 2: 'rose', 3: 'dip', 4: 'fell', 5: 'light' };
const TONE_TIP: Record<number, string> = {
  1: 'Keep it high and level.', 2: 'Let it rise, like a question.', 3: 'Keep it low.', 4: 'Start high and drop.', 5: 'Keep it short and light.',
};
const IDEAL: Record<number, string> = {
  1: 'M8 14 L78 14', 2: 'M8 40 Q50 36 78 10', 3: 'M8 26 Q34 50 52 44 T78 36', 4: 'M8 8 Q40 14 78 48', 5: 'M30 30 L56 32',
};

function verdict(n: number) { return n >= 90 ? 'Great' : n >= 75 ? 'Almost there' : n >= 60 ? 'Getting there' : 'Try once more'; }

export function SpeakingCard({ card, answer, next, sentenceHint }: {
  card: Extract<Card, { kind: 'speak' }>;
  answer?: (o: Outcome) => Promise<GradeResult>;
  next?: () => void;
  panel?: boolean;
  /** Free practice (Word → Say it): an example to show under the word. */
  sentenceHint?: Sentence;
}) {
  const engine = useEngine();
  const settings = useSettings();
  const api = useApiStatus(settings.token);
  const ownSpeech = useMyKeys(settings.account?.id).speech;
  const noAi = aiOff(settings, api) && !ownSpeech;
  const [phase, setPhase] = useState<'idle' | 'rec' | 'busy' | 'done'>('idle');
  const [level, setLevel] = useState(0);
  const [result, setResult] = useState<Result | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const rec = useRef<Recording | null>(null);
  const auto = useRef<ReturnType<typeof setTimeout> | null>(null);
  const t0 = useRef(performance.now());
  const answered = useRef(false);

  const fromSentence = !!card.sentence && card.sentence.hanzi === card.target;
  const tokens = fromSentence
    ? card.sentence!.tokens
    : [{ t: card.word.hanzi, w: card.word.id, syl: card.word.syl, tones: card.word.tones }];
  const syls: Syl[] = useMemo(() => tokens.flatMap((tk) => tk.syl
    ? [...tk.t].map((c, i) => ({ c, syl: tk.syl![i] ?? '', tone: (tk.tones?.[i] ?? 0) as Tone })).filter((s) => s.syl)
    : []), [card.cardId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => () => {
    rec.current?.cancel();
    if (auto.current) clearTimeout(auto.current);
    stopAudio();
  }, []);
  useEffect(() => () => { if (result) URL.revokeObjectURL(result.url); }, [result]);

  const acc = (api.result?.ok ? api.result.data.account : null) ?? settings.account;
  const pending = !!settings.token && acc?.status === 'pending';
  // §14 your own key needs only an approved account; the app's key needs the server key and the admin's switch
  const speechReady = !!settings.token && (ownSpeech ? !pending : api.speech && !noAi);
  const keyNote = ownSpeech ? ' · scored with your Azure key' : speechReady ? " · the app's key" : '';

  async function start() {
    setMsg(null);
    if (!canRecord()) { setMsg("Recording isn't available in this browser."); return; }
    stopAudio();
    try {
      rec.current = await startRecording((l) => setLevel(l));
      setPhase('rec');
      auto.current = setTimeout(() => void stop(), 15_000);
    } catch {
      setMsg('Allow the microphone to record. On iPhone: Settings → Safari → Microphone.');
      setPhase(result ? 'done' : 'idle');
    }
  }

  async function stop() {
    if (auto.current) { clearTimeout(auto.current); auto.current = null; }
    const r = rec.current;
    rec.current = null;
    if (!r) return;
    setPhase('busy');
    setLevel(0);
    const out = await r.stop();
    const tones = checkTones(out.pcm, out.sampleRate, syls.map((s) => s.tone));
    let score: SpeechScore | null = null, scoreError: string | null = null;
    if (speechReady) {
      const res = await scoreSpeech(out.wav, card.target, settings.token!, ownSpeech);
      if (res.ok) score = res.data;
      else scoreError = res.status === 0 ? "You're offline, so there's no score this time."
        : ownSpeech && res.status !== 401 && res.error.code !== 'limit' && res.error.message ? res.error.message
        : res.error.code === 'limit' ? 'Daily scoring limit reached.'
        : res.error.code === 'forbidden' ? AI_OFF : res.status === 401 ? 'Your session ended. Log in again.' : 'Scoring failed this time.';
      if (!res.ok && res.status === 401) void endSession(engine);
    }
    setResult({ url: URL.createObjectURL(out.wav), ms: out.durationMs, score, scoreError, tones });
    setPhase('done');
    if (score && answer && !answered.current) {
      answered.current = true;
      const tonesFrac = tones ? tones.correct : score.words.length ? score.words.filter((w) => w.error === 'None' && w.accuracy >= 60).length / score.words.length : 1;
      await answer({ kind: 'speak', score: Math.round(score.pron), tones: tonesFrac, ms: Math.round(performance.now() - t0.current) });
    }
  }

  const mic = () => { if (phase === 'rec') void stop(); else if (phase !== 'busy') void start(); };
  const listen = () => void play(engine.audioUrl(fromSentence ? card.sentence! : card.word), { rate: settings.audioRate, fallbackText: card.target });
  const replay = () => { if (result) { stopAudio(); void new Audio(result.url).play().catch(() => undefined); } };
  const proceed = () => { if (phase === 'rec' || phase === 'busy') return; if (next) next(); else goBack('#/today'); };

  useKeys({ ' ': mic, Enter: proceed, l: listen, r: replay });

  // per-syllable marks
  const marks: { ok: boolean | null; tag: string }[] = syls.map(() => ({ ok: null, tag: '' }));
  if (result?.tones) {
    result.tones.syllables.forEach((s, i) => { if (marks[i]) marks[i] = { ok: s.ok, tag: s.ok ? '✓' : s.detected ? TONE_TAG[s.detected] : '?' }; });
  } else if (result?.score) {
    let i = 0;
    for (const w of result.score.words) {
      for (let k = 0; k < [...w.text].length; k++) {
        if (i >= marks.length) break;
        const ok = w.error === 'None' && w.accuracy >= 60;
        marks[i++] = { ok, tag: ok ? '✓' : w.error === 'Omission' ? 'missed' : 'unclear' };
      }
    }
  }
  const firstBad = result?.tones?.syllables.findIndex((s) => !s.ok) ?? -1;
  const bad = firstBad >= 0 ? result!.tones!.syllables[firstBad] : null;

  let scoreArea;
  if (phase === 'done' && result) {
    if (result.score) {
      const n = Math.round(result.score.pron);
      const okCount = marks.filter((m) => m.ok).length;
      scoreArea = (
        <div className="score fade-in" role="status">
          <div className="numb">{n}</div>
          <div className="lab"><b>{verdict(n)}</b><small>{result.tones ? `${okCount} of ${syls.length} tones right` : `${okCount} of ${syls.length} sounds clear`}</small></div>
        </div>
      );
    } else {
      scoreArea = (
        <div className="score fade-in" role="status">
          <div className="lab">
            <b>{result.scoreError ?? (noAi ? 'No score: Talk & Speaking are off for your account' : !settings.token ? 'Scores need an account' : 'Scores need the speech key')}</b>
            <small>{result.tones ? `${result.tones.syllables.filter((s) => s.ok).length} of ${syls.length} tones right · ` : ''}Tap Replay to hear yourself.</small>
          </div>
        </div>
      );
    }
  } else {
    scoreArea = (
      <div className="score" aria-live="polite">
        <div className="lab">
          <b className={phase === 'rec' ? '' : 'muted'} style={{ fontWeight: phase === 'rec' ? 600 : 500 }}>
            {phase === 'rec' ? 'Listening… tap to stop' : phase === 'busy' ? 'Checking…' : 'Tap the mic and read it aloud'}
          </b>
          <small>{msg ?? (speechReady || api.loading ? `Up to 15 seconds${keyNote}.`
            : ownSpeech && pending ? 'Your own key works once the admin approves your account. You can still record and listen.'
            : noAi ? `${AI_OFF} You can still record and listen.`
            : !settings.token ? 'Scores need an account (log in from Settings). You can still record and listen.'
            : 'Scores need the speech key. You can still record and listen.')}</small>
        </div>
      </div>
    );
  }

  return (
    <div className="card">
      <div className="stage fade-in">
        <div className="speak-sent">
          <div className="s">
            {tokens.map((tk, i) => tk.syl
              ? <Ruby key={i} text={tk.t} syl={tk.syl} tones={tk.tones} wordId={tk.w} support="full" />
              : <span key={i}>{tk.t}</span>)}
          </div>
          <div className="tr">{fromSentence ? card.sentence!.en : card.word.meanings.join('; ')}</div>
          {sentenceHint && <div className="tr zh" style={{ marginTop: 6 }}><HanziText text={sentenceHint.hanzi} /></div>}
        </div>
        {scoreArea}
        {(result?.tones || result?.score) && (
          <div className="syl" aria-label="Syllables">
            {syls.map((s, i) => (
              <div key={i} className={`sy${marks[i]?.ok === false ? ' bad' : ''}`}>
                <div className="c">{s.c}</div>
                <div className="p"><Pinyin syl={[s.syl]} tones={[s.tone]} /></div>
                <div className="okm">{marks[i]?.tag}</div>
              </div>
            ))}
          </div>
        )}
        {bad && (
          <div className="tipbox fade-in">
            <svg width="86" height="56" viewBox="0 0 86 56" aria-hidden="true">
              <path d={IDEAL[bad.expected] ?? IDEAL[5]} stroke="var(--ink3)" strokeWidth="2" strokeDasharray="4 4" fill="none" strokeLinecap="round" />
              {bad.contour.length > 1 && (
                <polyline fill="none" stroke="var(--bad)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"
                  points={bad.contour.map((v, i) => `${8 + (70 * i) / (bad.contour.length - 1)},${Math.max(4, Math.min(52, 28 - v * 3.5))}`).join(' ')} />
              )}
            </svg>
            <div><b className="zh">{syls[firstBad].c} {syls[firstBad].syl}</b> {bad.detected ? TONE_DID[bad.detected] : 'was hard to hear'}. {TONE_TIP[bad.expected] ?? ''}<span>Dashed = target</span></div>
          </div>
        )}
      </div>
      <div className="mic-row">
        <button type="button" className="side press" onClick={result ? replay : listen} disabled={phase === 'rec' || phase === 'busy'}
          aria-label={result ? 'Replay your recording (R)' : 'Listen to the model (L)'}>
          {result ? 'Replay' : 'Listen'}
        </button>
        <button type="button" className={`mic press${phase === 'rec' ? ' rec' : ''}${phase === 'busy' ? ' busy' : ''}`}
          aria-label={phase === 'rec' ? 'Stop recording' : 'Record'} aria-pressed={phase === 'rec'} onClick={mic} disabled={phase === 'busy'}>
          <span className="ring" style={{ ['--lvl' as string]: String(1 + Math.min(0.35, level * 0.6)) }} />
          <Icon name={phase === 'rec' ? 'stop' : 'mic'} size={28} stroke={2} />
        </button>
        <button type="button" className={`side press${phase === 'done' ? ' go' : ''}`} onClick={proceed} disabled={phase === 'rec' || phase === 'busy'}>
          {next ? (phase === 'done' ? 'Next' : 'Skip') : 'Done'}
        </button>
      </div>
    </div>
  );
}
