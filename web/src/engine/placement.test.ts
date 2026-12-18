// Level test (CONTRACTS §7 + §9, research §7): per-skill CEFR tests. Accuracy on simulated learners, scoring of
// every item kind (incl. Simplified → Traditional and partial word-order credit), stop rules, caps, self-rated
// speaking, pause/resume, seeding, per-skill events merged by skillLevels(), sync to a second device.
import 'fake-indexeddb/auto';
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanEvent } from '../../api/sync';
import { cefrOf, levelReached, selfRatingTheta, CAN_DO } from './cefr';
import { ContentPack, fallbackBank, seededRandom } from './content';
import { createEngine, skillLevelsOf, type EngineImplementation } from './index';
import {
  bandLabel,
  bandLevel,
  dictationScore,
  estimateSkill,
  estimateVocab,
  orderScore,
  SEED_HIGH,
  SEED_MID,
  SKILL_MAX_ITEMS,
  SKILL_MIN_ITEMS,
  SKILL_SE_STOP,
  skillBand,
  tilesOf,
  typedMatches,
  type PlacementImpl,
  type VocabLogEntry,
} from './placement';
import { packOf, runLearner, simPlacement, skillAccuracy, type SkillAccuracy, type Truth } from './placement.sim';
import { frontier, newWordBudget } from './session';
import { isValidEvent, SrsState } from './srs';
import { clock, ev, FakeServer, local, packFetch, placementPack, router, uniqueDb, ACCESS_CODE } from './testutil';
import type { AnswerEvent, Card, PlacementAnswer, PlacementItem, PlacementResult, Skill } from './types';

const DAY = 86_400_000;
const MIN = 60_000;
const engines: EngineImplementation[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose();
});

const DATA = placementPack();
const PACK = packOf({ ...DATA, chars: [] });
const S2T = DATA.placement!.s2t!;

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

const same = (theta: number, extra: Partial<Truth> = {}): Truth => ({
  vocab: theta,
  reading: theta,
  listening: theta,
  writing: theta,
  speaking: theta,
  ...extra,
});

function expectAccurate(acc: Record<number, Partial<Record<Skill, SkillAccuracy>>>) {
  for (const [theta, skills] of Object.entries(acc))
    for (const [skill, s] of Object.entries(skills)) {
      const where = `θ=${theta} ${skill} ${JSON.stringify(s)}`;
      expect(Math.abs(s.bias), where).toBeLessThanOrEqual(0.35);
      expect(s.rmse, where).toBeLessThanOrEqual(0.75);
      expect(s.within1, where).toBeGreaterThanOrEqual(0.9);
      // ≈ 5 min per skill (reading includes the ~2 min vocabulary part)
      expect(s.minutes, where).toBeLessThanOrEqual(skill === 'reading' ? 8 : 5.6);
    }
}

/* ───────────── accuracy ───────────── */

describe('simulated learners (per skill)', () => {
  it('recover θ within ±1 CEFR band for θ in {0.5, 2, 3.5} in about 5 minutes (synthetic pack)', async () => {
    const acc = await skillAccuracy(PACK, [0.5, 2, 3.5], 12);
    expectAccurate(acc);
  }, 120_000);

  const real = 'public/content/manifest.json';
  it.skipIf(!existsSync(real))('… and on the real TOCFL pack', async () => {
    const m = JSON.parse(readFileSync(real, 'utf8'));
    const j = (k: string) => JSON.parse(readFileSync(`public/content/${m.files[k]}`, 'utf8'));
    const pack = packOf({ manifest: m, words: j('words'), sentences: j('sentences'), chars: [], placement: m.files.placement ? j('placement') : undefined });
    expect(pack.placementBankFromPack).toBe(true);
    const acc = await skillAccuracy(pack, [0.5, 2, 3.5], 20);
    console.info('[placement sim, real pack]', JSON.stringify(acc));
    expectAccurate(acc);
  }, 240_000);

  it('skills are measured independently (listening ahead of reading)', async () => {
    const errs: number[] = [];
    for (let seed = 1; seed <= 8; seed++) {
      const { placement } = simPlacement(PACK, { seed, skills: ['reading', 'listening'] });
      await runLearner(placement, PACK, same(1.5, { listening: 4 }), seededRandom(seed));
      const e = placement.estimates().skills;
      errs.push(e.listening!.theta - 4);
      expect(e.reading!.theta).toBeLessThan(3);
    }
    expect(Math.abs(errs.reduce((a, b) => a + b, 0) / errs.length)).toBeLessThanOrEqual(0.5);
  });

  it('pseudoword false alarms lower the vocabulary estimate (correction on), and the formula agrees', async () => {
    let corrected = 0;
    let naive = 0;
    let faRate = 0;
    const theta = 2;
    for (let seed = 1; seed <= 12; seed++) {
      const { placement } = simPlacement(PACK, { seed, skills: ['reading'] });
      await runLearner(placement, PACK, same(theta, { fa: 0.35 }), seededRandom(seed + 99));
      const st = placement.state;
      faRate += placement.falseAlarm() / 12;
      corrected += placement.estimates().vocab.theta / 12;
      const raw: VocabLogEntry[] = st.vocab.log.map((e) => ({ ...e, r: e.r === 'no' ? 'no' : 'yes' }));
      naive += estimateVocab(raw, 0).theta / 12;
    }
    expect(faRate).toBeGreaterThan(0.2);
    expect(corrected).toBeLessThan(naive - 0.2);
    const log: VocabLogEntry[] = [0, 1, 2, 3, 4].flatMap((b) => [
      { w: `a${b}`, b, r: 'yes' as const },
      { w: `b${b}`, b: b + 0.3, r: (b < 3 ? 'yes' : 'no') as 'yes' | 'no' },
    ]);
    expect(estimateVocab(log, 0.3).theta).toBeLessThan(estimateVocab(log, 0.02).theta);
  });
});

