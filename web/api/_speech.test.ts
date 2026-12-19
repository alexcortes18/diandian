import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeWavBytes } from '../src/voice/wav';
import { DEFAULT_SPEECH_SECONDS, handleSpeech, mapScore, parseWav, SPEECH_PER_DAY, speechSecondsFromEnv, speechSecondsKeys, type SpeechDeps } from './speech';
import { MemoryStore } from './_store';
import { errorCode, makeUser, req } from './_testutil';

const NOW = Date.UTC(2026, 11, 18, 12);
const wav = (seconds: number, rate = 16000) => encodeWavBytes(new Float32Array(Math.round(seconds * rate)).fill(0.1), rate);

const AZURE_SCORE = {
  RecognitionStatus: 'Success',
  DisplayText: '你好。',
  NBest: [
    {
      Confidence: 0.93,
      Display: '你好。',
      AccuracyScore: 88.4,
      FluencyScore: 91,
      CompletenessScore: 100,
      PronScore: 90.2,
      Words: [
        { Word: '你', AccuracyScore: 95, ErrorType: 'None' },
        { Word: '好', AccuracyScore: 62, ErrorType: 'Mispronunciation' },
      ],
    },
  ],
};

let store: MemoryStore;
/** A signed-in user with Talk & Speaking allowed. */
let TOKEN: string;
beforeEach(async () => {
  store = new MemoryStore(() => NOW);
  TOKEN = (await makeUser(store, { ai: true, now: NOW })).token;
});

function deps(over: Partial<SpeechDeps> = {}): SpeechDeps & { fetch: ReturnType<typeof vi.fn> } {
  const f = vi.fn(async () => Response.json(AZURE_SCORE));
  return { store, config: { key: 'speech-key', region: 'eastasia' }, fetch: f as unknown as typeof fetch, now: NOW, ...over } as SpeechDeps & {
    fetch: ReturnType<typeof vi.fn>;
  };
}
const run = (r: Request, d: SpeechDeps) => handleSpeech(r, d).catch((e: { toResponse(): Response }) => e.toResponse());
const scoreReq = (body: BodyInit = wav(1.2), ref = '你好', token: string | null = TOKEN) =>
  req(`/api/speech?mode=score&ref=${encodeURIComponent(ref)}`, { body, token });

afterEach(() => vi.unstubAllEnvs());

describe('guards', () => {
  it('401 without a session', async () => {
    expect((await run(req('/api/speech?mode=stt', { body: wav(1), token: null }), deps())).status).toBe(401);
  });
  it('403 for an account without Talk & Speaking, before anything else', async () => {
    const plain = await makeUser(store, { now: NOW });
    const d = deps();
    const res = await run(scoreReq(wav(1.2), '你好', plain.token), d);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: 'forbidden', message: 'Talk and Speaking are off for this account' } });
    expect(d.fetch).not.toHaveBeenCalled();
    // even a too-large body gets the 403 first (auth before size)
    expect((await run(scoreReq(new Uint8Array(600_000), '你好', plain.token), d)).status).toBe(403);
  });
  it('the admin always may (ai is implied)', async () => {
    const admin = await makeUser(store, { admin: true, now: NOW });
    expect((await run(scoreReq(wav(1.2), '你好', admin.token), deps())).status).toBe(200);
  });
  it('503 without a store (no session can be checked)', async () => {
    expect((await run(scoreReq(), deps({ store: null }))).status).toBe(503);
  });
  it('413 over the body limit and over 15 s', async () => {
    expect((await run(scoreReq(new Uint8Array(600_000)), deps())).status).toBe(413);
    const long = encodeWavBytes(new Float32Array(16000 * 15.5), 16000); // 496 KB, under the byte limit
    expect((await run(scoreReq(long), deps())).status).toBe(413);
  });
  it('503 without the speech key', async () => {
    const res = await run(scoreReq(), deps({ config: null }));
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe('not-configured');
  });
  it('400 for 44.1 kHz audio or a missing ref', async () => {
    expect((await run(scoreReq(wav(1, 44100)), deps())).status).toBe(400);
    expect((await run(req('/api/speech?mode=score', { body: wav(1), token: TOKEN }), deps())).status).toBe(400);
  });
  it(`429 after ${SPEECH_PER_DAY} calls a day`, async () => {
    const d = deps();
    for (let i = 0; i < SPEECH_PER_DAY; i++) {
      // spread over minutes so the per-minute limit doesn't trigger first
      const res = await run(scoreReq(), { ...d, now: NOW + Math.floor(i / 20) * 60_000 });
      expect(res.status).toBe(200);
    }
    const res = await run(scoreReq(), { ...d, now: NOW + 20 * 60_000 });
    expect(res.status).toBe(429);
  });
});

