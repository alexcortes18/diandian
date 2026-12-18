// Learning-logic attacks. Run: npx vitest run --config review/vitest.config.ts review/logic
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { createEngine, type EngineImplementation } from '../src/engine';
import { SrsState, cmpEvents } from '../src/engine/srs';
import { clock, ev, local, router, uniqueDb } from '../src/engine/testutil';
import type { AnswerEvent } from '../src/engine/types';

const engines: EngineImplementation[] = [];
afterEach(() => { for (const e of engines.splice(0)) e.dispose(); });
const DAY = 86_400_000;
async function mkEngine(c: ReturnType<typeof clock>, over = {}) {
  const e = createEngine({ fetch: router(null), dbName: uniqueDb('lg'), now: c.now, autoSync: false, random: () => 0.5, ...over });
  engines.push(e); await e.init(); return e;
}
const snap = (s: SrsState) => JSON.stringify([...s.cards.values()].map((c) => [c.id, c.fsrs.due.getTime(), c.fsrs.stability, c.fsrs.difficulty, c.fsrs.state, c.fsrs.reps]).sort());

describe('replay determinism', () => {
  it('any permutation / chunking of the same events gives the same state; tie on ts broken by id', () => {
    const base = local(2026, 12, 1, 9);
    const evs: AnswerEvent[] = [];
    for (let i = 0; i < 300; i++) evs.push(ev({ ts: base + Math.floor(i / 3) * 40_000, id: `${i % 7}-${i}`, cardId: `w0000${(i % 5) + 1}:recog`, kind: 'review', grade: ((i * 7) % 4 + 1) as 1 | 2 | 3 | 4, deviceId: i % 2 ? 'a' : 'b' }));
    const ref = new SrsState(); ref.load(evs);
    for (let k = 0; k < 20; k++) {
      const shuffled = [...evs].sort(() => Math.random() - 0.5);
      const s = new SrsState(); s.load(shuffled);
      expect(snap(s)).toBe(snap(ref));
      const inc = new SrsState(); // arrives in 3 random chunks, out of order
      const cut = [...shuffled]; const a = cut.splice(0, 100), b = cut.splice(0, 100);
      inc.add(a); inc.add(b); inc.add(cut);
      expect(snap(inc)).toBe(snap(ref));
    }
  });
  it('ids compare by UTF-16 code unit: same on every device', () => { expect(cmpEvents(ev({ ts: 1, id: 'a', cardId: 'w1:recog' }), ev({ ts: 1, id: 'B', cardId: 'w1:recog' }))).toBeGreaterThan(0); });
});

describe('peek cap', () => {
  it('peek → next review of ANY card of that word capped at Hard (grade 2, peeked:true); one review clears it', async () => {
    const c = clock(local(2026, 12, 18, 9)); const e = await mkEngine(c);
    const s = await e.session('new'); const card = (await s.next())!;
    await s.answer(card, { kind: 'intro', known: false });
    const wid = card.word.id;
    c.advance(DAY * 5); // recog stable enough? make due
    await e.peek(wid, 'reading');
    const r = await e.session('review'); const f = await r.next();
    if (f) {
      const res = await r.answer(f, { kind: 'flip', grade: 4, ms: 1000 });
      expect(res.grade).toBe(2); expect(res.capped).toBe(true);
      const last = e.internals.srs.lastEvent!; expect(last.peeked).toBe(true); expect(last.grade).toBe(2);
    }
  });
  it('FINDING: "I know it" on a verify card after a peek stays UNverified (grade 2 < 3) → card keeps being a verify card', () => {
    const base = local(2026, 12, 1, 9); const s = new SrsState();
    s.load([
      ev({ ts: base, id: 'a-1', cardId: 'w00001:recog', kind: 'seed', data: { stability: 30, difficulty: 5, due: base + 30 * DAY } }),
      ev({ ts: base + DAY, id: 'a-2', cardId: 'w00001:recog', kind: 'peek', data: { context: 'x' } }),
      ev({ ts: base + 2 * DAY, id: 'a-3', cardId: 'w00001:recog', kind: 'verify', grade: 2, peeked: true, data: { known: true } }), // what engine writes: capped 3→2
    ]);
    expect(s.card('w00001', 'recog')!.verified).toBe(true); // FAILS: false
  });
});

describe('session flow', () => {
  it('Again/learning card comes back in the same session; skip leaves the card due and logs nothing', async () => {
    const c = clock(local(2026, 12, 18, 9)); const e = await mkEngine(c);
    const s = await e.session('new');
    const first = (await s.next())!;
    const res = await s.answer(first, { kind: 'intro', known: false });
    expect(res.again).toBe(true);
    const sizeBefore = e.internals.srs.size;
    const second = (await s.next())!; // another new word first (learning step is 10 min away) or the learning card
    s.skip(second);
    expect(e.internals.srs.size).toBe(sizeBefore);
  });
  it('double answer on the same served card writes TWO reviews (no idempotence guard in the engine)', async () => {
    const c = clock(local(2026, 12, 18, 9)); const e = await mkEngine(c);
    const s = await e.session('new'); const card = (await s.next())!;
    await Promise.all([s.answer(card, { kind: 'intro', known: false }), s.answer(card, { kind: 'intro', known: false })]);
    const n = [...e.internals.srs.allEvents()].filter((x) => x.kind === 'review').length;
    expect(n).toBe(1); // FAILS: 2 (UI guards with `busy` state; the engine itself does not)
  });
  it('new-word budget: 20/day, "I know it" does not consume it but 3×20 total cap holds', async () => {
    const c = clock(local(2026, 12, 18, 9)); const e = await mkEngine(c);
    const s = await e.session('new'); let learned = 0, known = 0;
    for (let i = 0; i < 100; i++) { const card = await s.next(); if (!card) break; if (card.kind !== 'intro') { await s.answer(card, { kind: 'flip', grade: 3 }); continue; } const k = i % 2 === 0; await s.answer(card, { kind: 'intro', known: k }); k ? known++ : learned++; }
    console.info({ learned, known });
    expect(learned).toBeLessThanOrEqual(20);
  });
});
