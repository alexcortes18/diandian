// Playback: pack audio (1× / 0.8×), one sound at a time, with a speechSynthesis fallback
// that uses a zh-TW voice (Meijia / 美佳 on Apple devices when available).
//
// Offline: an <audio src="/content/audio/…"> sends Range requests, gets 206 answers, and the
// service worker (CacheFirst, caches 200 only) never stores them. So pack audio is fetched whole
// with a plain fetch() (a 200 the SW caches) and played from a blob URL. A small LRU keeps the
// last few blob URLs and revokes evicted ones.
//
// iPhone (Safari and Home Screen apps): audio may only start inside a user gesture, but play()
// now runs after an await. So ONE shared <audio> element is "unlocked" on the first gesture
// (a silent clip played inside the tap) and reused for every play(); speechSynthesis is primed
// the same way (an empty utterance), so speakText() works after a network wait (Talk replies)
// and for auto-play when a Listening card appears.

/* ───────────── blob URL cache ───────────── */

/** LRU of fetched audio files as blob URLs; evicted URLs are revoked. */
export class BlobUrlCache {
  private map = new Map<string, string>();
  constructor(
    readonly max: number,
    private revoke: (url: string) => void = (u) => URL.revokeObjectURL(u),
  ) {}
  get size(): number {
    return this.map.size;
  }
  has(src: string): boolean {
    return this.map.has(src);
  }
  /** The blob URL for `src` (and marks it most recently used). */
  get(src: string): string | undefined {
    const url = this.map.get(src);
    if (url !== undefined) {
      this.map.delete(src);
      this.map.set(src, url);
    }
    return url;
  }
  set(src: string, url: string): void {
    const old = this.map.get(src);
    if (old !== undefined && old !== url) this.revoke(old);
    this.map.delete(src);
    this.map.set(src, url);
    while (this.map.size > this.max) {
      const [k, v] = this.map.entries().next().value as [string, string];
      this.map.delete(k);
      this.revoke(v);
    }
  }
  clear(): void {
    for (const v of this.map.values()) this.revoke(v);
    this.map.clear();
  }
}

export const BLOB_CACHE_SIZE = 12;
let blobs = new BlobUrlCache(BLOB_CACHE_SIZE);
const loading = new Map<string, Promise<string>>();

