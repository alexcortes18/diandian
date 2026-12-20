// POST /api/speech?mode=score&ref=…  → SpeechScore (Azure pronunciation assessment)
// POST /api/speech?mode=stt          → SpeechText
// Body: WAV, 16 kHz mono 16-bit PCM, ≤ 15 s. Azure Speech short-audio REST, language zh-TW.
// Needs a session (`Authorization: Bearer`, 401) of an account with `ai` (403, CONTRACTS §12).
// Limits per upstream attempt (a retry counts too), global for all users: ≤ 20 calls/min,
// ≤ 300 calls/day, and audio seconds from the WAV length ≤ SPEECH_DAY_SECONDS (20 min) /
// SPEECH_MONTH_SECONDS (4.5 h) → 429.
// §14 Own key (`X-User-Speech-Key` + `X-User-Speech-Region`): the learner's Azure key and region for this one request.
// Needs an ACTIVE account but not `ai`; the app's speech key, call limits and audio minutes don't apply and are never
// touched; per-user call limits instead. `?mode=test` checks the key with a free token request. Never stored or logged.
import type { KeyTestResponse, SpeechScore, SpeechText } from '../src/engine/types.js';
import { speechConfig, type SpeechConfig } from './_config.js';
import { BODY_LIMITS, HttpError, handle, ok, readBodyLimited, utcDay, utcMonth, windowRules } from './_guard.js';
import {
  admitOrThrow, keyTestRules, OWN_KEYS_OFF, ownKeysEnabled, ownSpeechRules, readOwnSpeechKey, requireActiveForOwnKey, speechKeyError,
  type OwnSpeechKey,
} from './_ownkeys.js';
import { retryOnce, UpstreamStatusError } from './_retry.js';
import { getStore, type Store } from './_store.js';
import { AI_OFF_MESSAGE, requireUser, type SignedIn } from './_users.js';

export const MAX_SECONDS = 15;
export const SPEECH_PER_DAY = 300;
export const SPEECH_PER_MIN = 20;
const TIMEOUT_MS = 10_000;

/**
 * Audio-seconds ceilings (Azure bills speech by audio length). Defaults: 20 min a day, 4.5 h a
 * month (inside the free F0 tier's 5 h). Env: SPEECH_DAY_SECONDS, SPEECH_MONTH_SECONDS.
 */
export interface SpeechSecondsLimits {
  day: number;
  month: number;
}
export const DEFAULT_SPEECH_SECONDS: SpeechSecondsLimits = { day: 20 * 60, month: 4.5 * 3600 };

export function speechSecondsFromEnv(env: NodeJS.ProcessEnv = process.env): SpeechSecondsLimits {
  // Invalid, negative or infinite → the default (never "unlimited").
  const read = (raw: string | undefined, dflt: number) => {
    const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
  };
  return {
    day: read(env.SPEECH_DAY_SECONDS, DEFAULT_SPEECH_SECONDS.day),
    month: read(env.SPEECH_MONTH_SECONDS, DEFAULT_SPEECH_SECONDS.month),
  };
}
export const speechSecondsKeys = (now: number) => ({
  day: `speech:sec:day:${utcDay(now)}`,
  month: `speech:sec:month:${utcMonth(now)}`,
});

/**
 * Admits ONE upstream attempt (the first try and the retry each count): one call against the
 * per-minute/per-day call limits and the clip's length (rounded up to whole seconds) against the
 * daily and monthly audio-seconds limits. All or nothing: a refusal gives back what it took.
 */
async function admitAttempt(store: Store, now: number, seconds: number, limits: SpeechSecondsLimits): Promise<void> {
  const rules = windowRules('speech', now, SPEECH_PER_MIN, SPEECH_PER_DAY);
  const failed = await store.admit(rules);
  if (failed !== null) throw new HttpError('limit', rules[failed].message);
  const secs = Math.max(1, Math.ceil(seconds));
  const keys = speechSecondsKeys(now);
  const undo = async (taken: { key: string; ttl: number }[]) => {
    for (const r of rules) await store.add(r.key, -1, r.ttlSec).catch(() => undefined);
    for (const t of taken) await store.add(t.key, -secs, t.ttl).catch(() => undefined);
  };
  const day = await store.reserve(keys.day, secs, limits.day, 2 * 86_400);
  if (!day.ok) {
    await undo([]);
    throw new HttpError('limit', `Daily speech audio limit (${Math.round(limits.day / 60)} min) reached.`);
  }
  const month = await store.reserve(keys.month, secs, limits.month, 40 * 86_400);
  if (!month.ok) {
    await undo([{ key: keys.day, ttl: 2 * 86_400 }]);
    throw new HttpError('limit', `Monthly speech audio limit (${(limits.month / 3600).toFixed(1)} h) reached.`);
  }
}

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bits: number;
  dataBytes: number;
  seconds: number;
}

