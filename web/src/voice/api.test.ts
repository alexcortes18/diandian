import { afterEach, describe, expect, it, vi } from 'vitest';
import { getStatus, scoreSpeech, talk } from './api';
import { pickVoice } from './speak';
import { checkTones } from './tones';

afterEach(() => vi.unstubAllGlobals());

describe('api client', () => {
  it('returns data and sends the access code', async () => {
    const f = vi.fn(async () => Response.json({ ok: true, version: 'x', configured: { sync: true, speech: false, talk: false }, budget: null }));
    vi.stubGlobal('fetch', f);
    const r = await getStatus('abc');
    expect(r.ok).toBe(true);
    const init = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)['X-Access-Code']).toBe('abc');
  });
  it('passes the server ApiError through', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { code: 'budget-reached', message: 'cap' } }, { status: 402 })));
    const r = await talk({ chatId: 'c', scenario: 's', level: 0, targets: [], messages: [] }, 'abc');
    expect(r).toEqual({ ok: false, status: 402, error: { code: 'budget-reached', message: 'cap' } });
  });
  it('maps a non-JSON error by status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 503 })));
    const r = await getStatus('abc');
    expect(r).toMatchObject({ ok: false, status: 503, error: { code: 'not-configured' } });
  });
  it('network failure → status 0, never throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    const r = await scoreSpeech(new Blob([]), '你好', 'abc');
    expect(r).toMatchObject({ ok: false, status: 0, error: { code: 'upstream' } });
  });
  it('offline → status 0 without calling fetch', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    vi.stubGlobal('navigator', { onLine: false });
    const r = await getStatus('abc');
    expect(r).toMatchObject({ ok: false, status: 0 });
    expect(f).not.toHaveBeenCalled();
  });
  it('sends the reference text URL-encoded', async () => {
    const f = vi.fn(async () => Response.json({ mode: 'score' }));
    vi.stubGlobal('fetch', f);
    await scoreSpeech(new Blob([]), '你好 嗎', 'abc');
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe('/api/speech?mode=score&ref=%E4%BD%A0%E5%A5%BD+%E5%97%8E');
  });
});

describe('voice picking', () => {
  const v = (name: string, lang: string, localService = true) => ({ name, lang, localService }) as SpeechSynthesisVoice;
  it('prefers Meijia, then any zh-TW, then other Chinese', () => {
    expect(pickVoice([v('Tingting', 'zh-CN'), v('Meijia', 'zh-TW')])?.name).toBe('Meijia');
    expect(pickVoice([v('Tingting', 'zh-CN'), v('Google 國語（臺灣）', 'zh_TW', false)])?.name).toBe('Google 國語（臺灣）');
    expect(pickVoice([v('Sinji', 'zh-HK'), v('Tingting', 'zh-CN')])?.name).toBe('Sinji');
    expect(pickVoice([v('Samantha', 'en-US')])).toBeNull();
  });
});

it('tones stub returns null in Wave 1', () => {
  expect(checkTones(new Float32Array(16000), 16000, [3, 3])).toBeNull();
});
