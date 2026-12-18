import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { fixtureFetch } from '../fixtures/pack';
import { ContentPack, loadContent, tonelessPinyin } from './content';
import { EngineDB } from './db';
import { packFetch, syntheticPack, uniqueDb } from './testutil';

describe('loadContent', () => {
  it('loads the fixture pack and builds indices', async () => {
    const db = new EngineDB(uniqueDb('content'));
    const { pack, source } = await loadContent(db, fixtureFetch(), '/content/');
    expect(source).toBe('network');
    expect(pack.manifest.version).toBe('fixture');
    expect(pack.word('w00003')!.hanzi).toBe('我');
    expect(pack.sentence('s000001')!.hanzi).toBe('我是學生。');
    expect(pack.words(0).length).toBe(13);
    expect(pack.words(1).map((w) => w.id)).toEqual(['w00014']);
    // duplicate sentence ids in the word list are removed
    expect(pack.sentencesOf(pack.word('w00001')!).map((s) => s.id)).toEqual(['s000003', 's000008']);
    db.close();
  });

  it('reloads files only when manifest.version changes', async () => {
    const name = uniqueDb('content');
    const v1 = syntheticPack(30, 'v1');
    const server = packFetch(v1);
    let db = new EngineDB(name);
    await loadContent(db, server.fetch, '/content/');
    expect(server.counts['words.v1.json']).toBe(1);
    db.close();

    db = new EngineDB(name);
    const again = await loadContent(db, server.fetch, '/content/');
    expect(again.source).toBe('cache');
    expect(server.counts['manifest.json']).toBe(2);
    expect(server.counts['words.v1.json']).toBe(1); // not downloaded again
    db.close();

    const v2 = syntheticPack(40, 'v2');
    server.setPack(v2);
    db = new EngineDB(name);
    const fresh = await loadContent(db, server.fetch, '/content/');
    expect(fresh.source).toBe('network');
    expect(fresh.pack.manifest.version).toBe('v2');
    expect(fresh.pack.wordList.length).toBe(40);
    expect(server.counts['words.v2.json']).toBe(1);
    db.close();
  });

  it('falls back to the cached pack offline, and when a new version fails to download', async () => {
    const name = uniqueDb('content');
    const server = packFetch(syntheticPack(30, 'v1'));
    let db = new EngineDB(name);
    await loadContent(db, server.fetch, '/content/');
    db.close();

    server.setOffline(true);
    db = new EngineDB(name);
    const off = await loadContent(db, server.fetch, '/content/');
    expect(off.source).toBe('cache');
    expect(off.pack.manifest.version).toBe('v1');
    db.close();

    // manifest says v2 but the words file is missing → keep v1, flagged stale
    server.setOffline(false);
    const broken = syntheticPack(30, 'v2');
    const failing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('manifest.json')) return new Response(JSON.stringify(broken.manifest));
      if (url.includes('words.v2')) return new Response('nope', { status: 500 });
      return server.fetch(input, init);
    }) as typeof fetch;
    db = new EngineDB(name);
    const stale = await loadContent(db, failing, '/content/');
    expect(stale.pack.manifest.version).toBe('v1');
    expect(stale.stale).toBe(true);
    db.close();
  });

  it('throws when offline with nothing cached', async () => {
    const db = new EngineDB(uniqueDb('content'));
    const offline = (async () => {
      throw new TypeError('offline');
    }) as typeof fetch;
    await expect(loadContent(db, offline, '/content/')).rejects.toThrow(/unavailable/);
    db.close();
  });
});

describe('ContentPack', () => {
  const syn = syntheticPack(12);
  const pack = new ContentPack({ ...syn, chars: [] });

  it('frontier order: level, then topic, then list order', () => {
    const levels = pack.frontierOrder.map((id) => pack.word(id)!.level);
    expect(levels).toEqual([...levels].sort((a, b) => a - b));
    const l0 = pack.frontierOrder.filter((id) => pack.word(id)!.level === 0).map((id) => pack.word(id)!.topic);
    // topics grouped (by first appearance), null last
    expect(l0).toEqual(['飲食', '交通', '學校', null]);
  });

  it('audioUrl follows audioBase and the audio flag', () => {
    const w = syn.words[0];
    expect(pack.audioUrl(w)).toBe(`/content/audio/w/${w.id}.m4a`);
    expect(pack.audioUrl(syn.words[1])).toBeNull();
    expect(pack.audioUrl(syn.sentences[0])).toBe(`/content/audio/s/${syn.sentences[0].id}.m4a`);
  });
});

describe('search', () => {
  it('finds by hanzi, toneless pinyin and English', async () => {
    const db = new EngineDB(uniqueDb('content'));
    const { pack } = await loadContent(db, fixtureFetch(), '/content/');
    expect(pack.search('學生')[0].id).toBe('w00007');
    expect(pack.search('學')[0].id).toBe('w00007');
    expect(pack.search('xuesheng')[0].id).toBe('w00007');
    expect(pack.search('xué shēng')[0].id).toBe('w00007');
    expect(pack.search('xihuan')[0].hanzi).toBe('喜歡');
    expect(pack.search('tea')[0].hanzi).toBe('茶');
    expect(pack.search('like')[0].hanzi).toBe('喜歡'); // "to like"
    expect(pack.search('taxi')[0].hanzi).toBe('計程車');
    expect(pack.search('')).toEqual([]);
    expect(pack.search('zzzz')).toEqual([]);
    db.close();
  });

  it('caps results at 50', () => {
    const big = new ContentPack({ ...syntheticPack(120), chars: [] });
    expect(big.search('meaning').length).toBe(50);
  });

  it('toneless pinyin normalizes ü/v and marks', () => {
    expect(tonelessPinyin('nǚ')).toBe('nu');
    expect(tonelessPinyin('nv3')).toBe('nu');
    expect(tonelessPinyin("Xī'ān")).toBe('xian');
  });
});
