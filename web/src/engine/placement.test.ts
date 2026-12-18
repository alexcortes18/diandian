// Level test (CONTRACTS §7, architecture §g): accuracy on simulated learners, false-alarm correction,
// pause/resume, seeding rules, sync, speaking, length, plus the Rusty intro choice.
import 'fake-indexeddb/auto';
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanEvent } from '../../api/sync';
import { ContentPack, fallbackBank, seededRandom } from './content';
import { createEngine, type EngineImplementation } from './index';
import {
  bandLabel,
  bandLevel,
  estimateVocab,
  ITEM_MS,
  SEED_HIGH,
  SEED_MID,
  type VocabLogEntry,
} from './placement';
import { packOf, runLearner, simPlacement, type Truth } from './placement.sim';
import { frontier, newWordBudget } from './session';
import { isValidEvent, SrsState } from './srs';
import { clock, ev, FakeServer, local, packFetch, placementPack, router, uniqueDb, ACCESS_CODE } from './testutil';
import type { AnswerEvent, Card, PlacementItem, PlacementResult } from './types';

const DAY = 86_400_000;
const MIN = 60_000;
const engines: EngineImplementation[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose();
});

const DATA = placementPack();
const PACK = packOf({ ...DATA, chars: [] });

async function makeEngine(
  o: { server?: FakeServer; dbName?: string; start?: number; seed?: number; data?: ReturnType<typeof placementPack> } = {},
) {
  const c = clock(o.start ?? local(2026, 12, 18, 10));
  const server = o.server ?? new FakeServer();
  server.now = c.now;
  const pf = packFetch(o.data ?? DATA);
  const engine = createEngine({
    fetch: router(server, pf.fetch),
    dbName: o.dbName ?? uniqueDb('placement'),
    now: c.now,
    random: seededRandom(o.seed ?? 5),
    autoSync: false,
  });
  engines.push(engine);
  await engine.init();
  await engine.setSettings({ accessCode: ACCESS_CODE });
  return { engine, clock: c, server };
}

function stats(errs: number[]) {
  const mean = errs.reduce((a, b) => a + b, 0) / errs.length;
  const rmse = Math.sqrt(errs.reduce((a, b) => a + b * b, 0) / errs.length);
  const within = errs.filter((e) => Math.abs(e) <= 0.5).length / errs.length;
  return { mean, rmse, within };
}

async function accuracy(pack: ContentPack, thetas: number[], seeds: number) {
  const out: Record<number, Record<'vocab' | 'reading' | 'listening', ReturnType<typeof stats>>> = {};
  for (const theta of thetas) {
    const errs = { vocab: [] as number[], reading: [] as number[], listening: [] as number[] };
    for (let seed = 1; seed <= seeds; seed++) {
      const { placement } = simPlacement(pack, { seed });
      await runLearner(placement, pack, { vocab: theta, reading: theta, listening: theta }, seededRandom(seed * 31 + 7));
      const e = placement.estimates();
      errs.vocab.push(e.vocab.theta - theta);
      errs.reading.push(e.reading.theta - theta);
      errs.listening.push(e.listening.theta - theta);
    }
    out[theta] = { vocab: stats(errs.vocab), reading: stats(errs.reading), listening: stats(errs.listening) };
  }
  return out;
}

function expectAccurate(acc: Awaited<ReturnType<typeof accuracy>>) {
  for (const [theta, skills] of Object.entries(acc))
    for (const [skill, s] of Object.entries(skills)) {
      const where = `θ=${theta} ${skill} ${JSON.stringify(s)}`;
      expect(Math.abs(s.mean), where).toBeLessThanOrEqual(0.25); // estimate centred within ±0.5 (in fact ±0.25)
      expect(s.rmse, where).toBeLessThanOrEqual(0.5);
      expect(s.within, where).toBeGreaterThanOrEqual(skill === 'vocab' ? 0.85 : 0.65);
    }
}

/* ───────────── accuracy ───────────── */

