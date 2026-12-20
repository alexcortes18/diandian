// Test helpers (not shipped code paths): an in-memory sync server, a synthetic pack, a clock.
import { fixtureFetch } from '../fixtures/pack';
import type {
  Account,
  AnswerEvent,
  CharInfo,
  LevelIndex,
  Manifest,
  PlacementBank,
  Sentence,
  StatusResponse,
  SyncRequest,
  SyncResponse,
  Word,
} from './types';

/** §12 The session token FakeServer accepts by default, and its account. */
export const TOKEN = 'test-token';
export const TEST_ACCOUNT: Account = { id: 'u-test-1', username: 'tester', admin: false, ai: true };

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

/** In-memory fake of POST /api/sync + GET /api/status (CONTRACTS §2/§4, bearer sessions §12). One account's log. */
export class FakeServer {
  /** Server clock (set to the test clock to avoid tripping the client's clock-skew check). */
  now: () => number = () => Date.now();
  readonly log: { seq: number; e: AnswerEvent }[] = [];
  private readonly ids = new Set<string>();
  /** The valid session token (`Authorization: Bearer <token>`); anything else → 401. */
  token = TOKEN;
  /** Returned by /api/status (a copy). */
  account: Account = { ...TEST_ACCOUNT };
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
  /** The Authorization header of every call (null when missing). */
  readonly auth: (string | null)[] = [];

  fetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url, 'http://x').pathname;
    const headers = new Headers(init?.headers);
    if (this.dropNext > 0) {
      this.dropNext--;
      throw new TypeError('network down');
    }
    this.auth.push(headers.get('Authorization'));
    if (headers.get('Authorization') !== `Bearer ${this.token}`) {
      this.calls.push({ path });
      return json({ error: { code: 'unauthorized', message: 'Your session ended' } }, 401);
    }
    if (path === '/api/status') {
      this.calls.push({ path });
      const body: StatusResponse = {
        ok: true,
        version: 'test',
        configured: { ...this.configured },
        budget: { month: '2026-12', spentUsd: 0, capUsd: 2, warn: false, blocked: this.blocked },
        account: { ...this.account },
      };
      return json(body);
    }
    if (path === '/api/sync') {
      const req = JSON.parse(String(init?.body)) as SyncRequest;
      this.calls.push({ path, body: req });
      // §13 an account waiting for approval: nothing is stored
      if (this.account.status === 'pending') return json({ error: { code: 'pending', message: 'Your account is waiting for approval.' } }, 403);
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

/**
 * A synthetic 7-level pack for the level test: `perLevel` two-character words per level (distinct characters),
 * `sentPerLevel` sentences per level built from that level's words (distinct hanzi and English), audio for
 * levels 0–3, and a pseudoword bank (unless `bank: false`).
 */
export function placementPack(o: { perLevel?: number; sentPerLevel?: number; bank?: boolean; version?: string } = {}) {
  const perLevel = o.perLevel ?? 120;
  const sentPerLevel = o.sentPerLevel ?? 60;
  const version = o.version ?? 'plc-1';
  const words: Word[] = [];
  const sentences: Sentence[] = [];
  let wn = 0;
  let sn = 0;
  const byLevel: Word[][] = [];
  for (let lv = 0; lv <= 6; lv++) {
    byLevel[lv] = [];
    for (let i = 0; i < perLevel; i++) {
      const base = 0x4e00 + lv * 1200 + i * 2;
      const hanzi = String.fromCodePoint(base) + String.fromCodePoint(base + 1);
      const id = `w${String(++wn).padStart(5, '0')}`;
      const w: Word = {
        id,
        hanzi,
        forms: [],
        // three words share each toneless pinyin (near-homophones for the 聽音辨字 items)
        pinyin: `pa${lv}x${Math.floor(i / 3)}`,
        syl: ['pā', 'pā'],
        tones: [1, 1],
        zhuyin: ['ㄆㄚ', 'ㄆㄚ'],
        level: lv as LevelIndex,
        pos: ['N', 'V', 'Vs', 'Adv'][i % 4],
        topic: null,
        meanings: [`thing ${lv}-${i}`],
        meaningSource: 'manual',
        audio: lv <= 3,
        sentences: [],
      };
      words.push(w);
      byLevel[lv].push(w);
    }
    for (let i = 0; i < sentPerLevel; i++) {
      const n = 3 + (i % 3); // 3–5 words → 6–10 Han characters
      const parts = Array.from({ length: n }, (_, k) => byLevel[lv][(i * 7 + k * 13) % perLevel]);
      const id = `s${String(++sn).padStart(6, '0')}`;
      const hanzi = parts.map((w) => w.hanzi).join('') + '。';
      if (sentences.some((x) => x.hanzi === hanzi)) continue;
      parts[0].sentences.push(id);
      sentences.push({
        id,
        hanzi,
        en: `Sentence ${lv}.${i}: ${parts.map((w) => w.meanings[0]).join(', ')}.`,
        tokens: [...parts.map((w) => ({ t: w.hanzi, w: w.id, syl: w.syl, tones: w.tones })), { t: '。' }],
        level: lv as LevelIndex,
        source: 'manual',
        audio: lv <= 3,
      });
    }
  }
  let placement: PlacementBank | undefined;
  if (o.bank !== false) {
    const pseudo = {} as Record<LevelIndex, string[]>;
    for (let lv = 0; lv <= 6; lv++) {
      pseudo[lv as LevelIndex] = Array.from({ length: 80 }, (_, i) => {
        const a = byLevel[lv][i % perLevel].hanzi[0];
        const b = byLevel[lv][(i * 5 + 3) % perLevel].hanzi[1];
        return a + b + (lv >= 4 && i % 4 === 0 ? byLevel[lv][(i + 9) % perLevel].hanzi[0] : '');
      });
    }
    // one Simplified stand-in (U+9F00) for the first character of the first word, for the s2t normalization
    placement = { pseudo, s2t: { [String.fromCodePoint(0x9f00)]: words[0].hanzi[0] } };
  }
  const manifest: Manifest = {
    version,
    built: '2026-12-18T00:00:00Z',
    levels: [0, 1, 2, 3, 4, 5, 6].map((i) => ({ index: i as LevelIndex, name: `L${i}`, nameZh: `L${i}`, words: perLevel })),
    counts: { words: words.length, sentences: sentences.length, chars: 0, audio: 0 },
    files: {
      words: `words.${version}.json`,
      sentences: `sentences.${version}.json`,
      chars: `chars.${version}.json`,
      ...(placement ? { placement: `placement.${version}.json` } : {}),
    },
    audioBase: '/content/audio/',
  };
  return { manifest, words, sentences, placement };
}

/** Serves a pack like /content/*, counting requests per file. */
export function packFetch(pack: { manifest: Manifest; words: Word[]; sentences: Sentence[]; placement?: PlacementBank; chars?: CharInfo[] }) {
  const counts: Record<string, number> = {};
  let offline = false;
  const files: Record<string, unknown> = {
    'manifest.json': pack.manifest,
    [pack.manifest.files.words]: pack.words,
    [pack.manifest.files.sentences]: pack.sentences,
    [pack.manifest.files.chars]: pack.chars ?? [],
  };
  if (pack.manifest.files.placement && pack.placement) files[pack.manifest.files.placement] = pack.placement;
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