/* ───────────── bands, caps, ranges ───────────── */

describe('CEFR bands', () => {
  it('cut rule θ ≥ L + 0.7, TOCFL → CEFR, labels', () => {
    expect(levelReached(2.69)).toBe(1);
    expect(levelReached(2.7)).toBe(2);
    expect(levelReached(-1)).toBe(0);
    expect(levelReached(9)).toBe(6);
    expect(bandLevel(3.8)).toBe(3);
    expect([0, 1, 2, 3, 4, 5, 6].map(cefrOf)).toEqual(['Pre-A1', 'Pre-A1', 'A1', 'A2', 'B1', 'B2', 'C1']);
    expect(bandLabel(3)).toBe('A2 · Level 2');
    expect(bandLabel(1, false)).toBe('Pre-A1 · Novice 2 · not tested');
  });

  it('caps writing and speaking at B1 ("B1+"), reading at C1 ("C1+"), listening above A2 provisional, ranges from θ ± SE', () => {
    const iso = '2026-12-18T10:00:00.000Z';
    const w = skillBand('writing', { theta: 6.4, se: 0.4 }, iso);
    expect(w).toMatchObject({ cefr: 'B1', level: 4, flags: ['capped'], label: 'B1+ · Level 3' });
    expect(w.range).toBeUndefined(); // both ends capped at B1
    const sp = skillBand('speaking', { theta: 5.0, se: 0.3 }, iso);
    expect(sp).toMatchObject({ cefr: 'B1', label: 'B1 · Level 3' });
    expect(sp.flags).toBeUndefined();
    const r = skillBand('reading', { theta: 7.6, se: 0.3 }, iso);
    expect(r).toMatchObject({ cefr: 'C1', flags: ['capped'], label: 'C1+ · Level 5' });
    const l = skillBand('listening', { theta: 5.0, se: 0.4 }, iso);
    expect(l).toMatchObject({ cefr: 'B1', flags: ['provisional'], range: ['A2', 'B1'] });
    const l2 = skillBand('listening', { theta: 3.9, se: 0.1 }, iso);
    expect(l2.flags).toBeUndefined();
    expect(l2.range).toBeUndefined();
    const self = skillBand('speaking', { theta: 6.2, se: 1 }, iso, { selfRated: true });
    expect(self).toMatchObject({ cefr: 'B2', flags: ['self-rated'] });
    expect(self.se).toBeUndefined();
  });

  it('a strong writer is reported as B1+ (simulation)', async () => {
    const { placement } = simPlacement(PACK, { seed: 4, skills: ['writing'] });
    await runLearner(placement, PACK, same(6.8), seededRandom(4));
    const r = await placement.finish();
    expect(r.skills.writing).toMatchObject({ cefr: 'B1', flags: ['capped'] });
  });

  it('self-rating: highest statement ticked with the easier ones (one gap allowed)', () => {
    const st = CAN_DO.reading;
    expect(selfRatingTheta([false, false, false, false, false], st)).toBeLessThan(2.7);
    expect(cefrOf(levelReached(selfRatingTheta([true, true, false, false, false], st)))).toBe('A2');
    expect(cefrOf(levelReached(selfRatingTheta([true, false, true, false, false], st)))).toBe('B1');
    expect(cefrOf(levelReached(selfRatingTheta([true, false, false, true, true], st)))).toBe('A1');
  });
});