describe('simulated learners', () => {
  it('recover θ within ±0.5 for θ in {0.5, 2, 3.5} over 20 seeds (synthetic pack)', async () => {
    expectAccurate(await accuracy(PACK, [0.5, 2, 3.5], 20));
  }, 60_000);

  const real = 'public/content/manifest.json';
  it.skipIf(!existsSync(real))('recover θ on the real TOCFL pack too', async () => {
    const m = JSON.parse(readFileSync(real, 'utf8'));
    const j = (k: string) => JSON.parse(readFileSync(`public/content/${m.files[k]}`, 'utf8'));
    const pack = packOf({ manifest: m, words: j('words'), sentences: j('sentences'), chars: [], placement: m.files.placement ? j('placement') : undefined });
    expect(pack.placementBankFromPack).toBe(true);
    expectAccurate(await accuracy(pack, [0.5, 2, 3.5], 20));
  }, 120_000);

  it('listening can run ahead of reading', async () => {
    const truth: Truth = { vocab: 1.5, reading: 1.5, listening: 3.5 };
    const errs: number[] = [];
    for (let seed = 1; seed <= 10; seed++) {
      const { placement } = simPlacement(PACK, { seed });
      await runLearner(placement, PACK, truth, seededRandom(seed));
      errs.push(placement.estimates().listening.theta - truth.listening);
    }
    expect(Math.abs(stats(errs).mean)).toBeLessThanOrEqual(0.5);
  });

  it('pseudoword false alarms lower the estimate (correction on), and the formula agrees', async () => {
    let corrected = 0;
    let naive = 0;
    let faRate = 0;
    const theta = 2;
    for (let seed = 1; seed <= 20; seed++) {
      const { placement } = simPlacement(PACK, { seed });
      await runLearner(placement, PACK, { vocab: theta, reading: theta, listening: theta, fa: 0.35 }, seededRandom(seed + 99));
      const st = placement.state;
      faRate += placement.falseAlarm() / 20;
      corrected += placement.estimates().vocab.theta / 20;
      // the same answers without the correction (and without the failed meaning checks)
      const raw: VocabLogEntry[] = st.vocab.log.map((e) => ({ ...e, r: e.r === 'no' ? 'no' : 'yes' }));
      naive += estimateVocab(raw, 0).theta / 20;
    }
    expect(faRate).toBeGreaterThan(0.2);
    expect(corrected).toBeLessThan(naive - 0.2);
    expect(Math.abs(corrected - theta)).toBeLessThan(Math.abs(naive - theta));
    // pure estimator: identical answers, more false alarms → lower θ
    const log: VocabLogEntry[] = [0, 1, 2, 3, 4].flatMap((b) => [
      { w: `a${b}`, b, r: 'yes' as const },
      { w: `b${b}`, b: b + 0.3, r: (b < 3 ? 'yes' : 'no') as 'yes' | 'no' },
    ]);
    expect(estimateVocab(log, 0.3).theta).toBeLessThan(estimateVocab(log, 0.02).theta);
  });

  it('bands and labels', () => {
    expect(bandLevel(2.04)).toBe(2);
    expect(bandLevel(1.98)).toBe(1);
    expect(bandLevel(-0.7)).toBe(0);
    expect(bandLevel(9)).toBe(6);
    expect(bandLabel(2)).toBe('Level 1 · A1');
    expect(bandLabel(3)).toBe('Level 2 · A2');
    expect(bandLabel(1, false)).toBe('Novice 2 · pre-A1 · not tested');
  });
});

/* ───────────── items, progress, length ───────────── */

