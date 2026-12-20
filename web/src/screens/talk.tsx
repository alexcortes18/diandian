// 06 Talk: scenario list, and the chat (soft AI bubbles with Fading Ruby + peek, indigo learner bubbles,
// one gentle correction line). Replies are read with the device voice; the mic transcribes with /api/speech.
// §14 With an own Anthropic key (Settings → My keys) Talk uses it ("Your key"): no admin switch, no app budget; the mic
// uses an own Azure key the same way. Without one, the app's key ("App's key") and its rules apply.
import { useEffect, useRef, useState } from 'react';
import { SCENARIOS } from '../../api/_scenarios';
import { OWN_TALK_MODEL_NAME } from '../../api/_keyshape';
import type { ApiError, Recording, Scenario, Settings, TalkResponse } from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';
import { Pill } from '../ui/components';
import { useEngine, useSettings } from '../ui/engine-context';
import { Icon } from '../ui/icons';
import { goBack, navigate } from '../ui/router';
import { Ruby, useTokenizer } from '../ui/ruby';
import { endSession } from '../ui/auth';
import { useMyKeys } from '../ui/my-keys';
import { AI_OFF, aiOff, useApiStatus, type ApiStatus } from '../ui/status';
import { canRecord, speakText, startRecording, stopAudio, talk, transcribe } from '../ui/voice';
import './account.css';

export function TalkScreen({ scenario }: { scenario?: string }) {
  const sc = scenario ? SCENARIOS.find((s) => s.key === scenario) : undefined;
  return sc ? <Chat scenario={sc} /> : <ScenarioList />;
}

/** §14 The account (fresh from the status when known) waits for the admin's approval. */
function isPending(s: Settings, api: ApiStatus): boolean {
  const acc = (api.result?.ok ? api.result.data.account : null) ?? s.account;
  return !!s.token && acc?.status === 'pending';
}

/** §14 Errors from a request made with an own key: the server's words (they never contain the key). */
const OWN_KEY_CODES: ApiError['error']['code'][] = ['key-rejected', 'upstream', 'pending', 'not-configured', 'bad-request'];

function blocker(s: Settings, api: ApiStatus, ownKey: boolean): string | null {
  if (!s.aiEnabled) return 'AI is off. Turn on AI conversation in Settings to talk.';
  if (!s.token) return 'Talk needs an account. Log in from Settings.';
  if (ownKey) {
    // Your own key: the admin's switch, the app's key and its budget don't matter.
    if (isPending(s, api)) return 'Your account is waiting for approval. Your own key works once the admin approves it.';
    const r = api.result;
    if (r && !r.ok && r.status === 401) return 'Your session ended. Log in again.';
    if (r?.ok && r.data.configured.ownKeys === false) return "This server doesn't accept own keys right now. Remove yours in Settings → My keys to use the app's.";
    return null;
  }
  if (aiOff(s, api)) return AI_OFF;
  if (api.loading) return null;
  const r = api.result;
  if (r && !r.ok && r.status === 401) return 'Your session ended. Log in again.';
  if (r && !r.ok && r.status === 403) return AI_OFF;
  if (r?.ok && !r.data.configured.talk) return NO_APP_KEY;
  if (r?.ok && r.data.budget?.blocked) return BUDGET_USED;
  return null;
}

const NO_APP_KEY = 'Talk needs the AI key. It is not set up on the server yet.';
const BUDGET_USED = "This month's AI budget is used up. Talk is back next month.";
/** Blockers that only concern the app's key: an own key gets around them. */
const APP_KEY_BLOCKERS = [AI_OFF, NO_APP_KEY, BUDGET_USED];

/** "Your key · you pay Anthropic" / "App's key": which key Talk uses on this device. */
function KeyLine({ own }: { own: boolean }) {
  return (
    <div className="key-line">
      <span className={`key-chip${own ? ' own' : ''}`}><Icon name="key" size={13} stroke={2.2} />{own ? 'Your key' : "App's key"}</span>
      <span>{own ? `${OWN_TALK_MODEL_NAME} with your Anthropic key · you pay Anthropic directly` : 'Your own key can be added in Settings → My keys'}</span>
    </div>
  );
}

