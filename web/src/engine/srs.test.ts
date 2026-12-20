import { describe, expect, it } from 'vitest';
import { State } from 'ts-fsrs';
import {
  capForPeek,
  cmpEvents,
  formatInterval,
  outcomeGrade,
  retrievability,
  SrsState,
} from './srs';
import { ev } from './testutil';
import type { AnswerEvent, CardId, Grade } from './types';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 1, 12);

function snapshot(s: SrsState) {
  const cards = [...s.cards.values()]
    .map((c) => ({
      id: c.id,
      due: c.fsrs.due.getTime(),
      s: c.fsrs.stability,
      d: c.fsrs.difficulty,
      state: c.fsrs.state,
      reps: c.fsrs.reps,
      lapses: c.fsrs.lapses,
      susp: c.suspended,
      seeded: c.seeded,
      verified: c.verified,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const words = [...s.wordsRec.entries()].sort().map(([k, v]) => [k, v.peeks.join(','), v.peekedSinceReview]);
  return JSON.stringify({ cards, words });
}

/** A pseudo-random but reproducible log over `nWords` words. */
function randomLog(n: number, nWords: number, seed = 1, devices = ['a', 'b']): AnswerEvent[] {
  let x = seed;
  const rnd = () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
  const out: AnswerEvent[] = [];
  let ts = T0;
  for (let i = 0; i < n; i++) {
    ts += Math.floor(rnd() * 3_600_000);
    const w = `w${String(Math.floor(rnd() * nWords)).padStart(5, '0')}`;
    const type = (['recog', 'recog', 'listen', 'cloze'] as const)[Math.floor(rnd() * 4)];
    const r = rnd();
    const dev = devices[i % devices.length];
    const id = `${ts.toString(36)}-${dev}-${i}`;
    if (r < 0.08) out.push({ id, deviceId: dev, ts, cardId: `${w}:recog`, kind: 'peek' });
    else out.push({ id, deviceId: dev, ts, cardId: `${w}:${type}` as CardId, kind: 'review', grade: (1 + Math.floor(rnd() * 4)) as Grade, ex: 'flip', ms: 5000 });
  }
  return out;
}

describe('replay', () => {
  it('is deterministic regardless of input order, and incremental = full', () => {
    const log = randomLog(3000, 60);
    const a = new SrsState();
    a.load(log);
    const shuffled = log.slice().reverse();
    const b = new SrsState();
    b.load(shuffled);
    expect(snapshot(b)).toBe(snapshot(a));

    const c = new SrsState();
    for (const e of log) c.add([e]); // in order → incremental
    expect(c.fullReplays).toBe(0);
    expect(snapshot(c)).toBe(snapshot(a));
  });

  it('orders by (ts, id) and breaks ties by id', () => {
    const e1 = ev({ id: 'b', ts: 5, cardId: 'w1:recog' });
    const e2 = ev({ id: 'a', ts: 5, cardId: 'w1:recog' });
    expect(cmpEvents(e2, e1)).toBeLessThan(0);
    const s1 = new SrsState();
    s1.load([
      { ...e1, grade: 1 },
      { ...e2, grade: 4 },
    ]);
    const s2 = new SrsState();
    s2.load([
      { ...e2, grade: 4 },
      { ...e1, grade: 1 },
    ]);
    expect(snapshot(s1)).toBe(snapshot(s2));
    expect(s1.allEvents().map((e) => e.id)).toEqual(['a', 'b']);
  });

  it('does a full replay only when an event lands before the latest applied one', () => {
    const log = randomLog(400, 20);
    const s = new SrsState();
    s.load(log.slice(0, 200));
    const before = s.fullReplays;
    s.add(log.slice(200, 300)); // later events → incremental
    expect(s.fullReplays).toBe(before);
    s.add([log[300], log[50]]); // log[50] is a duplicate → ignored, still incremental
    expect(s.fullReplays).toBe(before);
    const late = { ...log[10], id: 'late-event' }; // older timestamp, new id
    s.add([late]);
    expect(s.fullReplays).toBe(before + 1);
    const ref = new SrsState();
    ref.load([...log.slice(0, 301), late]);
    expect(snapshot(s)).toBe(snapshot(ref));
  });

  it('ignores duplicate ids and invalid events', () => {
    const e = ev({ ts: T0, cardId: 'w00001:recog', grade: 3, ex: 'intro' });
    const s = new SrsState();
    s.load([e, { ...e }, { ...e, grade: 1 } /* same id, different payload */]);
    expect(s.size).toBe(1);
    expect(s.add([e])).toBe(0);
    expect(s.add([{ ...e, id: 'x', cardId: 'bad' as CardId }])).toBe(0);
    expect(s.add([{ ...e, id: 'y', ts: NaN }])).toBe(0);
    expect(s.card('w00001', 'recog')!.fsrs.reps).toBe(1);
  });

  it('peek marks the word until the next review; peeks create no card', () => {
    const s = new SrsState();
    s.add([ev({ ts: T0, cardId: 'w00002:recog', kind: 'peek' })]);
    expect(s.card('w00002', 'recog')).toBeUndefined();
    expect(s.wordsRec.get('w00002')!.peekedSinceReview).toBe(true);
    s.add([ev({ ts: T0 + 1000, cardId: 'w00002:recog', grade: 2 })]);
    expect(s.wordsRec.get('w00002')!.peekedSinceReview).toBe(false);
  });

  it('seed, verify, suspend, unsuspend, reset', () => {
    const s = new SrsState();
    s.add([ev({ ts: T0, cardId: 'w00003:recog', kind: 'seed', data: { stability: 30, difficulty: 4, due: T0 + 30 * DAY } })]);
    let c = s.card('w00003', 'recog')!;
    expect(c.seeded).toBe(true);
    expect(c.verified).toBe(false);
    expect(c.fsrs.state).toBe(State.Review);
    expect(c.fsrs.stability).toBe(30);
    s.add([ev({ ts: T0 + DAY, cardId: 'w00003:recog', kind: 'verify', grade: 3, data: { known: true } })]);
    c = s.card('w00003', 'recog')!;
    expect(c.verified).toBe(true);
    expect(c.fsrs.state).toBe(State.Review);
    s.add([ev({ ts: T0 + 2 * DAY, cardId: 'w00003:recog', kind: 'suspend' })]);
    expect(s.card('w00003', 'recog')!.suspended).toBe(true);
    s.add([ev({ ts: T0 + 3 * DAY, cardId: 'w00003:recog', kind: 'unsuspend' })]);
    expect(s.card('w00003', 'recog')!.suspended).toBe(false);
    s.add([ev({ ts: T0 + 4 * DAY, cardId: 'w00003:recog', kind: 'reset' })]);
    c = s.card('w00003', 'recog')!;
    expect(c.fsrs.state).toBe(State.New);
    expect(c.seeded).toBe(false);
    // verify "no" goes back to (re)learning
    s.add([ev({ ts: T0 + 5 * DAY, cardId: 'w00004:recog', kind: 'seed', data: { stability: 10, difficulty: 5, due: T0 + 9 * DAY } })]);
    s.add([ev({ ts: T0 + 6 * DAY, cardId: 'w00004:recog', kind: 'verify', grade: 1, data: { known: false } })]);
    expect(s.card('w00004', 'recog')!.fsrs.state).toBe(State.Relearning);
    expect(s.card('w00004', 'recog')!.verified).toBe(false);
  });

  it('retrievability falls with time', () => {
    const s = new SrsState();
    s.add([ev({ ts: T0, cardId: 'w00005:recog', kind: 'seed', data: { stability: 10, difficulty: 5, due: T0 + 10 * DAY } })]);
    const f = s.card('w00005', 'recog')!.fsrs;
    expect(retrievability(f, T0)).toBeCloseTo(1, 5);
    expect(retrievability(f, T0 + 10 * DAY)).toBeCloseTo(0.9, 2);
    expect(retrievability(f, T0 + 40 * DAY)).toBeLessThan(0.85);
  });
});

describe('grades', () => {
  it('maps outcomes per the contract table', () => {
    const cloze = { kind: 'cloze' as const };
    const listen = { kind: 'listen' as const };
    expect(outcomeGrade({ kind: 'intro' }, { kind: 'intro', known: false })).toBe(3);
    expect(outcomeGrade({ kind: 'intro' }, { kind: 'intro', known: true })).toBe(4);
    expect(outcomeGrade({ kind: 'flip' }, { kind: 'flip', grade: 2, ms: 1 })).toBe(2);
    expect(outcomeGrade(cloze, { kind: 'choice', correct: false, ms: 1000 })).toBe(1);
    expect(outcomeGrade(cloze, { kind: 'choice', correct: false, ms: 1000, dontKnow: true })).toBe(1);
    expect(outcomeGrade({ kind: 'tone', word: { tones: [4, 5] } }, { kind: 'tone', picked: [], ms: 1000, dontKnow: true })).toBe(1);
    expect(outcomeGrade({ kind: 'tone', word: { tones: [] } }, { kind: 'tone', picked: [], ms: 1000, dontKnow: true })).toBe(1);
    expect(outcomeGrade(cloze, { kind: 'choice', correct: true, ms: 1000 })).toBe(3);
    expect(outcomeGrade(cloze, { kind: 'choice', correct: true, ms: 1000, hint: true })).toBe(2);
    expect(outcomeGrade(cloze, { kind: 'choice', correct: true, ms: 15_001 })).toBe(2);
    expect(outcomeGrade(cloze, { kind: 'choice', correct: true, ms: 500 })).toBe(3); // never Easy
    expect(outcomeGrade(listen, { kind: 'choice', correct: true, ms: 2000, replays: 0 })).toBe(4);
    expect(outcomeGrade(listen, { kind: 'choice', correct: true, ms: 3000, replays: 0 })).toBe(3);
    expect(outcomeGrade(listen, { kind: 'choice', correct: true, ms: 2000, replays: 1 })).toBe(3);
    expect(outcomeGrade(listen, { kind: 'choice', correct: true, ms: 2000, replays: 2 })).toBe(2);
    expect(outcomeGrade(listen, { kind: 'choice', correct: true, ms: 2000, slow: true })).toBe(2);
    expect(outcomeGrade(listen, { kind: 'choice', correct: false, ms: 2000 })).toBe(1);
    const sp = (score: number, tones: number) => outcomeGrade({ kind: 'speak' }, { kind: 'speak', score, tones, ms: 1 });
    expect(sp(59, 1)).toBe(1);
    expect(sp(95, 0.4)).toBe(1);
    expect(sp(70, 1)).toBe(2);
    expect(sp(95, 0.7)).toBe(2);
    expect(sp(80, 0.9)).toBe(3);
    expect(sp(92, 0.9)).toBe(3);
    expect(sp(90, 1)).toBe(4);
    expect(outcomeGrade({ kind: 'verify' }, { kind: 'verify', known: true })).toBe(3);
    expect(outcomeGrade({ kind: 'verify' }, { kind: 'verify', known: false })).toBe(1);
  });

  it('caps at Hard when peeked', () => {
    expect(capForPeek(4, true)).toEqual({ grade: 2, capped: true });
    expect(capForPeek(3, true)).toEqual({ grade: 2, capped: true });
    expect(capForPeek(2, true)).toEqual({ grade: 2, capped: false });
    expect(capForPeek(1, true)).toEqual({ grade: 1, capped: false });
    expect(capForPeek(4, false)).toEqual({ grade: 4, capped: false });
  });

  it('formats intervals', () => {
    expect(formatInterval(30_000)).toBe('1m');
    expect(formatInterval(10 * 60_000)).toBe('10m');
    expect(formatInterval(5 * 3_600_000)).toBe('5h');
    expect(formatInterval(3 * DAY)).toBe('3d');
    expect(formatInterval(62 * DAY)).toBe('2mo');
    expect(formatInterval(548 * DAY)).toBe('1.5y');
  });
});

describe('performance', () => {
  it('replays 100k events in < 1.5 s and applies one event in < 20 ms', () => {
    const log = randomLog(100_000, 3000, 7);
    const s = new SrsState();
    const t0 = performance.now();
    s.load(log);
    const replayMs = performance.now() - t0;
    console.info(`[perf] replay 100k events: ${replayMs.toFixed(0)} ms`);
    expect(replayMs).toBeLessThan(1500);

    const last = s.lastEvent!;
    const e: AnswerEvent = { id: 'zz-new', deviceId: 'a', ts: last.ts + 1000, cardId: 'w00001:recog', kind: 'review', grade: 3 };
    const t1 = performance.now();
    s.add([e]);
    const oneMs = performance.now() - t1;
    console.info(`[perf] incremental apply: ${oneMs.toFixed(2)} ms`);
    expect(oneMs).toBeLessThan(20);
  });
});