/** Reads a RIFF/WAVE header; null when it isn't a PCM WAV. */
export function parseWav(b: Uint8Array): WavInfo | null {
  if (b.byteLength < 44) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let off = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  while (off + 8 <= b.byteLength) {
    const id = tag(off);
    const size = v.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 'fmt ' && body + 16 <= b.byteLength) {
      fmt = { format: v.getUint16(body, true), channels: v.getUint16(body + 2, true), rate: v.getUint32(body + 4, true), bits: v.getUint16(body + 14, true) };
    } else if (id === 'data') {
      if (!fmt || fmt.format !== 1) return null;
      const dataBytes = Math.min(size, b.byteLength - body);
      const bytesPerSec = fmt.rate * fmt.channels * (fmt.bits / 8);
      return { sampleRate: fmt.rate, channels: fmt.channels, bits: fmt.bits, dataBytes, seconds: bytesPerSec ? dataBytes / bytesPerSec : 0 };
    }
    off = body + size + (size % 2);
  }
  return null;
}

export function speechUrl(region: string): string {
  return `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=zh-TW&format=detailed`;
}

/** §14 Azure's token endpoint: free, no audio. A 200 means the key works in that region (the token is thrown away). */
export function tokenUrl(region: string): string {
  return `https://${region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`;
}

export function pronunciationHeader(ref: string): string {
  const params = {
    ReferenceText: ref,
    GradingSystem: 'HundredMark',
    Granularity: 'Word',
    Dimension: 'Comprehensive',
    EnableMiscue: 'True',
  };
  return Buffer.from(JSON.stringify(params), 'utf8').toString('base64');
}

type Num = number | undefined;
interface AzureWord {
  Word?: string;
  AccuracyScore?: Num;
  ErrorType?: string;
  PronunciationAssessment?: { AccuracyScore?: Num; ErrorType?: string };
}
interface AzureNBest {
  Confidence?: Num;
  Display?: string;
  AccuracyScore?: Num;
  FluencyScore?: Num;
  CompletenessScore?: Num;
  PronScore?: Num;
  PronunciationAssessment?: { AccuracyScore?: Num; FluencyScore?: Num; CompletenessScore?: Num; PronScore?: Num };
  Words?: AzureWord[];
}
export interface AzureResult {
  RecognitionStatus?: string;
  DisplayText?: string;
  NBest?: AzureNBest[];
}

const n = (x: Num) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(x * 10) / 10 : 0);
const ERRORS = ['None', 'Omission', 'Insertion', 'Mispronunciation'] as const;

/** Azure detailed result → SpeechScore. Handles scores on NBest[0] or nested under PronunciationAssessment. */
export function mapScore(r: AzureResult): SpeechScore {
  const nb = r.RecognitionStatus === 'Success' ? r.NBest?.[0] : undefined;
  const pa = nb?.PronunciationAssessment ?? nb;
  return {
    mode: 'score',
    recognized: nb ? (r.DisplayText ?? nb.Display ?? '') : '',
    accuracy: n(pa?.AccuracyScore),
    fluency: n(pa?.FluencyScore),
    completeness: n(pa?.CompletenessScore),
    pron: n(pa?.PronScore),
    words: (nb?.Words ?? []).map((w) => {
      const e = w.PronunciationAssessment?.ErrorType ?? w.ErrorType ?? 'None';
      return {
        text: w.Word ?? '',
        accuracy: n(w.PronunciationAssessment?.AccuracyScore ?? w.AccuracyScore),
        error: (ERRORS as readonly string[]).includes(e) ? (e as SpeechScore['words'][number]['error']) : 'None',
      };
    }),
  };
}

export function mapText(r: AzureResult): SpeechText {
  const nb = r.RecognitionStatus === 'Success' ? r.NBest?.[0] : undefined;
  return { mode: 'stt', text: nb ? (r.DisplayText ?? nb.Display ?? '') : '', confidence: nb ? Math.round((nb.Confidence ?? 0) * 1000) / 1000 : 0 };
}

export interface SpeechDeps {
  store: Store | null;
  config: SpeechConfig | null;
  fetch: typeof fetch;
  now: number;
  /** Audio-seconds limits; default from env (SPEECH_DAY_SECONDS / SPEECH_MONTH_SECONDS). */
  seconds?: SpeechSecondsLimits;
  /** §14 OWN_KEYS_ENABLED (default on). */
  ownKeys?: boolean;
}

/** mode, ref and the WAV format (400s), shared by the app's key and an own key. */
function checkAudioRequest(request: Request, info: WavInfo | null): { mode: 'score' | 'stt'; ref: string; info: WavInfo } {
  const url = new URL(request.url);
  const mode = url.searchParams.get('mode');
  const ref = (url.searchParams.get('ref') ?? '').trim();
  if (mode !== 'score' && mode !== 'stt') throw new HttpError('bad-request', 'mode must be score or stt.');
  if (mode === 'score' && (!ref || ref.length > 200)) throw new HttpError('bad-request', 'ref (1–200 characters) is required for mode=score.');
  if (!info || info.sampleRate !== 16000 || info.channels !== 1 || info.bits !== 16) {
    throw new HttpError('bad-request', 'Audio must be WAV, 16 kHz mono 16-bit PCM.');
  }
  if (info.dataBytes < 3200) throw new HttpError('bad-request', 'Audio is shorter than 0.1 s.');
  return { mode, ref, info };
}