describe('items and progress', () => {
  it('serves hanzi-only items with ~25% pseudowords, meaning checks, 4 distinct options, never-decreasing progress', async () => {
    const { placement } = simPlacement(PACK, { seed: 3, speech: true });
    const seen: PlacementItem[] = [];
    let last = -1;
    let lastMinutes = Infinity;
    const p0 = placement.progress();
    expect(p0).toMatchObject({ section: 'vocab', sectionIndex: 1, sections: 4, fraction: 0 });
    await runLearner(placement, PACK, { vocab: 2, reading: 2, listening: 2, speaking: 2 }, seededRandom(4), (item) => {
      seen.push(item);
      const p = placement.progress();
      expect(p.fraction).toBeGreaterThanOrEqual(last);
      expect(p.minutesLeft).toBeLessThanOrEqual(lastMinutes + 1);
      last = p.fraction;
      lastMinutes = p.minutesLeft;
    });
    const yesno = seen.filter((i) => i.kind === 'yesno');
    const pseudo = yesno.filter((i) => PACK.wordsByForm(i.kind === 'yesno' ? i.hanzi : '').length === 0);
    expect(pseudo.length / yesno.length).toBeGreaterThan(0.2);
    expect(pseudo.length / yesno.length).toBeLessThan(0.3);
    expect(seen.some((i) => i.kind === 'choice' && i.section === 'vocab')).toBe(true);
    for (const i of seen) {
      if (i.kind === 'choice' || i.kind === 'listen') {
        expect(i.options).toHaveLength(4);
        expect(new Set(i.options.map((o) => o.toLowerCase())).size).toBe(4);
      }
      if (i.kind !== 'speak') expect(JSON.stringify(i)).not.toMatch(/pinyin|"syl"|pā/); // hanzi only (speak.syl is for scoring)
    }
    const reading = seen.filter((i) => i.section === 'reading').length;
    expect(reading).toBeGreaterThanOrEqual(12);
    expect(reading).toBeLessThanOrEqual(16);
    const listen = seen.filter((i) => i.kind === 'listen');
    expect(listen.length).toBeLessThanOrEqual(30);
    expect(listen.some((i) => i.kind === 'listen' && i.audioUrl === null)).toBe(listen.some((i) => i.kind === 'listen' && !PACK.sentence(sidOf(i))?.audio));
    expect(seen.filter((i) => i.kind === 'speak')).toHaveLength(6);
    expect(await placement.next()).toBeNull();
    expect(placement.progress()).toMatchObject({ fraction: 1, minutesLeft: 0 });
  });

  it('lands at about 10–12 minutes with the item time estimates (first estimate close to the real length)', async () => {
    const lengths: number[] = [];
    let firstEstimate = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const { placement } = simPlacement(PACK, { seed, speech: true });
      firstEstimate = placement.progress().minutesLeft;
      const r = await runLearner(placement, PACK, { vocab: 2, reading: 2, listening: 2.5 }, seededRandom(seed));
      lengths.push(r.estMs / MIN);
      expect(r.byKind.yesno).toBeGreaterThanOrEqual(25);
      expect(r.byKind.yesno).toBeLessThanOrEqual(60);
    }
    const mean = lengths.reduce((a, b) => a + b, 0) / lengths.length;
    expect(mean).toBeGreaterThan(8);
    expect(mean).toBeLessThan(25);
    expect(Math.abs(firstEstimate - mean)).toBeLessThan(4);
    expect(ITEM_MS).toEqual({ yesno: 4000, choice: 10000, listen: 12000, speak: 20000 });
  });

  it('listening: replays ≥ 2 or skip count as wrong; staircase moves 2-down-1-up', async () => {
    const { placement } = simPlacement(PACK, { seed: 8 });
    placement.skipSection(); // vocab
    placement.skipSection(); // reading
    const levels: number[] = [];
    for (const ok of [true, true, false, true, true]) {
      const item = (await placement.next())!;
      expect(item.kind).toBe('listen');
      levels.push(placement.state.listening.level);
      const s = PACK.allSentences();
      let en = '';
      for (const x of s) if (item.kind === 'listen' && x.hanzi === item.text) en = x.en;
      if (item.kind !== 'listen') throw new Error();
      await placement.answer(item, { kind: 'choice', index: ok ? item.options.indexOf(en) : (item.options.indexOf(en) + 1) % 4, ms: 9000, replays: 1 });
    }
    expect(levels[2]).toBe(levels[0] + 1);
    expect(levels[3]).toBe(levels[2] - 1);
    expect(placement.state.listening.reversals).toHaveLength(2);
    const item = (await placement.next())!;
    if (item.kind !== 'listen') throw new Error();
    let en = '';
    for (const x of PACK.allSentences()) if (x.hanzi === item.text) en = x.en;
    await placement.answer(item, { kind: 'choice', index: item.options.indexOf(en), ms: 9000, replays: 2 });
    expect(placement.state.listening.log.at(-1)!.ok).toBe(false);
    const item2 = (await placement.next())!;
    await placement.answer(item2, { kind: 'skip' });
    expect(placement.state.listening.log.at(-1)!.ok).toBe(false);
  });

  it('ignores stale or repeated answers; next() repeats the served item', async () => {
    const { placement } = simPlacement(PACK, { seed: 2 });
    const a = (await placement.next())!;
    expect(await placement.next()).toBe(a);
    await placement.answer(a, { kind: 'yesno', yes: false, ms: 3000 });
    await placement.answer(a, { kind: 'yesno', yes: true, ms: 3000 });
    expect(placement.state.vocab.n).toBe(1);
  });
});

