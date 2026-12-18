// Test helpers (not shipped code paths): an in-memory sync server, a synthetic pack, a clock.
import { fixtureFetch } from '../fixtures/pack';
import type {
  AnswerEvent,
  LevelIndex,
  Manifest,
  Sentence,
  StatusResponse,
  SyncRequest,
  SyncResponse,
  Word,
} from './types';

export const ACCESS_CODE = 'test-code';

export function clock(start: number) {
  let t = start;
  return {
    now: () => t,
    set: (v: number) => {
      t = v;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/** Local time helper (TZ-independent tests). */
export function local(y: number, m: number, d: number, h = 12, min = 0): number {
  return new Date(y, m - 1, d, h, min, 0, 0).getTime();
}

let dbSeq = 0;
export function uniqueDb(prefix = 'test'): string {
  return `${prefix}-${Date.now().toString(36)}-${++dbSeq}`;
}

/** In-memory fake of POST /api/sync + GET /api/status (CONTRACTS §2/§4). */
export class FakeServer {
  /** Server clock (set to the test clock to avoid tripping the client's clock-skew check). */
  now: () => number = () => Date.now();
  readonly log: { seq: number; e: AnswerEvent }[] = [];
  private readonly ids = new Set<string>();
  code = ACCESS_CODE;
  pageSize = 500;
  /** Next N sync calls answer with this status. */
  failNext: { status: number; count: number } | null = null;
  /** Throw (network error) on the next N calls. */
  dropNext = 0;
  /** Return every event twice (duplicate delivery). */
  duplicate = false;
  configured = { sync: true, speech: false, talk: false };
  blocked = false;
  readonly calls: { path: string; body?: SyncRequest }[] = [];

  fetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url, 'http://x').pathname;
    const headers = new Headers(init?.headers);
    if (this.dropNext > 0) {
      this.dropNext--;
      throw new TypeError('network down');
    }
    if (headers.get('X-Access-Code') !== this.code) {
      this.calls.push({ path });
      return json({ error: { code: 'unauthorized', message: 'bad code' } }, 401);
    }
    if (path === '/api/status') {
      this.calls.push({ path });
      const body: StatusResponse = {
        ok: true,
        version: 'test',
        configured: { ...this.configured },
        budget: { month: '2026-12', spentUsd: 0, capUsd: 2, warn: false, blocked: this.blocked },
      };
      return json(body);
    }
    if (path === '/api/sync') {
      const req = JSON.parse(String(init?.body)) as SyncRequest;
      this.calls.push({ path, body: req });
      if (this.failNext && this.failNext.count > 0) {
        this.failNext.count--;
        return json({ error: { code: 'upstream', message: 'fail' } }, this.failNext.status);
      }
      if (req.events.length > 2000) return json({ error: { code: 'too-large', message: '' } }, 413);
      let accepted = 0;
      for (const e of req.events) {
        accepted++;
        if (this.ids.has(e.id)) continue;
        this.ids.add(e.id);
        this.log.push({ seq: this.log.length + 1, e });
      }
      const after = req.cursor ? Number(req.cursor) : 0;
      const others = this.log.filter((x) => x.seq > after && x.e.deviceId !== req.deviceId);
      const page = others.slice(0, this.pageSize);
      const lastSeq = page.length ? page[page.length - 1].seq : Math.max(after, this.log.length);
      const more = others.length > page.length;
      const events = page.map((x) => x.e);
      const body: SyncResponse = {
        cursor: String(more ? lastSeq : Math.max(lastSeq, this.log.length)),
        events: this.duplicate ? [...events, ...events] : events,
        more,
        accepted,
        rejected: [],
        reset: false,
        serverTime: this.now(),
      };
      return json(body);
    }
    return json({ error: { code: 'bad-request', message: path } }, 404);
  }) as typeof fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Routes /content/* to a pack fetch and /api/* to the fake server. */
export function router(server: FakeServer | null, content: typeof fetch = fixtureFetch()): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/api/')) {
      if (!server) throw new TypeError('offline');
      return server.fetch(input, init);
    }
    return content(input, init);
  }) as typeof fetch;
}