function ScenarioList() {
  const s = useSettings();
  const api = useApiStatus(s.token);
  const own = !!useMyKeys(s.account?.id).anthropic;
  const block = blocker(s, api, own);
  const offline = api.result && !api.result.ok && api.result.status === 0;
  // the app's key can't be used here (switched off for the account, not set up, budget used up): point to My keys
  const appBlocked = !own && !!block && APP_KEY_BLOCKERS.includes(block);
  return (
    <div className="page">
      <header className="page-head" style={{ marginBottom: 6 }}><h1 className="h1">Talk</h1></header>
      <div className="known-line">Short role-plays. Replies stay at your level, in Taiwan Mandarin.</div>
      {s.token && <KeyLine own={own} />}
      {block && <div className="notice" role="status">{block}</div>}
      {appBlocked && (
        <div className="notice">Or use your own Anthropic key: <button type="button" className="text-btn accent press" style={{ padding: 0 }} onClick={() => navigate('#/settings')}>Settings → My keys</button></div>
      )}
      {!block && offline && <div className="notice" role="status">You're offline. Talk needs a connection.</div>}
      {!block && !own && api.result?.ok && api.result.data.budget?.warn && (
        <div className="notice">Over 80% of this month's AI budget is used (${api.result.data.budget.spentUsd.toFixed(2)} of ${api.result.data.budget.capUsd.toFixed(2)}).</div>
      )}
      <div className="sec-label">Scenarios</div>
      <div className="scen-grid">
        {SCENARIOS.map((sc) => (
          <button key={sc.key} type="button" className="sc press" onClick={() => navigate(`#/talk/${sc.key}`)}>
            <b>{sc.titleZh}</b><small>{sc.title}</small>
            <div className="goal">{sc.goal}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

interface Msg { role: 'user' | 'assistant'; text: string; fix?: TalkResponse['correction'] }

function Chat({ scenario }: { scenario: Scenario }) {
  const s = useSettings();
  const api = useApiStatus(s.token);
  const keys = useMyKeys(s.account?.id);
  const own = keys.anthropic;
  const tokenize = useTokenizer();
  const [msgs, setMsgs] = useState<Msg[]>([{ role: 'assistant', text: scenario.opening }]);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [left, setLeft] = useState(40);
  const [rec, setRec] = useState<'idle' | 'rec' | 'busy'>('idle');
  const [showWords, setShowWords] = useState(false);
  const recording = useRef<Recording | null>(null);
  // ≤ 32 chars of [A-Za-z0-9_-] (also used for the 'talk' log event)
  const chatId = useRef(`${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
  const engine = useEngine();
  const started = useRef(Date.now());
  const learnerSent = useRef(0);
  const recorded = useRef(false);
  // A chat with 3 answered learner messages completes today's Talk step. Recorded right away (not on leaving),
  // so it isn't lost if iOS closes the app mid-chat.
  const recordIfDone = () => {
    if (recorded.current || learnerSent.current < 3) return;
    recorded.current = true;
    void engine.recordTalk({ chatId: chatId.current, scenario: scenario.key, messages: learnerSent.current, ms: Date.now() - started.current }).catch(() => undefined);
  };
  const list = useRef<HTMLDivElement>(null);
  const block = blocker(s, api, !!own);

  useEffect(() => { list.current?.scrollTo({ top: list.current.scrollHeight, behavior: 'smooth' }); }, [msgs.length, sending, err]);
  useEffect(() => () => {
    recording.current?.cancel();
    stopAudio();
  }, []);

  const send = async (raw = text) => {
    const t = raw.trim();
    if (!t || sending || block) return;
    setErr(null);
    setText('');
    const history: Msg[] = [...msgs, { role: 'user', text: t }];
    setMsgs(history);
    setSending(true);
    const r = await talk({
      chatId: chatId.current, scenario: scenario.key, level: scenario.level, targets: scenario.words.slice(0, 10),
      messages: history.map((m) => ({ role: m.role, text: m.text })),
    }, s.token!, own);
    setSending(false);
    if (r.ok) {
      setMsgs((m) => {
        const out = m.slice();
        out[out.length - 1] = { ...out[out.length - 1], fix: r.data.correction };
        return [...out, { role: 'assistant', text: r.data.reply }];
      });
      setLeft(r.data.left);
      learnerSent.current++;
      recordIfDone();
      void speakText(r.data.reply, s.audioRate);
    } else {
      const c = r.error.code;
      setErr(r.status === 0 ? "You're offline. Your message wasn't sent."
        : own && OWN_KEY_CODES.includes(c) && r.error.message ? `${r.error.message}${c === 'key-rejected' ? ' Settings → My keys' : ''}`
        : c === 'not-configured' ? 'Talk needs the AI key.'
        : c === 'budget-reached' ? "This month's AI budget is used up." : c === 'limit' ? 'Message limit reached. Start a new chat later.'
        : c === 'forbidden' ? AI_OFF : c === 'unauthorized' ? 'Your session ended. Log in again.' : 'The AI could not answer. Try again.');
      if (c === 'unauthorized') void endSession(engine);
      setMsgs((m) => m.slice(0, -1));
      setText(t);
    }
  };

  const mic = async () => {
    if (block || sending) return;
    if (rec === 'rec') {
      const r = recording.current; recording.current = null;
      if (!r) return;
      setRec('busy');
      const out = await r.stop();
      const res = await transcribe(out.wav, s.token!, keys.speech);
      setRec('idle');
      if (res.ok && res.data.text.trim()) setText((t) => (t ? `${t} ${res.data.text}` : res.data.text));
      else setErr(res.ok ? "I didn't catch that. Try again or type."
        : keys.speech && res.status !== 0 && OWN_KEY_CODES.includes(res.error.code) && res.error.message ? res.error.message
        : res.error.code === 'not-configured' ? 'Speaking to Talk needs the speech key. You can type instead.'
        : res.error.code === 'forbidden' ? AI_OFF : "Couldn't transcribe. You can type instead.");
      if (!res.ok && res.status === 401) void endSession(engine);
      return;
    }
    if (!canRecord()) { setErr("Recording isn't available here. You can type."); return; }
    try { stopAudio(); recording.current = await startRecording(); setRec('rec'); setErr(null); } catch { setErr('Allow the microphone to talk.'); }
  };

  const learnerCount = msgs.filter((m) => m.role === 'user').length;
  return (
    <section className="chat-screen" data-peek-context="talk">
      <div className="topbar">
        <button type="button" className="icon-btn press" aria-label="Back" onClick={() => goBack('#/talk')}><Icon name="back" size={22} stroke={2} /></button>
        <div className="chat-head">
          <b>{scenario.titleZh}<span className={`key-chip sm${own ? ' own' : ''}`} title={own ? 'Talk uses your Anthropic key' : "Talk uses the app's key"}>{own ? 'Your key' : "App's key"}</span></b>
          <small>{scenario.title} · {learnerCount ? `${left} messages left` : LEVEL_NAMES[scenario.level]}</small>
        </div>
        <button type="button" className="press" onClick={() => setShowWords((v) => !v)} aria-expanded={showWords}>
          <Pill>{scenario.words.length} words</Pill>
        </button>
      </div>
      {showWords && (
        <div className="notice fade-in" style={{ margin: '0 20px 4px', fontSize: 18, lineHeight: 2 }}>
          {scenario.words.map((w, i) => (
            <span key={w} className="zh">{i > 0 && '　'}{tokenize(w).map((tk, j) => tk.syl ? <Ruby key={j} text={tk.t} syl={tk.syl} tones={tk.tones} wordId={tk.w} /> : <span key={j}>{tk.t}</span>)}</span>
          ))}
          <div style={{ fontSize: 13, lineHeight: 1.4, color: 'var(--ink2)', fontFamily: 'var(--latin)' }}>Goal: {scenario.goal}</div>
        </div>
      )}
      <div className="chat" ref={list} aria-live="polite">
        {msgs.map((m, i) => m.role === 'assistant' ? (
          <div key={i} className="msg ai" lang="zh-Hant-TW">
            {tokenize(m.text).map((tk, j) => tk.syl ? <Ruby key={j} text={tk.t} syl={tk.syl} tones={tk.tones} wordId={tk.w} /> : <span key={j}>{tk.t}</span>)}
          </div>
        ) : (
          <div key={i} style={{ display: 'contents' }}>
            <div className="msg me" lang="zh-Hant-TW">{m.text}</div>
            {m.fix && <div className="fix">More natural: <b>{m.fix.better}</b> (not {m.fix.original}){m.fix.note ? <> · {m.fix.note}</> : null}</div>}
          </div>
        ))}
        {sending && <div className="msg ai pending" aria-label="Waiting for a reply">…</div>}
        {block && <div className="notice" role="status">{block}</div>}
        {err && <div className="chat-note bad" role="alert">{err}</div>}
      </div>
      <form className="composer" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <input className="field" value={text} onChange={(e) => setText(e.target.value)} disabled={!!block}
          placeholder={rec === 'rec' ? 'Listening… tap to stop' : rec === 'busy' ? 'Writing it down…' : 'Type, or tap the mic to talk'}
          aria-label="Your message" lang="zh-Hant-TW" enterKeyHint="send" />
        {text.trim()
          ? <button type="submit" className="micb press" aria-label="Send" disabled={sending || !!block}><Icon name="send" size={22} stroke={2} /></button>
          : <button type="button" className={`micb press${rec === 'rec' ? ' rec' : ''}`} aria-label={rec === 'rec' ? 'Stop recording' : 'Talk'} aria-pressed={rec === 'rec'}
              disabled={!!block || rec === 'busy' || sending} onClick={() => void mic()}>
              <Icon name={rec === 'rec' ? 'stop' : 'mic'} size={22} stroke={2} />
            </button>}
      </form>
    </section>
  );
}