function sidOf(i: PlacementItem): string {
  if (i.kind !== 'listen') return '';
  for (const s of PACK.allSentences()) if (s.hanzi === i.text) return s.id;
  return '';
}

/* ───────────── engine: pause/resume, seeding, sync, speaking ───────────── */

async function finishTest(engine: EngineImplementation, truth: Truth, seed = 1, restart = false): Promise<PlacementResult> {
  const p = await engine.placement({ restart });
  await runLearner(p, PACK, truth, seededRandom(seed));
  return p.finish();
}

function seedEvents(engine: EngineImplementation): AnswerEvent[] {
  return engine.internals.srs.allEvents().filter((e) => e.kind === 'seed');
}

describe('engine level test', () => {
  it('pauses and resumes on a new engine instance (after a reload); restart discards it', async () => {
    const dbName = uniqueDb('pause');
    const a = await makeEngine({ dbName });
    expect(a.engine.placementInProgress()).toBe(false);
    const p = await a.engine.placement();
    const items: PlacementItem[] = [];
    let n = 0;
    const rnd = seededRandom(3);
    while (n < 12) {
      const item = (await p.next())!;
      items.push(item);
      await p.answer(item, item.kind === 'yesno' ? { kind: 'yesno', yes: rnd() < 0.5, ms: 4000 } : { kind: 'skip' });
      n++;
    }
    const pending = (await p.next())!;
    await p.pause();
    expect(a.engine.placementInProgress()).toBe(true);
    const fraction = p.progress().fraction;
    a.engine.dispose();
    engines.splice(engines.indexOf(a.engine), 1);

    const b = await makeEngine({ dbName });
    expect(b.engine.placementInProgress()).toBe(true);
    const q = await b.engine.placement();
    expect(q.id).toBe(p.id);
    expect(await q.next()).toEqual(pending);
    expect(q.progress().fraction).toBeGreaterThanOrEqual(fraction);
    expect(await b.engine.placement()).toBe(q); // same object while it runs
    await runLearner(q, PACK, { vocab: 2, reading: 2, listening: 2 }, seededRandom(4));
    const r = await q.finish();
    expect(r.id).toBe(p.id);
    expect(b.engine.placementInProgress()).toBe(false);
    expect(await q.finish()).toEqual(r); // idempotent
    expect(b.engine.internals.srs.allEvents().filter((e) => e.kind === 'placement')).toHaveLength(1);

    // restart discards a paused test
    const t = await b.engine.placement();
    const i1 = (await t.next())!;
    await t.answer(i1, { kind: 'yesno', yes: true, ms: 4000 });
    expect(b.engine.placementInProgress()).toBe(true);
    const u = await b.engine.placement({ restart: true });
    expect(u.id).not.toBe(t.id);
    expect(b.engine.placementInProgress()).toBe(false);
    const meta = await b.engine.internals.db!.getMeta('placement');
    expect(meta).toBeUndefined();
  });

  it('finish writes seeds per the table, one small placement event, and feeds progress', async () => {
    const { engine, clock: c } = await makeEngine();
    const now = c.now();
    const r = await finishTest(engine, { vocab: 3, reading: 2.5, listening: 3.5 });
    expect(JSON.stringify(r).length).toBeLessThan(1024);
    expect(r.skills.vocab.level).toBeGreaterThanOrEqual(2);
    expect(r.skills.speaking).toBeUndefined();
    expect(r.seeded).toBeGreaterThan(100);
    expect(r.knownWords).toBeGreaterThanOrEqual(r.seeded);
    expect(engine.lastPlacement()).toEqual(r);
    const prog = await engine.progress();
    expect(prog.skills.listening).toEqual(r.skills.listening);
    expect(prog.skills.reading).toEqual(r.skills.reading);
    const seeds = seedEvents(engine);
    const recog = seeds.filter((e) => e.cardId.endsWith(':recog'));
    const listen = seeds.filter((e) => e.cardId.endsWith(':listen'));
    expect(recog.length).toBe(r.seeded);
    expect(listen.length).toBeGreaterThan(0);
    for (const e of seeds) {
      const d = e.data as { stability: number; difficulty: number; due: number };
      if (d.stability === SEED_HIGH.stability) {
        expect(d.difficulty).toBe(SEED_HIGH.difficulty);
        expect(d.due).toBeGreaterThan(now);
        expect(d.due).toBeLessThanOrEqual(now + 60 * DAY);
      } else {
        expect(d).toMatchObject({ stability: SEED_MID.stability, difficulty: SEED_MID.difficulty });
        expect(d.due).toBeLessThanOrEqual(now + 14 * DAY);
      }
      expect(typeof cleanEvent(e)).toBe('object');
    }
    const high = recog.filter((e) => (e.data as { stability: number }).stability === 30).map((e) => (e.data as { due: number }).due);
    expect(Math.max(...high) - Math.min(...high)).toBeGreaterThan(50 * DAY); // spread over 60 days
    const pe = engine.internals.srs.allEvents().find((e) => e.kind === 'placement')!;
    expect(pe.cardId).toBe(`${r.id}:placement`);
    expect(typeof cleanEvent(pe)).toBe('object');
    expect(isValidEvent(pe)).toBe(true);
    expect(engine.internals.srs.cards.has(pe.cardId as never)).toBe(false);
    // seeded cards are Review, unverified → the first appearance is a verify item; the frontier skips them
    const seededIds = new Set(recog.map((e) => e.cardId.split(':')[0]));
    const st = engine.wordState([...seededIds][0]);
    expect(st.cards.find((x) => x.type === 'recog')!.state).toBe('review');
    const core = { srs: engine.internals.srs, pack: PACK };
    const front = frontier(core, 20);
    expect(front.some((w) => seededIds.has(w.id))).toBe(false);
    expect(front[0].level).toBe(r.startLevel);
    const s = await engine.session('new');
    const card = (await s.next())!;
    expect(card.kind).toBe('intro');
    expect(seededIds.has(card.word.id)).toBe(false);
  });

  it('a retake never touches reviewed or verified cards and does not duplicate seeds', async () => {
    const { engine, clock: c } = await makeEngine();
    // learn three Novice 1 words first
    const s = await engine.session('new');
    const learned: string[] = [];
    for (let i = 0; i < 3; i++) {
      const card = (await s.next())!;
      expect(card.kind).toBe('intro');
      learned.push(card.word.id);
      await s.answer(card, { kind: 'intro', known: false });
    }
    s.finish();
    c.advance(DAY);
    const first = await finishTest(engine, { vocab: 3, reading: 3, listening: 3 }, 1);
    const seeds1 = seedEvents(engine);
    for (const id of learned) expect(seeds1.some((e) => e.cardId.startsWith(`${id}:`))).toBe(false);
    // verify one seeded card
    const verified = seeds1.find((e) => e.cardId.endsWith(':recog'))!.cardId;
    const vs = await engine.session('verify');
    let vcard: Card | null;
    while ((vcard = await vs.next())) {
      if (vcard.cardId === verified) break;
      vs.skip(vcard);
    }
    if (vcard) await vs.answer(vcard, { kind: 'verify', known: true });
    else
      engine.internals.srs.add([ev({ ts: c.now(), cardId: verified as never, kind: 'verify', grade: 3, data: { known: true } })]);
    c.advance(DAY);
    const before = new Map(learned.map((id) => [id, JSON.stringify(engine.wordState(id).cards)]));
    const second = await finishTest(engine, { vocab: 3, reading: 3, listening: 3 }, 2);
    expect(second.id).not.toBe(first.id);
    for (const id of learned) expect(JSON.stringify(engine.wordState(id).cards)).toBe(before.get(id));
    const seeds2 = seedEvents(engine).slice(seeds1.length);
    expect(seeds2.some((e) => e.cardId === verified)).toBe(false);
    // a card seeded twice only when its tier changed
    const byCard = new Map<string, AnswerEvent[]>();
    for (const e of seedEvents(engine)) byCard.set(e.cardId, [...(byCard.get(e.cardId) ?? []), e]);
    for (const [, list] of byCard)
      if (list.length > 1)
        for (let i = 1; i < list.length; i++)
          expect((list[i].data as { stability: number }).stability).not.toBe((list[i - 1].data as { stability: number }).stability);
    expect(seeds2.length).toBeLessThan(seeds1.length);
    expect(engine.lastPlacement()!.id).toBe(second.id);
  });

  it('a lower retake puts unverified seeds that fall below 0.60 back on the frontier', async () => {
    const { engine, clock: c } = await makeEngine();
    await finishTest(engine, { vocab: 4, reading: 4, listening: 4 }, 1);
    const seeded = engine.internals.srs.cards.size;
    c.advance(DAY);
    await finishTest(engine, { vocab: 1, reading: 1, listening: 1 }, 2);
    const resets = engine.internals.srs.allEvents().filter((e) => e.kind === 'reset');
    expect(resets.length).toBeGreaterThan(seeded / 3);
    const w = resets[0].cardId.split(':')[0];
    expect(engine.wordState(w).cards.find((x) => x.type === 'recog')?.state ?? 'new').toBe('new');
  });

  it('syncs seeds and the result to a second device (same lastPlacement, same seeded cards)', async () => {
    const server = new FakeServer();
    const a = await makeEngine({ server });
    const b = await makeEngine({ server, seed: 9 });
    const r = await finishTest(a.engine, { vocab: 2.5, reading: 2, listening: 3 });
    const sa = await a.engine.sync();
    expect(sa.ok).toBe(true);
    const sb = await b.engine.sync();
    expect(sb.ok).toBe(true);
    expect(b.engine.lastPlacement()).toEqual(r);
    expect((await b.engine.progress()).skills).toEqual((await a.engine.progress()).skills);
    const dump = (e: EngineImplementation) =>
      [...e.internals.srs.cards.values()]
        .map((x) => `${x.id} ${x.fsrs.state} ${x.fsrs.stability} ${x.fsrs.due.getTime()} ${x.seeded}`)
        .sort();
    expect(dump(b.engine)).toEqual(dump(a.engine));
    expect(dump(a.engine).length).toBeGreaterThan(50);
  });

  it('skips speaking without speech config (3 sections) and runs 6 read-aloud items with it', async () => {
    const off = await makeEngine();
    const p = await off.engine.placement();
    expect(p.progress().sections).toBe(3);
    const r1 = await runLearner(p, PACK, { vocab: 2, reading: 2, listening: 2 }, seededRandom(1));
    expect(r1.byKind.speak).toBe(0);
    expect((await p.finish()).skills.speaking).toBeUndefined();

    const server = new FakeServer();
    server.configured = { sync: true, speech: true, talk: false };
    const on = await makeEngine({ server });
    const q = await on.engine.placement();
    expect(q.progress().sections).toBe(4);
    const speakItems: PlacementItem[] = [];
    const r2 = await runLearner(q, PACK, { vocab: 2, reading: 2, listening: 2, speaking: 2 }, seededRandom(1), (i) => {
      if (i.kind === 'speak') speakItems.push(i);
    });
    expect(r2.byKind.speak).toBe(6);
    for (const i of speakItems)
      if (i.kind === 'speak') {
        expect(i.syl).toHaveLength([...i.target].length);
        expect(i.tones).toHaveLength([...i.target].length);
      }
    const res = await q.finish();
    expect(res.skills.speaking).toBeDefined();
    expect(res.skills.speaking!.level).toBeLessThanOrEqual(2);
  });

  it('skipping every section still finishes, without seeding unmeasured skills', async () => {
    const { engine } = await makeEngine();
    const p = await engine.placement();
    p.skipSection();
    p.skipSection();
    p.skipSection();
    expect(await p.next()).toBeNull();
    const r = await p.finish();
    expect(r.seeded).toBe(0);
    expect(seedEvents(engine)).toHaveLength(0);
    expect(r.skills.vocab.label).toContain('not tested');
    expect(r.startLevel).toBe(0);
  });
});

