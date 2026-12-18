// Playback: pack audio (1× / 0.8×), one sound at a time, with a speechSynthesis fallback
// that uses a zh-TW voice (Meijia / 美佳 on Apple devices when available).

let current: { audio?: HTMLAudioElement; done: () => void } | null = null;

/** Stops whatever is playing; its play()/speakText() promise resolves. */
export function stopAudio(): void {
  const c = current;
  current = null;
  if (c?.audio) {
    c.audio.pause();
    c.audio.removeAttribute('src');
    c.audio.load();
  }
  if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
  c?.done();
}

/** Plays `src`; when it is null or fails to load, speaks `fallbackText` with the device voice. */
export function play(src: string | null, opts: { rate?: 1 | 0.8; fallbackText?: string } = {}): Promise<void> {
  const rate = opts.rate ?? 1;
  stopAudio();
  if (!src || typeof Audio === 'undefined') {
    return opts.fallbackText ? speakText(opts.fallbackText, rate) : Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const audio = new Audio(src);
    audio.playbackRate = rate;
    (audio as HTMLAudioElement & { preservesPitch?: boolean; webkitPreservesPitch?: boolean }).preservesPitch = true;
    (audio as HTMLAudioElement & { webkitPreservesPitch?: boolean }).webkitPreservesPitch = true;
    let settled = false;
    const me = {
      audio,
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
      settled = true;
      if (opts.fallbackText) speakText(opts.fallbackText, rate).then(resolve, resolve);
      else resolve();
    };
    audio.onended = () => {
      if (current === me) current = null;
      me.done();
    };
    audio.onerror = fallback;
    audio.play().catch(fallback);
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