/* ───────────── scoring of every item kind ───────────── */

describe('scoring', () => {
  it('dictation: character edit distance, punctuation ignored, Simplified input normalized (≥ 0.9 = right)', () => {
    const first = DATA.words[0].hanzi[0];
    const ref = `${first}乙丙丁戊己庚辛壬癸。`;
    expect(dictationScore(`${first}乙丙丁戊己庚辛壬癸`, ref, S2T)).toBe(1);
    expect(dictationScore(`鼀乙丙丁 戊己庚辛壬癸！`, ref, S2T)).toBe(1); // Simplified stand-in + spaces/punctuation
    expect(dictationScore(`鼀乙丙丁戊己庚辛壬癸`, ref, {})).toBe(1); // 1 wrong of 10 → 0.9 → right
    expect(dictationScore('乙丙丁戊', ref, S2T)).toBe(0.4);
    expect(dictationScore('', ref, S2T)).toBe(0);
    expect(typedMatches('鼀', [first], S2T)).toBe(true);
    expect(typedMatches('鼀', [first], { '鼀': `X${first}` })).toBe(true); // one Simplified → several Traditional
    expect(typedMatches('鼀', [first], {})).toBe(false);
  });

  it('word order: exact, any other pack sentence with the same tiles, partial credit for the longest run', () => {
    const tiles = ['我', '喜歡', '喝', '茶'];
    const ref = ['我', '喜歡', '喝', '茶'];
    expect(orderScore(tiles, [0, 1, 2, 3], ['我喜歡喝茶'], ref)).toBe(1);
    expect(orderScore(tiles, [3, 0, 1, 2], ['我喜歡喝茶', '茶我喜歡喝'], ref)).toBe(1);
    expect(orderScore(tiles, [0, 1, 3, 2], ['我喜歡喝茶'], ref)).toBeCloseTo((0.5 * 1) / 3, 2); // run 我喜歡 = 2 tiles
    expect(orderScore(tiles, [1, 2, 3, 0], ['我喜歡喝茶'], ref)).toBeCloseTo((0.5 * 2) / 3, 2);
    expect(orderScore(tiles, [3, 2, 1, 0], ['我喜歡喝茶'], ref)).toBe(0);
    expect(tilesOf(PACK.sentence(DATA.sentences[0].id)!)).toEqual(DATA.sentences[0].tokens.slice(0, -1).map((t) => t.t));
  });

  it('every item kind is served and scored through the test (right, wrong, skip)', async () => {
    const kinds = new Map<string, number[]>();
    for (const [skills, speech] of [
      [['reading'], false],
      [['listening'], false],
      [['writing'], false],
      [['speaking'], true],
    ] as [Skill[], boolean][]) {
      for (const theta of [1, 4.5]) {
        const { placement } = simPlacement(PACK, { seed: 11, skills, speech });
        let i = 0;
        for (let guard = 0; guard < 200; guard++) {
          const item = await placement.next();
          if (!item) break;
          const pend = placement.state.pending!;
          if (pend.kind !== 'skill') {
            await placement.answer(item, item.kind === 'selfrate' ? { kind: 'selfrate', can: [true, true, false, false, false] } : item.kind === 'yesno' ? { kind: 'yesno', yes: theta > 3, ms: 3000 } : { kind: 'skip' });
            continue;
          }
          const step = i++ % 6;
          const mode = step === 2 ? 1 : step === 5 ? 2 : 0; // mostly right (θ climbs to every type), some wrong, some skipped
          const a = mode === 2 ? ({ kind: 'skip' } as PlacementAnswer) : answerFor(item, pend, mode === 0);
          await placement.answer(item, a);
          const s = placement.state.sk[pend.skill]!;
          const score = pend.t === 'read' ? s.pron.at(-1)! / 100 : s.log.at(-1)!.s;
          const k = `${item.kind}:${mode}`;
          kinds.set(k, [...(kinds.get(k) ?? []), score]);
        }
      }
    }
    for (const kind of ['choice', 'gap', 'ctest', 'listen', 'transcript', 'dictation', 'pinyin', 'order', 'repeat', 'speak']) {
      expect(kinds.get(`${kind}:0`), kind).toBeDefined();
      for (const s of kinds.get(`${kind}:0`) ?? []) expect(s, `${kind} right`).toBeGreaterThanOrEqual(kind === 'repeat' || kind === 'speak' ? 0.8 : 1);
      for (const s of kinds.get(`${kind}:1`) ?? []) expect(s, `${kind} wrong`).toBeLessThan(0.6);
      for (const s of kinds.get(`${kind}:2`) ?? []) expect(s, `${kind} skip`).toBe(0);
    }
  });

  it('listening items allow 2 plays up to A2 and 1 from B1; extra replays count as wrong', async () => {
    const { placement } = simPlacement(PACK, { seed: 2, skills: ['listening'], previous: { listening: { level: 2, label: '', measured: '', theta: 2 } } });
    const plays = new Map<number, Set<number>>();
    for (let guard = 0; guard < 60; guard++) {
      const item = await placement.next();
      if (!item) break;
      const pend = placement.state.pending!;
      if (pend.kind === 'skill' && (item.kind === 'listen' || item.kind === 'transcript')) {
        const lv = PACK.sentence(pend.ref)!.level;
        plays.set(lv, new Set([...(plays.get(lv) ?? []), item.plays ?? 2]));
        const right = pend.key.kind === 'index' ? pend.key.answer : 0;
        await placement.answer(item, { kind: 'choice', index: right, ms: 9000, replays: item.plays ?? 2 });
        expect(placement.state.sk.listening!.log.at(-1)!.s).toBe(0);
      } else await placement.answer(item, { kind: 'skip' });
    }
    for (const [lv, set] of plays) expect([...set]).toEqual([lv <= 3 ? 2 : 1]);
  });
});