/* ───────────── replay and content ───────────── */

describe('placement events and the pseudoword bank', () => {
  it('replay keeps the latest result and creates no cards', () => {
    const srs = new SrsState();
    const mk = (id: string, ts: number, level: number): AnswerEvent =>
      ev({
        ts,
        cardId: `${id}:placement` as never,
        kind: 'placement',
        data: { id, finished: '', skills: { vocab: { level, label: '', measured: '' } }, seeded: 0, knownWords: 0, startLevel: 0 },
      });
    srs.load([mk('pB', 2000, 3), mk('pA', 1000, 1)]);
    expect(srs.lastPlacement!.id).toBe('pB');
    expect(srs.cards.size).toBe(0);
    srs.add([mk('pC', 500, 0)]); // older event arrives late: still pB
    expect(srs.lastPlacement!.id).toBe('pB');
    expect(isValidEvent({ ...mk('x', 1, 1), cardId: 'bad id:placement' })).toBe(false);
    expect(isValidEvent({ ...mk('x', 1, 1), cardId: 'w00001:recog' })).toBe(false);
  });

  it('loads the bank with the pack and caches it; without one the client generates a fallback', async () => {
    const { engine } = await makeEngine();
    const row = await engine.internals.db!.pack.get('current');
    expect(row?.placement?.pseudo[0].length).toBe(80);

    const noBank = placementPack({ bank: false, version: 'plc-nobank' });
    const pack = packOf({ ...noBank, chars: [] });
    expect(pack.placementBankFromPack).toBe(false);
    const bank = pack.placementBank;
    const forms = new Set(noBank.words.map((w) => w.hanzi));
    const text = noBank.sentences.map((s) => s.hanzi).join('\n');
    for (let lv = 0; lv <= 6; lv++) {
      const list = bank.pseudo[lv as 0];
      expect(list.length).toBeGreaterThanOrEqual(60);
      for (const p of list) {
        expect(forms.has(p)).toBe(false);
        expect(text.includes(p)).toBe(false);
      }
    }
    expect(fallbackBank(noBank.words, noBank.sentences)).toEqual(bank); // deterministic
    const { placement } = simPlacement(pack, { seed: 1 });
    const r = await runLearner(placement, pack, { vocab: 2, reading: 2, listening: 2 }, seededRandom(1));
    expect(r.byKind.yesno).toBeGreaterThanOrEqual(25);
  });
});