describe('Azure request', () => {
  it('sends zh-TW, the WAV content type, and the Pronunciation-Assessment JSON', async () => {
    const d = deps();
    const body = wav(1.2);
    await run(scoreReq(body, '你好'), d);
    expect(d.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = d.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://eastasia.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=zh-TW&format=detailed');
    const h = init.headers as Record<string, string>;
    expect(h['Ocp-Apim-Subscription-Key']).toBe('speech-key');
    expect(h['Content-Type']).toBe('audio/wav; codecs=audio/pcm; samplerate=16000');
    expect(h.Accept).toBe('application/json');
    const pa = JSON.parse(Buffer.from(h['Pronunciation-Assessment'], 'base64').toString('utf8'));
    expect(pa).toEqual({ ReferenceText: '你好', GradingSystem: 'HundredMark', Granularity: 'Word', Dimension: 'Comprehensive', EnableMiscue: 'True' });
    expect((init.body as Uint8Array).byteLength).toBe(body.byteLength);
  });
  it('stt mode sends no assessment header and maps the text', async () => {
    const d = deps();
    const res = await run(req('/api/speech?mode=stt', { body: wav(1), token: TOKEN }), d);
    const h = (d.fetch.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>;
    expect(h['Pronunciation-Assessment']).toBeUndefined();
    expect(await res.json()).toEqual({ mode: 'stt', text: '你好。', confidence: 0.93 });
  });
});

describe('response mapping', () => {
  it('maps NBest-level scores and words', async () => {
    const res = await run(scoreReq(), deps());
    expect(await res.json()).toEqual({
      mode: 'score',
      recognized: '你好。',
      accuracy: 88.4,
      fluency: 91,
      completeness: 100,
      pron: 90.2,
      words: [
        { text: '你', accuracy: 95, error: 'None' },
        { text: '好', accuracy: 62, error: 'Mispronunciation' },
      ],
    });
  });
  it('maps the nested PronunciationAssessment shape too', () => {
    const s = mapScore({
      RecognitionStatus: 'Success',
      NBest: [{ Display: '好', PronunciationAssessment: { AccuracyScore: 70, FluencyScore: 80, CompletenessScore: 50, PronScore: 66 }, Words: [{ Word: '好', PronunciationAssessment: { AccuracyScore: 70, ErrorType: 'Omission' } }] }],
    });
    expect(s).toMatchObject({ recognized: '好', accuracy: 70, pron: 66, words: [{ text: '好', accuracy: 70, error: 'Omission' }] });
  });
  it('silence → zero scores, empty text', () => {
    expect(mapScore({ RecognitionStatus: 'InitialSilenceTimeout' })).toMatchObject({ recognized: '', accuracy: 0, pron: 0, words: [] });
  });
});

describe('retry', () => {
  it('retries exactly once on 500, then 502', async () => {
    const d = deps();
    d.fetch.mockImplementation(async () => new Response('x', { status: 500 }));
    const res = await run(scoreReq(), d);
    expect(res.status).toBe(502);
    expect(d.fetch).toHaveBeenCalledTimes(2);
  });
  it('a 429 then success returns the result', async () => {
    const d = deps();
    d.fetch.mockResolvedValueOnce(new Response('x', { status: 429 }));
    expect((await run(scoreReq(), d)).status).toBe(200);
    expect(d.fetch).toHaveBeenCalledTimes(2);
  });
  it('does not retry a 401 (bad key)', async () => {
    const d = deps();
    d.fetch.mockImplementation(async () => new Response('x', { status: 401 }));
    const res = await run(scoreReq(), d);
    expect(res.status).toBe(502);
    expect(d.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(await res.json())).not.toContain('speech-key');
  });
});

it('parseWav reads our own encoder output', () => {
  expect(parseWav(wav(2))).toMatchObject({ sampleRate: 16000, channels: 1, bits: 16, seconds: 2 });
  expect(parseWav(new Uint8Array(100))).toBeNull();
});

describe('audio-seconds limits', () => {
  it('reads env overrides; garbage falls back to the defaults', () => {
    expect(speechSecondsFromEnv({} as never)).toEqual(DEFAULT_SPEECH_SECONDS);
    expect(DEFAULT_SPEECH_SECONDS).toEqual({ day: 1200, month: 16200 });
    expect(speechSecondsFromEnv({ SPEECH_DAY_SECONDS: '60', SPEECH_MONTH_SECONDS: '3600' } as never)).toEqual({ day: 60, month: 3600 });
    expect(speechSecondsFromEnv({ SPEECH_DAY_SECONDS: 'abc', SPEECH_MONTH_SECONDS: '-1' } as never)).toEqual(DEFAULT_SPEECH_SECONDS);
    expect(speechSecondsFromEnv({ SPEECH_DAY_SECONDS: 'Infinity' } as never).day).toBe(1200);
  });

  it('429 once the day’s audio seconds are used (counted from the WAV length, rounded up)', async () => {
    const d = deps({ seconds: { day: 10, month: 100 } });
    for (let i = 0; i < 5; i++) expect((await run(scoreReq(wav(1.2)), { ...d, now: NOW + i * 60_000 })).status).toBe(200); // 5 × 2 s
    const res = await run(scoreReq(wav(1.2)), { ...d, now: NOW + 6 * 60_000 });
    expect(res.status).toBe(429);
    expect(await errorCode(res)).toBe('limit');
    expect(d.fetch).toHaveBeenCalledTimes(5);
    // the refused request took nothing: a 1 s clip on a fresh minute still fails only on seconds
    expect(await d.store!.getNumber(speechSecondsKeys(NOW).day)).toBe(10);
  });

  it('429 once the month’s audio seconds are used (across days)', async () => {
    const d = deps({ seconds: { day: 100, month: 4 } });
    expect((await run(scoreReq(wav(2)), d)).status).toBe(200);
    expect((await run(scoreReq(wav(2)), { ...d, now: NOW + 86_400_000 })).status).toBe(200);
    expect((await run(scoreReq(wav(1)), { ...d, now: NOW + 2 * 86_400_000 })).status).toBe(429);
    expect(await d.store!.getNumber(speechSecondsKeys(NOW + 2 * 86_400_000).day)).toBe(0); // day seconds given back
  });

  it('a retried attempt counts as a call and as audio seconds', async () => {
    const d = deps();
    d.fetch.mockImplementation(async () => new Response('x', { status: 503 }));
    expect((await run(scoreReq(wav(1.2)), d)).status).toBe(502);
    expect(await d.store!.getNumber(speechSecondsKeys(NOW).day)).toBe(4);
    expect(await d.store!.getNumber(`rl:speech:min:${Math.floor(NOW / 60_000)}`)).toBe(2);
  });

  it('no retry when the retry would pass a limit (502, upstream called once)', async () => {
    const d = deps({ seconds: { day: 2, month: 100 } });
    d.fetch.mockImplementation(async () => new Response('x', { status: 503 }));
    const res = await run(scoreReq(wav(1.2)), d);
    expect(res.status).toBe(502);
    expect(d.fetch).toHaveBeenCalledTimes(1);
  });
});
