// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlobUrlCache, play, prefetchAudio, resetAudioForTests, speakText, stopAudio } from './speak';

/* jsdom has no media playback, no blob URLs and no speechSynthesis: fake just enough. */
let played: HTMLMediaElement[] = [];
let playImpl: (el: HTMLMediaElement) => Promise<void> = async () => undefined;
let spoken: string[] = [];
let blobN = 0;
const revoked: string[] = [];

class FakeUtterance {
  lang = '';
  rate = 1;
  voice: unknown = null;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly text: string) {}
}

beforeEach(() => {
  played = [];
  spoken = [];
  playImpl = async () => undefined;
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    played.push(this);
    return playImpl(this);
  });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
  vi.stubGlobal('speechSynthesis', {
    getVoices: () => [{ name: 'Meijia', lang: 'zh-TW', localService: true }],
    speak: (u: FakeUtterance) => {
      spoken.push(u.text);
      queueMicrotask(() => u.onend?.());
    },
    cancel: () => undefined,
    addEventListener: () => undefined,
  });
  URL.createObjectURL = () => `blob:test/${++blobN}`;
  URL.revokeObjectURL = (u: string) => void revoked.push(u);
  resetAudioForTests();
  spoken = [];
});
afterEach(() => {
  resetAudioForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const audioOk = () => vi.fn(async (_u: RequestInfo | URL, _i?: RequestInit) => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mp4' } }));
/** Lets the fetch → blob → play chain run. */
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('BlobUrlCache', () => {
  it('evicts the least recently used entry and revokes its URL', () => {
    const gone: string[] = [];
    const c = new BlobUrlCache(2, (u) => gone.push(u));
    c.set('a', 'blob:a');
    c.set('b', 'blob:b');
    expect(c.get('a')).toBe('blob:a'); // a is now the most recent
    c.set('c', 'blob:c');
    expect(gone).toEqual(['blob:b']);
    expect(c.has('b')).toBe(false);
    expect(c.size).toBe(2);
    c.set('a', 'blob:a2'); // replacing revokes the old URL
    expect(gone).toEqual(['blob:b', 'blob:a']);
    c.clear();
    expect(gone).toEqual(['blob:b', 'blob:a', 'blob:c', 'blob:a2']);
  });
});

describe('play', () => {
  it('fetches the whole file (no Range header) and plays it from a blob URL on one shared element', async () => {
    const f = audioOk();
    vi.stubGlobal('fetch', f);
    const done = play('/content/audio/w/w00001.m4a', { rate: 0.8 });
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('/content/audio/w/w00001.m4a');
    expect(new Headers(init?.headers).has('range')).toBe(false);
    const el = played[0];
    expect(el.src).toMatch(/^blob:test\//);
    expect(el.playbackRate).toBe(0.8);
    el.dispatchEvent(new Event('ended'));
    await done;

    // the second play reuses the element and the cached blob (no second download)
    const p2 = play('/content/audio/w/w00001.m4a');
    await flush();
    expect(f).toHaveBeenCalledTimes(1);
    expect(played[1]).toBe(el);
    expect(el.playbackRate).toBe(1);
    stopAudio();
    await p2;
  });

  it('falls back to the device voice when src is null', async () => {
    const f = audioOk();
    vi.stubGlobal('fetch', f);
    await play(null, { fallbackText: '你好' });
    expect(spoken).toEqual(['你好']);
    expect(f).not.toHaveBeenCalled();
  });

  it('falls back to the device voice when the fetch fails (offline, not cached) or 404s', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('offline'))));
    await play('/content/audio/w/w00002.m4a', { fallbackText: '謝謝' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 404 })));
    await play('/content/audio/w/w00003.m4a', { fallbackText: '再見' });
    expect(spoken).toEqual(['謝謝', '再見']);
    expect(played).toHaveLength(0);
  });

  it('falls back when the element refuses to play', async () => {
    vi.stubGlobal('fetch', audioOk());
    playImpl = async () => Promise.reject(new DOMException('no', 'NotAllowedError'));
    await play('/content/audio/w/w00004.m4a', { fallbackText: '好' });
    expect(spoken).toEqual(['好']);
  });

  it('stopAudio while loading resolves the promise and plays nothing', async () => {
    vi.stubGlobal('fetch', audioOk());
    const p = play('/content/audio/w/w00005.m4a');
    stopAudio();
    await p;
    await flush();
    expect(played).toHaveLength(0);
  });

  it('keeps at most 12 blob URLs, revoking the oldest', async () => {
    vi.stubGlobal('fetch', audioOk());
    revoked.length = 0;
    for (let i = 0; i < 14; i++) {
      const p = play(`/content/audio/w/x${i}.m4a`);
      await flush();
      stopAudio();
      await p;
    }
    expect(revoked).toHaveLength(2);
  });
});

describe('gesture unlock', () => {
  it('the first tap plays a silent clip on the shared element and primes speechSynthesis', async () => {
    vi.stubGlobal('fetch', audioOk());
    document.dispatchEvent(new Event('pointerdown'));
    expect(played).toHaveLength(1);
    expect(played[0].src).toMatch(/^data:audio\/wav;base64,/);
    expect(spoken).toEqual(['']);
    await flush();
    // later plays (after an await, outside any gesture) use that same element
    const p = play('/content/audio/w/w00006.m4a');
    await flush();
    expect(played[1]).toBe(played[0]);
    stopAudio();
    await p;
    // unlocked: more gestures do nothing
    document.dispatchEvent(new Event('touchend'));
    expect(played).toHaveLength(2);
    expect(spoken).toEqual(['']);
  });

  it('keeps listening when a gesture is not accepted (e.g. pointerdown on iOS)', async () => {
    playImpl = async () => Promise.reject(new DOMException('no', 'NotAllowedError'));
    document.dispatchEvent(new Event('pointerdown'));
    await flush();
    playImpl = async () => undefined;
    document.dispatchEvent(new Event('touchend'));
    await flush();
    expect(played).toHaveLength(2);
    document.dispatchEvent(new Event('click'));
    expect(played).toHaveLength(2);
  });
});

describe('prefetchAudio', () => {
  it('fetches each URL once, at most 4 at a time, and ignores errors', async () => {
    let active = 0;
    let peak = 0;
    const f = vi.fn(async (u: RequestInfo | URL) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
      if (String(u).includes('bad')) throw new TypeError('offline');
      return new Response(new Uint8Array([1]), { status: 200 });
    });
    vi.stubGlobal('fetch', f);
    const urls = Array.from({ length: 10 }, (_, i) => `/content/audio/w/p${i}.m4a`);
    await prefetchAudio([...urls, urls[0], '/content/audio/bad.m4a', '']);
    expect(f).toHaveBeenCalledTimes(11);
    expect(peak).toBeLessThanOrEqual(4);
    for (const c of f.mock.calls) expect((c as unknown[])[1]).toBeUndefined(); // plain GET
  });
});

describe('speakText', () => {
  it('speaks with the zh-TW voice and resolves at the end', async () => {
    await speakText('台灣', 0.8);
    expect(spoken).toEqual(['台灣']);
  });
});