/* ───────────── Rusty ───────────── */

describe('Rusty intro', () => {
  it('grades Hard, does not count toward newPerDay, and comes back in the same session', async () => {
    const { engine, clock: c } = await makeEngine();
    const s = await engine.session('new');
    const card = (await s.next())!;
    expect(card.kind).toBe('intro');
    const res = await s.answer(card, { kind: 'intro', known: true, rusty: true });
    expect(res.grade).toBe(2);
    expect(res.again).toBe(true);
    const e = engine.internals.srs.allEvents().at(-1)!;
    expect(e).toMatchObject({ kind: 'review', grade: 2, ex: 'intro', data: { known: true, rusty: true } });
    const core = { srs: engine.internals.srs, pack: PACK, settings: () => engine.settings() };
    const b = newWordBudget(core, c.now());
    expect(b.learnedToday).toBe(0);
    expect(b.knownToday).toBe(1);
    // the learning step brings it back in this session
    const seen: string[] = [];
    for (let i = 0; i < 40; i++) {
      c.advance(MIN);
      const next = await s.next();
      if (!next) break;
      seen.push(next.cardId);
      if (next.cardId === card.cardId) break;
      await s.answer(next, next.kind === 'intro' ? { kind: 'intro', known: true } : { kind: 'flip', grade: 3, ms: 4000 });
    }
    expect(seen).toContain(card.cardId);
    // the 3 × newPerDay cap still applies: "I know it" + Rusty together
    await engine.setSettings({ newPerDay: 1 });
    expect(newWordBudget(core, c.now()).left).toBeLessThanOrEqual(Math.max(0, 3 - b.knownToday));
  });
});
