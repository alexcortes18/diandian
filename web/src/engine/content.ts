// Content pack: load from /content/, keep the last good pack in IndexedDB, index it for lookups.
import type { EngineDB, PackRow } from './db';
import type { CharInfo, LevelIndex, Manifest, PlacementBank, Sentence, Token, Tone, Word } from './types';

export interface PackData {
  manifest: Manifest;
  words: Word[];
  sentences: Sentence[];
  chars: CharInfo[];
  /** Level-test pseudowords (`placement.<version>.json`); absent in older packs → generated on the client. */
  placement?: PlacementBank;
}

const HAN = /\p{Script=Han}/u;

/** "xiǎohái" → "xiaohai"; "nǚ" / "nv" → "nu". Lowercase, no tone marks, no spaces/apostrophes/digits. */
export function tonelessPinyin(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/v/g, 'u')
    .replace(/[\s'’·\-0-9]/g, '');
}

/** Tone of one pinyin syllable from its mark: "mā" → 1 … "ma" → 5; "" → 0. */
export function toneOf(syl: string): Tone {
  if (!syl) return 0;
  const d = syl.normalize('NFD');
  if (d.includes('\u0304')) return 1;
  if (d.includes('\u0301')) return 2;
  if (d.includes('\u030C') || d.includes('\u0306')) return 3;
  if (d.includes('\u0300')) return 4;
  return 5;
}

/** A loaded pack with indices. Every lookup is synchronous. */
export class ContentPack {
  readonly manifest: Manifest;
  readonly wordList: Word[];
  private readonly byId = new Map<string, Word>();
  private readonly sentById = new Map<string, Sentence>();
  private readonly byLevel: Word[][] = [[], [], [], [], [], [], []];
  /** hanzi or form → words with that spelling. */
  private readonly byForm = new Map<string, Word[]>();
  private readonly pinyinKey = new Map<string, string>();
  private readonly meaningKey = new Map<string, string[]>();
  /** Character → most common reading (first listed in chars.json). */
  private readonly charSyl = new Map<string, string>();
  private readonly charInfo = new Map<string, CharInfo>();
  private maxFormLen = 1;
  /** Word ids in frontier order: level, then topic (in order of first appearance), then list order. */
  readonly frontierOrder: string[];
  /** Position of each word in the list (for stable ordering). */
  readonly listIndex = new Map<string, number>();
  private readonly bankData: PlacementBank | undefined;
  private bankCache: PlacementBank | null = null;

  constructor(data: PackData) {
    this.manifest = data.manifest;
    this.wordList = data.words;
    this.bankData = validBank(data.placement) ? data.placement : undefined;
    data.words.forEach((w, i) => {
      this.byId.set(w.id, w);
      this.listIndex.set(w.id, i);
      const lv = w.level >= 0 && w.level <= 6 ? w.level : 6;
      this.byLevel[lv].push(w);
      for (const f of new Set([w.hanzi, ...(w.forms ?? [])])) {
        const arr = this.byForm.get(f);
        if (arr) arr.push(w);
        else this.byForm.set(f, [w]);
      }
      this.pinyinKey.set(w.id, tonelessPinyin(w.pinyin ?? ''));
      this.meaningKey.set(w.id, (w.meanings ?? []).map((m) => m.toLowerCase()));
    });
    for (const s of data.sentences) this.sentById.set(s.id, s);
    for (const c of data.chars ?? []) {
      if (!c || typeof c.c !== 'string') continue;
      this.charInfo.set(c.c, c);
      if (c.syl?.length) this.charSyl.set(c.c, c.syl[0]);
    }
    for (const f of this.byForm.keys()) this.maxFormLen = Math.max(this.maxFormLen, [...f].length);

    const topicRank = new Map<string, number>();
    for (const w of data.words) if (w.topic && !topicRank.has(w.topic)) topicRank.set(w.topic, topicRank.size);
    this.frontierOrder = data.words
      .filter((w) => (w.meanings?.length ?? 0) > 0)
      .map((w) => w.id)
      .sort((a, b) => {
        const wa = this.byId.get(a)!;
        const wb = this.byId.get(b)!;
        if (wa.level !== wb.level) return wa.level - wb.level;
        const ta = wa.topic ? topicRank.get(wa.topic)! : Number.MAX_SAFE_INTEGER;
        const tb = wb.topic ? topicRank.get(wb.topic)! : Number.MAX_SAFE_INTEGER;
        if (ta !== tb) return ta - tb;
        return this.listIndex.get(a)! - this.listIndex.get(b)!;
      });
  }

  word(id: string): Word | undefined {
    return this.byId.get(id);
  }
  /** Character lookup (readings, parts, meanings) from chars.json. */
  char(c: string): CharInfo | undefined {
    return this.charInfo.get(c);
  }
  /** Every character of chars.json (for build-the-word distractors). */
  allChars(): IterableIterator<CharInfo> {
    return this.charInfo.values();
  }
  /** Level-test pseudowords: the pack's bank, or a weaker one generated here (same recombination rule,
   *  checked against list forms and sentence text only) when the pack has none. */
  get placementBank(): PlacementBank {
    if (!this.bankCache) this.bankCache = this.bankData ?? fallbackBank(this.wordList, this.sentById.values());
    return this.bankCache;
  }
  /** True when the bank came from the pack (checked against dictionaries at build time). */
  get placementBankFromPack(): boolean {
    return !!this.bankData;
  }
  sentence(id: string): Sentence | undefined {
    return this.sentById.get(id);
  }
  words(level: LevelIndex): Word[] {
    return this.byLevel[level] ?? [];
  }
  wordsByForm(form: string): Word[] {
    return this.byForm.get(form) ?? [];
  }
  allSentences(): IterableIterator<Sentence> {
    return this.sentById.values();
  }
  /** The word's sentences that exist in the pack, deduplicated, best first. */
  sentencesOf(w: Word): Sentence[] {
    const out: Sentence[] = [];
    const seen = new Set<string>();
    for (const id of w.sentences ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      const s = this.sentById.get(id);
      if (s) out.push(s);
    }
    return out;
  }

  audioUrl(item: Word | Sentence): string | null {
    if (!item.audio) return null;
    const kind = 'tokens' in item ? 's' : 'w';
    return `${this.manifest.audioBase}${kind}/${item.id}.m4a`;
  }

  /** Free text → tokens: list words by longest match (lowest level wins on ties), other Han characters
   *  with their most common reading, everything else (punctuation, Latin, spaces) as plain runs. */
  tokenize(text: string): Token[] {
    const cps = [...text];
    const out: Token[] = [];
    let plain = '';
    const flush = () => {
      if (plain) out.push({ t: plain });
      plain = '';
    };
    for (let i = 0; i < cps.length; ) {
      if (!HAN.test(cps[i])) {
        plain += cps[i++];
        continue;
      }
      let hit: Word | undefined;
      let len = 0;
      for (let n = Math.min(this.maxFormLen, cps.length - i); n >= 1 && !hit; n--) {
        const ws = this.byForm.get(cps.slice(i, i + n).join(''));
        if (ws?.length) {
          hit = ws.reduce((a, b) => (b.level < a.level ? b : a));
          len = n;
        }
      }
      flush();
      if (hit) {
        const t = cps.slice(i, i + len).join('');
        const same = t === hit.hanzi && hit.syl.length === len;
        const syl = same ? hit.syl : cps.slice(i, i + len).map((c) => this.charSyl.get(c) ?? '');
        out.push({ t, w: hit.id, syl, tones: same ? hit.tones : syl.map(toneOf) });
        i += len;
      } else {
        const s = this.charSyl.get(cps[i]) ?? '';
        out.push({ t: cps[i], syl: [s], tones: [toneOf(s)] });
        i++;
      }
    }
    flush();
    return out;
  }

  /** Search by hanzi, toneless pinyin, or English. Best matches first, at most `limit`. */
  search(q: string, limit = 50): Word[] {
    const query = q.trim();
    if (!query) return [];
    const scored: { w: Word; tier: number }[] = [];
    if (HAN.test(query)) {
      for (const w of this.wordList) {
        const spellings = [w.hanzi, ...(w.forms ?? [])];
        let tier = -1;
        if (spellings.includes(query)) tier = 0;
        else if (spellings.some((s) => s.startsWith(query))) tier = 1;
        else if (spellings.some((s) => s.includes(query))) tier = 2;
        else if (query.includes(w.hanzi)) tier = 3; // words inside a typed phrase
        if (tier >= 0) scored.push({ w, tier });
      }
    } else {
      const lower = query.toLowerCase();
      const py = tonelessPinyin(query);
      const wordRe = new RegExp(`(^|[^a-z])${escapeRe(lower)}($|[^a-z])`);
      for (const w of this.wordList) {
        let tier = -1;
        const key = this.pinyinKey.get(w.id)!;
        if (py && key === py) tier = 0;
        const meanings = this.meaningKey.get(w.id)!;
        if (tier < 0 && meanings.some((m) => m === lower || m === `to ${lower}`)) tier = 1;
        if (tier < 0 && py && py.length >= 2 && key.startsWith(py)) tier = 2;
        if (tier < 0 && meanings.some((m) => wordRe.test(m))) tier = 3;
        if (tier < 0 && lower.length >= 3 && meanings.some((m) => m.includes(lower))) tier = 4;
        if (tier >= 0) scored.push({ w, tier });
      }
    }
    scored.sort(
      (a, b) =>
        a.tier - b.tier || a.w.level - b.w.level || this.listIndex.get(a.w.id)! - this.listIndex.get(b.w.id)!,
    );
    return scored.slice(0, limit).map((s) => s.w);
  }
}

function validBank(b: unknown): b is PlacementBank {
  const x = b as PlacementBank | undefined;
  if (!x || typeof x !== 'object' || !x.pseudo || typeof x.pseudo !== 'object') return false;
  for (let i = 0; i <= 6; i++) {
    const list = (x.pseudo as Record<number, unknown>)[i];
    if (!Array.isArray(list) || list.length === 0 || list.some((p) => typeof p !== 'string')) return false;
  }
  return true;
}

/** Pronouns, particles and suffixes read as a phrase, not as a made-up word (as in content/build.py). */
const PSEUDO_SKIP = new Set([...'我你妳您他她它牠們的了著過得地嗎呢吧啊呀哪兒子']);
const FALLBACK_PER_LEVEL = 60;

/** Deterministic PRNG (mulberry32). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Client-side pseudowords (when the pack has no placement file): characters of a level's words recombined
 * by position (first + last; three characters from Level 3 up), rejected when any 2+ character piece is a
 * list word/form or appears in a sentence. No dictionary check here, so it is weaker than the built bank.
 */
export function fallbackBank(words: readonly Word[], sentences: Iterable<Sentence>): PlacementBank {
  const forms = new Set<string>();
  for (const w of words) for (const f of [w.hanzi, ...(w.forms ?? [])]) forms.add(f);
  const text = Array.from(sentences, (s) => s.hanzi).join('\n');
  const pseudo = {} as Record<LevelIndex, string[]>;
  for (let lv = 0; lv <= 6; lv++) {
    const firsts = new Set<string>();
    const mids = new Set<string>();
    const lasts = new Set<string>();
    for (const w of words) {
      if (w.level !== lv) continue;
      for (const f of [w.hanzi, ...(w.forms ?? [])]) {
        const cps = [...f];
        if (cps.length < 2 || !cps.every((c) => HAN.test(c))) continue;
        firsts.add(cps[0]);
        lasts.add(cps[cps.length - 1]);
        mids.add(cps.length >= 3 ? cps[1] : cps[0]);
      }
    }
    const pick = (set: Set<string>) => [...set].filter((c) => !PSEUDO_SKIP.has(c)).sort();
    const F = pick(firsts);
    const M = pick(mids);
    const L = pick(lasts);
    const out: string[] = [];
    if (F.length && L.length && M.length) {
      const rnd = seededRandom(0x5eed + lv);
      const at = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];
      const threeTarget = lv >= 4 ? Math.round(FALLBACK_PER_LEVEL * 0.25) : 0;
      const seen = new Set<string>();
      let n3 = 0;
      for (let tries = 0; out.length < FALLBACK_PER_LEVEL && tries < 20_000; tries++) {
        const three = n3 < threeTarget && rnd() < 0.5;
        const cps = three ? [at(F), at(M), at(L)] : [at(F), at(L)];
        const p = cps.join('');
        if (seen.has(p) || new Set(cps).size < cps.length) continue;
        seen.add(p);
        let bad = text.includes(p);
        for (let i = 0; i < cps.length && !bad; i++)
          for (let j = i + 2; j <= cps.length && !bad; j++) if (forms.has(cps.slice(i, j).join(''))) bad = true;
        if (bad) continue;
        out.push(p);
        if (three) n3++;
      }
    }
    pseudo[lv as LevelIndex] = out;
  }
  return { pseudo };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface LoadResult {
  pack: ContentPack;
  /** Where the pack came from. */
  source: 'network' | 'cache';
  /** True when the network had a newer version we could not download. */
  stale: boolean;
}

/**
 * Loads the pack: fetch the manifest fresh; reuse the cached pack when the version is unchanged;
 * otherwise download the files and cache them. Offline or on any failure → the last good cached pack.
 * Throws only when there is no pack at all.
 */
export async function loadContent(db: EngineDB, fetchFn: typeof fetch, base: string): Promise<LoadResult> {
  const cached = await db.pack.get('current').catch(() => undefined);
  const root = base.endsWith('/') ? base : `${base}/`;

  let manifest: Manifest | null = null;
  try {
    const res = await fetchFn(`${root}manifest.json`, { cache: 'no-store' });
    if (res.ok) manifest = validManifest(await res.json());
  } catch {
    manifest = null;
  }

  if (manifest && cached && cached.manifest.version === manifest.version) {
    return { pack: new ContentPack(cached), source: 'cache', stale: false };
  }

  if (manifest) {
    try {
      const placementFile = manifest.files.placement;
      const [words, sentences, chars, placement] = await Promise.all([
        getJson<Word[]>(fetchFn, root + manifest.files.words),
        getJson<Sentence[]>(fetchFn, root + manifest.files.sentences),
        getJson<CharInfo[]>(fetchFn, root + manifest.files.chars).catch(() => [] as CharInfo[]),
        placementFile
          ? getJson<PlacementBank>(fetchFn, root + placementFile).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      if (!Array.isArray(words) || !Array.isArray(sentences)) throw new Error('bad pack');
      const row: PackRow = { key: 'current', manifest, words, sentences, chars, savedAt: Date.now() };
      if (validBank(placement)) row.placement = placement;
      await db.pack.put(row).catch(() => undefined);
      return { pack: new ContentPack(row), source: 'network', stale: false };
    } catch {
      // fall through to the cached pack
    }
  }

  if (cached) return { pack: new ContentPack(cached), source: 'cache', stale: manifest !== null };
  throw new Error('Content pack unavailable: offline and nothing cached yet');
}

async function getJson<T>(fetchFn: typeof fetch, url: string): Promise<T> {
  const res = await fetchFn(url);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return (await res.json()) as T;
}

function validManifest(m: unknown): Manifest | null {
  const x = m as Manifest | null;
  if (!x || typeof x.version !== 'string' || !x.files || typeof x.files.words !== 'string') return null;
  return x;
}

/** A placeholder manifest for reads before init(). */
export const EMPTY_MANIFEST: Manifest = {
  version: '',
  built: '',
  levels: [],
  counts: { words: 0, sentences: 0, chars: 0, audio: 0 },
  files: { words: '', sentences: '', chars: '' },
  audioBase: '/content/audio/',
};