const MIME: Record<string, string> = { m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg' };

/** Fetches the whole file (plain GET, no Range) and returns a blob URL for it. Throws on failure. */
function blobUrlFor(src: string): Promise<string> {
  const hit = blobs.get(src);
  if (hit) return Promise.resolve(hit);
  let p = loading.get(src);
  if (!p) {
    p = (async () => {
      const res = await fetch(src);
      if (!res.ok) throw new Error(`audio http ${res.status}`);
      let blob = await res.blob();
      if (blob.size === 0) throw new Error('empty audio');
      if (!blob.type) {
        const ext = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(src)?.[1]?.toLowerCase() ?? '';
        if (MIME[ext]) blob = new Blob([blob], { type: MIME[ext] });
      }
      const url = URL.createObjectURL(blob);
      blobs.set(src, url);
      return url;
    })().finally(() => loading.delete(src));
    loading.set(src, p);
  }
  return p;
}

/**
 * Warms the cache for these files (plain fetch, so the service worker stores a 200 and they
 * play offline later). At most 4 at a time; errors are ignored. Never rejects.
 */
export async function prefetchAudio(urls: string[]): Promise<void> {
  if (typeof fetch === 'undefined') return;
  const queue = [...new Set(urls.filter((u) => !!u && !blobs.has(u)))];
  const worker = async () => {
    for (let u = queue.shift(); u !== undefined; u = queue.shift()) {
      try {
        const res = await fetch(u);
        // Read the body so the download completes (the SW caches its own copy of the response).
        await res.arrayBuffer();
      } catch {
        // offline or missing: play() falls back to the device voice
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
}

/* ───────────── the shared <audio> element and gesture unlock ───────────── */

/** What is playing now (pack audio on the shared element, or the device voice). */
let current: { audio?: HTMLAudioElement; done: () => void } | null = null;
let shared: HTMLAudioElement | null = null;
let audioUnlocked = false;
let speechPrimed = false;
let silentUri: string | null = null;

function sharedAudio(): HTMLAudioElement {
  if (!shared) {
    shared = new Audio();
    shared.preload = 'auto';
    shared.setAttribute('playsinline', '');
  }
  return shared;
}

/** 50 ms of silence as a WAV data URI (8 kHz mono 16-bit). */
function silentClip(): string {
  if (silentUri) return silentUri;
  const n = 400;
  const b = new Uint8Array(44 + n * 2);
  const v = new DataView(b.buffer);
  const tag = (o: number, s: string) => [...s].forEach((ch, i) => (b[o + i] = ch.charCodeAt(0)));
  tag(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  tag(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true);
  v.setUint32(28, 16000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  tag(36, 'data');
  v.setUint32(40, n * 2, true);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return (silentUri = `data:audio/wav;base64,${btoa(s)}`);
}

const GESTURES = ['pointerdown', 'touchend', 'click', 'keydown'] as const;

/** Runs inside a user gesture until the shared element has played once. */
function unlock(): void {
  if (!speechPrimed && typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined') {
    // Not while something real is being spoken: speak() would queue behind it.
    if (!current || current.audio) {
      try {
        speechSynthesis.speak(new SpeechSynthesisUtterance(''));
        speechPrimed = true;
      } catch {
        // try again on the next gesture
      }
    }
  }
  if (audioUnlocked || typeof Audio === 'undefined') return finishUnlock();
  // Something already playing on the shared element means it is unlocked.
  if (current?.audio) {
    audioUnlocked = true;
    return finishUnlock();
  }
  const audio = sharedAudio();
  const clip = silentClip();
  audio.src = clip;
  let p: Promise<void> | undefined;
  try {
    p = audio.play() as Promise<void> | undefined;
  } catch {
    return; // try again on the next gesture
  }
  Promise.resolve(p).then(
    () => {
      audioUnlocked = true;
      // Only pause the silent clip, never a real sound started since.
      if (audio.src === clip) audio.pause();
      finishUnlock();
    },
    () => undefined, // not a gesture this browser accepts (e.g. pointerdown on iOS): wait for the next
  );
}

function finishUnlock(): void {
  if (!audioUnlocked || !speechPrimed) return;
  if (typeof document === 'undefined') return;
  for (const g of GESTURES) document.removeEventListener(g, unlock, true);
}

function installUnlock(): void {
  if (typeof document === 'undefined') return;
  for (const g of GESTURES) document.addEventListener(g, unlock, { capture: true, passive: true });
}
installUnlock();

/** Tests only: forget the shared element, the blob cache and the unlock state. */
export function resetAudioForTests(): void {
  stopAudio();
  blobs.clear();
  blobs = new BlobUrlCache(BLOB_CACHE_SIZE);
  loading.clear();
  shared = null;
  audioUnlocked = false;
  speechPrimed = false;
  installUnlock();
}

/* ───────────── play / stop ───────────── */

/** Stops whatever is playing; its play()/speakText() promise resolves. */
export function stopAudio(): void {
  const c = current;
  current = null;
  if (c?.audio) {
    c.audio.onended = null;
    c.audio.onerror = null;
    c.audio.pause();
  }
  if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
  c?.done();
}

/** Plays `src`; when it is null or fails to load, speaks `fallbackText` with the device voice. */
export function play(src: string | null, opts: { rate?: 1 | 0.8; fallbackText?: string } = {}): Promise<void> {
  const rate = opts.rate ?? 1;
  stopAudio();
  if (!src || typeof Audio === 'undefined' || typeof fetch === 'undefined') {
    return opts.fallbackText ? speakText(opts.fallbackText, rate) : Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const me: { audio?: HTMLAudioElement; done: () => void } = {
      done: () => {
        if (settled) return;
        settled = true;
        resolve();
      },
    };
    current = me;
    const fallback = () => {
      if (current !== me) return me.done();
      current = null;
      if (me.audio) {
        me.audio.onended = null;
        me.audio.onerror = null;
      }
      settled = true;
      if (opts.fallbackText) speakText(opts.fallbackText, rate).then(resolve, resolve);
      else resolve();
    };
    blobUrlFor(src).then(
      (url) => {
        if (current !== me) return me.done(); // stopped (or replaced) while loading
        const audio = sharedAudio();
        me.audio = audio;
        audio.onended = () => {
          if (current === me) current = null;
          me.done();
        };
        audio.onerror = fallback;
        audio.src = url;
        // Loading a new src resets playbackRate to defaultPlaybackRate: set both.
        audio.defaultPlaybackRate = rate;
        audio.playbackRate = rate;
        (audio as HTMLAudioElement & { preservesPitch?: boolean }).preservesPitch = true;
        (audio as HTMLAudioElement & { webkitPreservesPitch?: boolean }).webkitPreservesPitch = true;
        let p: Promise<void> | undefined;
        try {
          p = audio.play() as Promise<void> | undefined;
        } catch {
          return fallback();
        }
        Promise.resolve(p).catch(fallback);
      },
      fallback, // offline and not cached, 404, … → device voice
    );
  });
}

/* ───────────── device voice ───────────── */

function voicesReady(): Promise<SpeechSynthesisVoice[]> {
  const now = speechSynthesis.getVoices();
  if (now.length) return Promise.resolve(now);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(speechSynthesis.getVoices()), 1000);
    speechSynthesis.addEventListener(
      'voiceschanged',
      () => {
        clearTimeout(t);
        resolve(speechSynthesis.getVoices());
      },
      { once: true },
    );
  });
}

/** Best zh-TW voice: Meijia/美佳 → any zh-TW → zh-Hant/zh-HK → any zh. */
export function pickVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  const lang = (v: SpeechSynthesisVoice) => v.lang.replace('_', '-').toLowerCase();
  const tw = voices.filter((v) => lang(v) === 'zh-tw' || lang(v).startsWith('zh-hant-tw'));
  return (
    tw.find((v) => /meijia|美佳/i.test(v.name)) ??
    tw.find((v) => v.localService) ??
    tw[0] ??
    voices.find((v) => lang(v).startsWith('zh-hant') || lang(v) === 'zh-hk') ??
    voices.find((v) => lang(v).startsWith('zh')) ??
    null
  );
}

export function speakText(text: string, rate = 1): Promise<void> {
  if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined' || !text) {
    return Promise.resolve();
  }
  stopAudio();
  return new Promise<void>((resolve) => {
    let settled = false;
    const me = {
      done: () => {
        if (settled) return;
        settled = true;
        resolve();
      },
    };
    current = me;
    void voicesReady().then((voices) => {
      if (current !== me) return me.done();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-TW';
      const v = pickVoice(voices);
      if (v) u.voice = v;
      u.rate = rate;
      u.onend = () => {
        if (current === me) current = null;
        me.done();
      };
      u.onerror = u.onend;
      speechSynthesis.speak(u);
    });
  });
}