/** A right or wrong answer to a skill item, from the pending key (test-only). */
function answerFor(item: PlacementItem, pend: Extract<NonNullable<PlacementImpl['state']['pending']>, { kind: 'skill' }>, right: boolean): PlacementAnswer {
  const k = pend.key;
  switch (k.kind) {
    case 'index':
      return { kind: 'choice', index: right ? k.answer : (k.answer + 1) % 4, ms: 8000, replays: 0 };
    case 'texts':
      return { kind: 'typed', text: right ? k.accepted[0] : '錯錯', ms: 8000 };
    case 'dictation':
      return { kind: 'typed', text: right ? k.text : '口', ms: 8000 };
    case 'gaps':
      return { kind: 'gaps', texts: k.accepted.map((a) => (right ? a[0] : '口')), ms: 8000 };
    case 'order': {
      if (item.kind !== 'order') throw new Error();
      const used = new Set<number>();
      const order = (right ? k.ref : [...k.ref].reverse()).map((t) => {
        const i = item.tiles.findIndex((x, j) => x === t && !used.has(j));
        used.add(i);
        return i;
      });
      return { kind: 'order', order, ms: 8000 };
    }
    case 'speech':
      return right ? { kind: 'speak', score: 90, tones: 1, accuracy: 95, completeness: 100, ms: 8000 } : { kind: 'speak', score: 30, tones: 0.2, accuracy: 40, completeness: 50, ms: 8000 };
    case 'read':
      return { kind: 'speak', score: right ? 88 : 35, tones: 1, ms: 8000 };
  }
}

/* ───────────── stop rules, progress ───────────── */