/** A synthetic pack of `n` words (levels 0–2), each with one sentence. */
export function syntheticPack(n: number, version = 'syn-1') {
  const posList = ['N', 'V', 'Vs', 'Adv'];
  const topics = ['飲食', '交通', '學校', null];
  const words: Word[] = [];
  for (let i = 0; i < n; i++) {
    const hanzi = String.fromCodePoint(0x4e00 + i * 2) + String.fromCodePoint(0x4e01 + i * 2);
    words.push({
      id: `w${String(i + 1).padStart(5, '0')}`,
      hanzi,
      forms: [],
      pinyin: `pa${i}`,
      syl: ['pa', `${i}`],
      tones: [1, 1],
      zhuyin: ['ㄆㄚ', 'ㄆㄚ'],
      level: (i % 3) as LevelIndex,
      pos: posList[i % posList.length],
      topic: topics[i % topics.length],
      meanings: [`meaning ${i}`],
      meaningSource: 'manual',
      audio: i % 2 === 0,
      sentences: [`s${String(i + 1).padStart(6, '0')}`],
    });
  }
  const sentences: Sentence[] = words.map((w, i) => {
    const other = words[(i + 1) % n];
    return {
      id: w.sentences[0],
      hanzi: `${w.hanzi}${other.hanzi}。`,
      en: `sentence ${i}`,
      tokens: [
        { t: w.hanzi, w: w.id, syl: w.syl, tones: w.tones },
        { t: other.hanzi, w: other.id, syl: other.syl, tones: other.tones },
        { t: '。' },
      ],
      level: w.level,
      source: 'manual',
      audio: true,
    };
  });
  const manifest: Manifest = {
    version,
    built: '2026-12-18T00:00:00Z',
    levels: [0, 1, 2, 3, 4, 5, 6].map((i) => ({
      index: i as LevelIndex,
      name: `L${i}`,
      nameZh: `L${i}`,
      words: words.filter((w) => w.level === i).length,
    })),
    counts: { words: n, sentences: n, chars: 0, audio: 0 },
    files: { words: `words.${version}.json`, sentences: `sentences.${version}.json`, chars: `chars.${version}.json` },
    audioBase: '/content/audio/',
  };
  return { manifest, words, sentences };
}

/** Serves a pack like /content/*, counting requests per file. */
export function packFetch(pack: { manifest: Manifest; words: Word[]; sentences: Sentence[] }) {
  const counts: Record<string, number> = {};
  let offline = false;
  const files: Record<string, unknown> = {
    'manifest.json': pack.manifest,
    [pack.manifest.files.words]: pack.words,
    [pack.manifest.files.sentences]: pack.sentences,
    [pack.manifest.files.chars]: [],
  };
  const f = (async (input: RequestInfo | URL) => {
    if (offline) throw new TypeError('offline');
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const name = url.split('/content/').pop()!.split('?')[0];
    counts[name] = (counts[name] ?? 0) + 1;
    if (name in files) return json(files[name]);
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return {
    fetch: f,
    counts,
    setOffline(v: boolean) {
      offline = v;
    },
    setPack(p: { manifest: Manifest; words: Word[]; sentences: Sentence[] }) {
      files['manifest.json'] = p.manifest;
      files[p.manifest.files.words] = p.words;
      files[p.manifest.files.sentences] = p.sentences;
      files[p.manifest.files.chars] = [];
    },
  };
}

let evSeq = 0;
export function ev(partial: Partial<AnswerEvent> & Pick<AnswerEvent, 'ts' | 'cardId'>): AnswerEvent {
  return {
    id: partial.id ?? `${partial.ts.toString(36)}-t-${++evSeq}`,
    deviceId: partial.deviceId ?? 't',
    kind: partial.kind ?? 'review',
    ...partial,
  } as AnswerEvent;
}