function azureHeaders(key: string, mode: 'score' | 'stt', ref: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Ocp-Apim-Subscription-Key': key,
    'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
    Accept: 'application/json',
  };
  if (mode === 'score') headers['Pronunciation-Assessment'] = pronunciationHeader(ref);
  return headers;
}

/** One Azure short-audio call; non-OK HTTP and RecognitionStatus "Error" throw (retryable shapes). */
async function callAzure(deps: SpeechDeps, region: string, headers: Record<string, string>, wav: Uint8Array<ArrayBuffer>): Promise<AzureResult> {
  const res = await deps.fetch(speechUrl(region), { method: 'POST', headers, body: wav, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new UpstreamStatusError(res.status);
  const json = (await res.json()) as AzureResult;
  if (json.RecognitionStatus === 'Error') throw new UpstreamStatusError(500);
  return json;
}

export async function handleSpeech(request: Request, deps: SpeechDeps): Promise<Response> {
  const user = await requireUser(request, deps.store, deps.now);
  // §14 With the learner's own key the request takes its own path; without it, everything below is unchanged.
  const own = readOwnSpeechKey(request);
  if (own) return handleOwnSpeech(request, user, own, deps);
  if (!user.ai) throw new HttpError('forbidden', AI_OFF_MESSAGE);
  const wav = await readBodyLimited(request, BODY_LIMITS.speech);
  const parsed = parseWav(wav);
  if (parsed && parsed.seconds > MAX_SECONDS + 0.05) throw new HttpError('too-large', `Audio over ${MAX_SECONDS} s.`);
  if (!deps.config || !deps.store) throw new HttpError('not-configured', 'Scores need the speech key.');
  const { mode, ref, info } = checkAudioRequest(request, parsed);

  const store = deps.store;
  const limits = deps.seconds ?? speechSecondsFromEnv();
  await admitAttempt(store, deps.now, info.seconds, limits);

  const headers = azureHeaders(deps.config.key, mode, ref);

  let result: AzureResult;
  try {
    result = await retryOnce(async (attempt) => {
      // A retried attempt is another billed call: it must fit the limits too.
      if (attempt > 0) await admitAttempt(store, deps.now, info.seconds, limits);
      return callAzure(deps, deps.config!.region, headers, wav);
    });
  } catch (err) {
    if (err instanceof HttpError) throw new HttpError('upstream', 'Speech service failed; the retry was refused by the usage limits.');
    const status = err instanceof UpstreamStatusError ? ` (HTTP ${err.status})` : '';
    throw new HttpError('upstream', `Speech service failed${status}.`);
  }
  return ok(mode === 'score' ? mapScore(result) : mapText(result));
}

/**
 * §14 The learner's own Azure key. Order: session (done) → rights (403 `pending`; no `ai` needed) → body (413) →
 * configured (503 when OWN_KEYS_ENABLED=false) → 400s → per-user limits (429; each attempt counts, the app's call
 * limits and audio minutes are never touched) → Azure with the learner's key and region. Errors never contain the key.
 */
async function handleOwnSpeech(request: Request, user: SignedIn, own: OwnSpeechKey, deps: SpeechDeps): Promise<Response> {
  requireActiveForOwnKey(user);
  const store = deps.store!; // requireUser answered 503 without a store
  if (new URL(request.url).searchParams.get('mode') === 'test') {
    if (deps.ownKeys === false) throw new HttpError('not-configured', OWN_KEYS_OFF);
    await admitOrThrow(store, keyTestRules(user.id, deps.now));
    try {
      await retryOnce(async () => {
        const res = await deps.fetch(tokenUrl(own.region), {
          method: 'POST',
          headers: { 'Ocp-Apim-Subscription-Key': own.key, 'Content-Length': '0' },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        await res.body?.cancel().catch(() => undefined); // the token itself is never read or kept
        if (!res.ok) throw new UpstreamStatusError(res.status);
      });
    } catch (err) {
      throw speechKeyError(err, own);
    }
    const res: KeyTestResponse = { ok: true, service: 'speech', detail: own.region };
    return ok(res);
  }

  const wav = await readBodyLimited(request, BODY_LIMITS.speech);
  const parsed = parseWav(wav);
  if (parsed && parsed.seconds > MAX_SECONDS + 0.05) throw new HttpError('too-large', `Audio over ${MAX_SECONDS} s.`);
  if (deps.ownKeys === false) throw new HttpError('not-configured', OWN_KEYS_OFF);
  const { mode, ref } = checkAudioRequest(request, parsed);
  const headers = azureHeaders(own.key, mode, ref);
  let result: AzureResult;
  try {
    result = await retryOnce(async () => {
      await admitOrThrow(store, ownSpeechRules(user.id, deps.now)); // every attempt counts
      return callAzure(deps, own.region, headers, wav);
    });
  } catch (err) {
    throw speechKeyError(err, own);
  }
  return ok(mode === 'score' ? mapScore(result) : mapText(result));
}

export function POST(request: Request): Promise<Response> {
  return handle(() => handleSpeech(request, { store: getStore(), config: speechConfig(), fetch, now: Date.now(), ownKeys: ownKeysEnabled() }));
}