describe('stop rules and progress', () => {
  it('stops at 25 items, at 5:00 of answering, or after ≥ 12 items with SE ≤ 0.5; never earlier', async () => {
    // 1) every answer takes 60 s → 5 items (5:00), the current item finishes
    const slow = simPlacement(PACK, { seed: 1, skills: ['writing'] }).placement;
    for (let guard = 0; guard < 50; guard++) {
      const item = await slow.next();
      if (!item) break;
      await slow.answer(item, item.kind === 'selfrate' ? { kind: 'selfrate', can: [true, false, false, false, false] } : { kind: 'typed', text: '口', ms: 60_000 });
    }
    expect(slow.state.sk.writing!.log).toHaveLength(5);
    // 2) quick answers: between 12 and 25 items, and SE ≤ 0.5 when it stopped before 25
    for (let seed = 1; seed <= 6; seed++) {
      const { placement } = simPlacement(PACK, { seed, skills: ['reading'] });
      await runLearner(placement, PACK, same(2.5), seededRandom(seed));
      const n = placement.state.sk.reading!.log.length;
      const ms = placement.state.sk.reading!.ms;
      expect(n).toBeGreaterThanOrEqual(Math.min(SKILL_MIN_ITEMS, Math.ceil(ms / 60_000)));
      expect(n).toBeLessThanOrEqual(SKILL_MAX_ITEMS);
      if (n < SKILL_MAX_ITEMS && ms < 5 * MIN) expect(placement.skillEstimate('reading').se).toBeLessThanOrEqual(SKILL_SE_STOP);
    }
    // 3) estimator: 30 consistent typed answers near θ shrink SE below 0.5
    const log = Array.from({ length: 30 }, (_, i) => ({ b: 3 + (i % 3) - 1, c: 0, s: i % 3 === 2 ? 0 : 1 }));
    expect(estimateSkill(log, { mean: 3, sd: 1.5 }).se).toBeLessThan(0.5);
  });

  it('progress: sections in order, per-section fraction, never decreasing, ~20 minutes for all skills', async () => {
    const { placement } = simPlacement(PACK, { seed: 3, speech: true });
    const p0 = placement.progress();
    expect(placement.state.sections).toEqual(['self', 'vocab', 'reading', 'listening', 'writing', 'speaking']);
    expect(p0).toMatchObject({ section: 'self', sectionIndex: 1, sections: 6, fraction: 0 });
    expect(p0.minutesLeft).toBeGreaterThanOrEqual(15);
    expect(p0.minutesLeft).toBeLessThanOrEqual(26);
    let last = -1;
    const run = await runLearner(placement, PACK, same(2.5), seededRandom(4), () => {
      const p = placement.progress();
      expect(p.fraction).toBeGreaterThanOrEqual(last);
      expect(p.sectionFraction).toBeGreaterThanOrEqual(0);
      expect(p.sectionFraction).toBeLessThanOrEqual(1);
      last = p.fraction;
    });
    expect(run.estMs / MIN).toBeGreaterThan(14);
    expect(run.estMs / MIN).toBeLessThan(26);
    expect(await placement.next()).toBeNull();
    expect(placement.progress()).toMatchObject({ fraction: 1, minutesLeft: 0 });
  });

  it('a retest skips the self-rating and starts from the last result', async () => {
    const { placement } = simPlacement(PACK, { seed: 3, skills: ['writing'], previous: { writing: { level: 4, label: '', measured: '', theta: 4.6 } } });
    expect(placement.state.sections).toEqual(['writing']);
    const first = (await placement.next())!;
    expect(first.section).toBe('writing');
    expect(placement.state.sk.writing!.prior).toBe(4.6);
    const pend = placement.state.pending!;
    expect(pend.kind === "skill" && Math.abs(pend.b - 3.6) < 0.8).toBe(true); // θ₀ − 1
  });

  it('ignores stale or repeated answers; next() repeats the served item', async () => {
    const { placement } = simPlacement(PACK, { seed: 2, skills: ['reading'], previous: { reading: { level: 2, label: '', measured: '', theta: 3 } } });
    const a = (await placement.next())!;
    expect(a.kind).toBe('yesno');
    expect(await placement.next()).toBe(a);
    await placement.answer(a, { kind: 'yesno', yes: false, ms: 3000 });
    await placement.answer(a, { kind: 'yesno', yes: true, ms: 3000 });
    expect(placement.state.vocab.n).toBe(1);
  });
});

/* ───────────── engine: pause/resume, seeding, sync, speaking, per-skill events ───────────── */

async function finishTest(engine: EngineImplementation, truth: Truth, seed = 1, o: { restart?: boolean; skills?: Skill[] } = {}): Promise<PlacementResult> {
  const p = await engine.placement({ restart: o.restart, skills: o.skills ?? ['reading', 'listening'] });
  await runLearner(p, PACK, truth, seededRandom(seed));
  return p.finish();
}

function seedEvents(engine: EngineImplementation): AnswerEvent[] {
  return engine.internals.srs.allEvents().filter((e) => e.kind === 'seed');
}

describe('engine level test', () => {
  it('pauses and resumes on a new engine instance (after a reload); other skills or restart replace it', async () => {
    const dbName = uniqueDb('pause');
    const a = await makeEngine({ dbName });
    expect(a.engine.placementInProgress()).toBe(false);
    const p = await a.engine.placement();
    expect(p.skills).toEqual(['reading', 'listening', 'writing', 'speaking']);
    const rnd = seededRandom(3);
    for (let n = 0; n < 12; n++) {
      const item = (await p.next())!;
      await p.answer(item, item.kind === 'yesno' ? { kind: 'yesno', yes: rnd() < 0.5, ms: 4000 } : item.kind === 'selfrate' ? { kind: 'selfrate', can: [true] } : { kind: 'skip' });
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
    expect(await b.engine.placement({ skills: ['writing', 'speaking', 'listening', 'reading'] })).toBe(q); // same skills
    await runLearner(q, PACK, same(2), seededRandom(4));
    const r = await q.finish();
    expect(r.id).toBe(p.id);
    expect(b.engine.placementInProgress()).toBe(false);
    expect(await q.finish()).toEqual(r); // idempotent
    expect(b.engine.internals.srs.allEvents().filter((e) => e.kind === 'placement')).toHaveLength(1);

    // a paused test of other skills is replaced; restart discards
    const t = await b.engine.placement({ skills: ['reading'] });
    const i1 = (await t.next())!;
    await t.answer(i1, { kind: 'yesno', yes: true, ms: 4000 });
    expect(b.engine.placementInProgress()).toBe(true);
    const w = await b.engine.placement({ skills: ['writing'] });
    expect(w.id).not.toBe(t.id);
    expect(w.skills).toEqual(['writing']);
    const u = await b.engine.placement({ restart: true });
    expect(u.id).not.toBe(w.id);
    expect(b.engine.placementInProgress()).toBe(false);
    expect(await b.engine.internals.db!.getMeta('placement')).toBeUndefined();
  });

  it('finish writes seeds per the table, one small placement event, and feeds progress', async () => {
    const { engine, clock: c } = await makeEngine();
    const now = c.now();
    const r = await finishTest(engine, same(3, { reading: 2.5, listening: 3.5 }));
    expect(JSON.stringify(r).length).toBeLessThan(1024);
    expect(r.skills.vocab!.level).toBeGreaterThanOrEqual(2);
    expect(r.skills.vocab!.words).toBeGreaterThan(100);
    expect(r.skills.speaking).toBeUndefined();
    expect(r.skills.writing).toBeUndefined();
    expect(r.skills.reading!.cefr).toBeDefined();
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
    const pe = engine.internals.srs.allEvents().find((e) => e.kind === 'placement')!;
    expect(pe.cardId).toBe(`${r.id}:placement`);
    expect(typeof cleanEvent(pe)).toBe('object');
    expect(isValidEvent(pe)).toBe(true);
    expect(engine.internals.srs.cards.has(pe.cardId as never)).toBe(false);
    const seededIds = new Set(recog.map((e) => e.cardId.split(':')[0]));
    const core = { srs: engine.internals.srs, pack: PACK };
    const front = frontier(core, 20);
    expect(front.some((w) => seededIds.has(w.id))).toBe(false);
    expect(front[0].level).toBeLessThanOrEqual(r.startLevel);
  });

  it('a full test result stays under 1 KB (the sync limit)', async () => {
    const server = new FakeServer();
    server.configured = { sync: true, speech: true, talk: false };
    const { engine } = await makeEngine({ server });
    const r = await finishTest(engine, same(4.2), 3, { skills: ['reading', 'listening', 'writing', 'speaking'] });
    expect(Object.keys(r.skills).sort()).toEqual(['listening', 'reading', 'speaking', 'vocab', 'writing']);
    expect(r.skills.speaking!.pron).toBeGreaterThan(0);
    const pe = engine.internals.srs.allEvents().find((e) => e.kind === 'placement')!;
    expect(JSON.stringify(pe.data).length).toBeLessThan(1024);
    expect(typeof cleanEvent(pe)).toBe('object');
  });

  it('per-skill retests write events with only that skill; skillLevels() merges the latest band per skill', async () => {
    const { engine, clock: c } = await makeEngine();
    const all = await finishTest(engine, same(3), 1, { skills: ['reading', 'listening', 'writing', 'speaking'] });
    expect(all.skills.speaking!.flags).toEqual(['self-rated']); // no speech key
    expect(Object.keys(all.skills).sort()).toEqual(['listening', 'reading', 'speaking', 'vocab', 'writing']);
    c.advance(DAY);
    const w = await finishTest(engine, same(1), 2, { skills: ['writing'] });
    expect(Object.keys(w.skills)).toEqual(['writing']);
    expect(w.seeded).toBe(0);
    const levels = engine.skillLevels();
    expect(levels.writing).toEqual(w.skills.writing);
    expect(levels.reading).toEqual(all.skills.reading);
    expect(levels.vocab).toEqual(all.skills.vocab);
    expect(levels.speaking).toEqual(all.skills.speaking);
    expect(engine.placementHistory().map((r) => r.id)).toEqual([all.id, w.id]);
    expect((await engine.progress()).skills.writing).toEqual(w.skills.writing);
    // old results without CEFR get one
    const old = skillLevelsOf([{ id: 'x', finished: '', skills: { reading: { level: 3, label: 'Level 2', measured: '' } }, seeded: 0, knownWords: 0, startLevel: 0 }]);
    expect(old.reading!.cefr).toBe('A2');
  });

  it('speaking: repeat-after-audio and read-aloud with the speech key; self-rated without it', async () => {
    const off = await makeEngine();
    const p = await off.engine.placement({ skills: ['speaking'] });
    const kinds: PlacementItem[] = [];
    await runLearner(p, PACK, same(3), seededRandom(1), (i) => kinds.push(i));
    expect(kinds.map((i) => i.kind)).toEqual(['selfrate', 'selfrate']);
    expect(kinds.map((i) => i.kind === 'selfrate' && i.mode)).toEqual(['production', 'interaction']);
    const r1 = await p.finish();
    expect(r1.skills.speaking).toMatchObject({ flags: ['self-rated'] });

    const server = new FakeServer();
    server.configured = { sync: true, speech: true, talk: false };
    const on = await makeEngine({ server });
    const q = await on.engine.placement({ skills: ['speaking'] });
    const items: PlacementItem[] = [];
    await runLearner(q, PACK, same(3), seededRandom(1), (i) => items.push(i));
    expect(items[0].kind).toBe('selfrate');
    const reps = items.filter((i) => i.kind === 'repeat');
    expect(reps.length).toBeGreaterThanOrEqual(8);
    expect(reps.length).toBeLessThanOrEqual(10);
    expect(items.filter((i) => i.kind === 'speak')).toHaveLength(2);
    for (const i of reps) if (i.kind === 'repeat') expect(i.syl).toHaveLength([...i.text].length);
    const r2 = await q.finish();
    expect(r2.skills.speaking!.flags ?? []).not.toContain('self-rated');
    expect(r2.skills.speaking!.pron).toBeGreaterThan(0);
  });

  it('too many pseudowords marked known → vocabulary invalid, no recog seeds', async () => {
    const { engine } = await makeEngine();
    const r = await finishTest(engine, same(3, { fa: 0.6 }), 4, { skills: ['reading'] });
    expect(r.skills.vocab!.flags).toContain('invalid');
    expect(seedEvents(engine).filter((e) => e.cardId.endsWith(':recog'))).toHaveLength(0);
    expect(r.skills.reading).toBeDefined();
  });

  it('never serves sentences of words being learned, nor items used in the last 30 days', async () => {
    const { engine, clock: c } = await makeEngine();
    const s = await engine.session('new');
    const learned: string[] = [];
    for (let i = 0; i < 3; i++) {
      const card = (await s.next())!;
      learned.push(card.word.id);
      await s.answer(card, { kind: 'intro', known: false });
    }
    s.finish();
    const banned = new Set(learned.flatMap((id) => PACK.word(id)!.sentences));
    const served = async () => {
      const p = await engine.placement({ skills: ['listening'], restart: true });
      const refs: string[] = [];
      await runLearner(p, PACK, same(2), seededRandom(7), () => {
        const pend = (p as PlacementImpl).state.pending;
        if (pend?.kind === 'skill') refs.push(pend.ref);
      });
      await p.finish();
      return refs;
    };
    const first = await served();
    for (const r of first) expect(banned.has(r)).toBe(false);
    c.advance(DAY);
    const second = await served();
    expect(second.filter((r) => first.includes(r)).length).toBeLessThanOrEqual(1);
  });

  it('a retake never touches reviewed or verified cards and does not duplicate seeds', async () => {
    const { engine, clock: c } = await makeEngine();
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
    const first = await finishTest(engine, same(3), 1);
    const seeds1 = seedEvents(engine);
    for (const id of learned) expect(seeds1.some((e) => e.cardId.startsWith(`${id}:`))).toBe(false);
    const verified = seeds1.find((e) => e.cardId.endsWith(':recog'))!.cardId;
    const vs = await engine.session('verify');
    let vcard: Card | null;
    while ((vcard = await vs.next())) {
      if (vcard.cardId === verified) break;
      vs.skip(vcard);
    }
    if (vcard) await vs.answer(vcard, { kind: 'verify', known: true });
    else engine.internals.srs.add([ev({ ts: c.now(), cardId: verified as never, kind: 'verify', grade: 3, data: { known: true } })]);
    c.advance(DAY);
    const before = new Map(learned.map((id) => [id, JSON.stringify(engine.wordState(id).cards)]));
    const second = await finishTest(engine, same(3), 2);
    expect(second.id).not.toBe(first.id);
    for (const id of learned) expect(JSON.stringify(engine.wordState(id).cards)).toBe(before.get(id));
    const seeds2 = seedEvents(engine).slice(seeds1.length);
    expect(seeds2.some((e) => e.cardId === verified)).toBe(false);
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
    await finishTest(engine, same(4), 1);
    const seeded = engine.internals.srs.cards.size;
    c.advance(DAY);
    await finishTest(engine, same(1), 2);
    const resets = engine.internals.srs.allEvents().filter((e) => e.kind === 'reset');
    expect(resets.length).toBeGreaterThan(seeded / 3);
    const w = resets[0].cardId.split(':')[0];
    expect(engine.wordState(w).cards.find((x) => x.type === 'recog')?.state ?? 'new').toBe('new');
  });

  it('syncs seeds, results and per-skill levels to a second device', async () => {
    const server = new FakeServer();
    const a = await makeEngine({ server });
    const b = await makeEngine({ server, seed: 9 });
    const r = await finishTest(a.engine, same(2.5, { listening: 3 }));
    a.clock.advance(DAY);
    const w = await finishTest(a.engine, same(2), 3, { skills: ['writing'] });
    expect((await a.engine.sync()).ok).toBe(true);
    expect((await b.engine.sync()).ok).toBe(true);
    expect(b.engine.lastPlacement()).toEqual(w);
    expect(b.engine.placementHistory()).toEqual([r, w]);
    expect(b.engine.skillLevels()).toEqual(a.engine.skillLevels());
    expect((await b.engine.progress()).skills).toEqual((await a.engine.progress()).skills);
    const dump = (e: EngineImplementation) =>
      [...e.internals.srs.cards.values()].map((x) => `${x.id} ${x.fsrs.state} ${x.fsrs.stability} ${x.fsrs.due.getTime()} ${x.seeded}`).sort();
    expect(dump(b.engine)).toEqual(dump(a.engine));
    expect(dump(a.engine).length).toBeGreaterThan(50);
  });

  it('skipping every section still finishes, without bands or seeds for unmeasured skills', async () => {
    const { engine } = await makeEngine();
    const p = await engine.placement();
    for (let i = 0; i < 6; i++) p.skipSection();
    expect(await p.next()).toBeNull();
    const r = await p.finish();
    expect(r.seeded).toBe(0);
    expect(seedEvents(engine)).toHaveLength(0);
    expect(r.skills).toEqual({});
    expect(r.startLevel).toBe(0);
  });
});

/* ───────────── replay and content ───────────── */

describe('placement events and the pseudoword bank', () => {
  it('replay keeps the latest result and the history, and creates no cards', () => {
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
    expect(srs.placements.map((r) => r.id)).toEqual(['pA', 'pB']);
    expect(srs.cards.size).toBe(0);
    srs.add([mk('pC', 500, 0)]); // older event arrives late: still pB, history re-sorted
    expect(srs.lastPlacement!.id).toBe('pB');
    expect(srs.placements.map((r) => r.id)).toEqual(['pC', 'pA', 'pB']);
    expect(isValidEvent({ ...mk('x', 1, 1), cardId: 'bad id:placement' })).toBe(false);
    expect(isValidEvent({ ...mk('x', 1, 1), cardId: 'w00001:recog' })).toBe(false);
  });

  it('loads the bank (with s2t) with the pack; without one the client generates a fallback', async () => {
    const { engine } = await makeEngine();
    const row = await engine.internals.db!.pack.get('current');
    expect(row?.placement?.pseudo[0].length).toBe(80);
    expect(row?.placement?.s2t).toEqual(S2T);

    const noBank = placementPack({ bank: false, version: 'plc-nobank' });
    const pack: ContentPack = packOf({ ...noBank, chars: [] });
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
    const { placement } = simPlacement(pack, { seed: 1, skills: ['reading'] });
    const r = await runLearner(placement, pack, same(2), seededRandom(1));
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
    await engine.setSettings({ newPerDay: 1 });
    expect(newWordBudget(core, c.now()).left).toBeLessThanOrEqual(Math.max(0, 3 - b.knownToday));
  });
});
