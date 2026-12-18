// Test-only: simulated learners for the level test (answers drawn from the model's own probabilities).
import { cefrAt, cefrIndex, cefrMidTheta, SKILL_CAP } from './cefr';
import { ContentPack, seededRandom, type PackData } from './content';
import {
  banksFor,
  ITEM_MS,
  pKnown,
  PlacementImpl,
  newPlacementState,
  SKILL_SLOPE,
  sigmoid,
  type PlacementDeps,
  type PlacementState,
} from './placement';
import { meaningText } from './session';
import { SrsState } from './srs';
import type { AnswerEvent, Placement, PlacementAnswer, PlacementItem, Skill, SkillBand } from './types';

export interface Truth {
  vocab: number;
  reading: number;
  listening: number;
  writing?: number;
  speaking?: number;
  /** Says "yes" to an unknown item (pseudoword or unknown word) with this probability. */
  fa?: number;
  /** Self-rating noise (θ units, uniform ±). Default 0.5. */
  selfNoise?: number;
}

export interface SimRun {
  items: number;
  /** Sum of the per-item time estimates (ms). */
  estMs: number;
  byKind: Record<PlacementItem['kind'], number>;
  /** Estimated ms per section. */
  bySection: Partial<Record<PlacementItem['section'], number>>;
}

type PendingSkill = Extract<NonNullable<PlacementState['pending']>, { kind: 'skill' }>;

/** Answers every item of `p` as a learner with true abilities `truth` would (deterministic with `rnd`). */
export async function runLearner(
  p: Placement,
  pack: ContentPack,
  truth: Truth,
  rnd: () => number,
  onItem?: (item: PlacementItem, a: PlacementAnswer) => void,
): Promise<SimRun> {
  const banks = banksFor(pack);
  const known = new Map<string, boolean>();
  const fa = truth.fa ?? 0.03;
  const noise = truth.selfNoise ?? 0.5;
  const byKind = Object.fromEntries(Object.keys(ITEM_MS).map((k) => [k, 0])) as Record<PlacementItem['kind'], number>;
  const bySection: SimRun['bySection'] = {};
  let items = 0;
  let estMs = 0;
  const thetaOf = (skill: Skill) => truth[skill] ?? truth.reading;
  for (let guard = 0; guard < 600; guard++) {
    const item = await p.next();
    if (!item) break;
    const ms = ITEM_MS[item.kind];
    const pend = p instanceof PlacementImpl ? p.state.pending : null;
    let a: PlacementAnswer = { kind: 'skip' };
    if (item.kind === 'yesno') {
      const w = pack.wordsByForm(item.hanzi).find((x) => banks.byWord.has(x.id));
      if (w) {
        const k = rnd() < pKnown(truth.vocab, banks.byWord.get(w.id)!.b);
        known.set(w.id, k);
        a = { kind: 'yesno', yes: k || rnd() < fa, ms };
      } else a = { kind: 'yesno', yes: rnd() < fa, ms };
    } else if (item.kind === 'choice' && item.section === 'vocab') {
      const w = pack.wordsByForm(item.hanzi).find((x) => banks.byWord.has(x.id))!;
      const right = item.options.indexOf(meaningText(w));
      a = { kind: 'choice', index: known.get(w.id) ? right : Math.floor(rnd() * 4), ms };
    } else if (item.kind === 'selfrate') {
      const theta = thetaOf(item.skill);
      a = { kind: 'selfrate', can: item.statements.map((s) => cefrMidTheta(s.cefr) <= theta + (rnd() * 2 - 1) * noise), ms };
    } else if (pend && pend.kind === 'skill') {
      a = answerSkill(item, pend, thetaOf(pend.skill), rnd, ms);
    }
    onItem?.(item, a);
    byKind[item.kind]++;
    bySection[item.section] = (bySection[item.section] ?? 0) + ms;
    estMs += ms;
    items++;
    await p.answer(item, a);
  }
  return { items, estMs, byKind, bySection };
}

function answerSkill(item: PlacementItem, pend: PendingSkill, theta: number, rnd: () => number, ms: number): PlacementAnswer {
  const p = sigmoid(SKILL_SLOPE * (theta - pend.b));
  const knows = rnd() < p;
  const k = pend.key;
  switch (k.kind) {
    case 'index':
      return { kind: 'choice', index: knows ? k.answer : Math.floor(rnd() * 4), ms, replays: 0 };
    case 'texts':
      return { kind: 'typed', text: knows ? k.accepted[0] : '錯', ms };
    case 'dictation':
      // each character right with probability p (soft score with mean ≈ p)
      return { kind: 'typed', text: [...k.text].map((c) => (/\p{Script=Han}/u.test(c) && rnd() >= p ? '口' : c)).join(''), ms };
    case 'gaps':
      return { kind: 'gaps', texts: k.accepted.map((acc) => (rnd() < p ? acc[0] : '')), ms };
    case 'order': {
      if (item.kind !== 'order') return { kind: 'skip' };
      if (knows) {
        const used = new Set<number>();
        const order = k.ref.map((t) => {
          const i = item.tiles.findIndex((x, j) => x === t && !used.has(j));
          used.add(i);
          return i;
        });
        return { kind: 'order', order, ms };
      }
      const order = item.tiles.map((_, i) => i);
      for (let i = order.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      return { kind: 'order', order, ms };
    }
    case 'speech': {
      let right = 0;
      for (let i = 0; i < 10; i++) if (rnd() < p) right++;
      const q = Math.sqrt(right / 10) * 100;
      return { kind: 'speak', score: Math.round(q), tones: right / 10, accuracy: q, completeness: q, ms };
    }
    case 'read':
      return { kind: 'speak', score: Math.round(100 * p), tones: p, ms };
  }
}

/** A PlacementImpl on an in-memory log (no IndexedDB), for fast simulations. */
export function simPlacement(
  pack: ContentPack,
  o: {
    seed: number;
    speech?: boolean;
    srs?: SrsState;
    now?: number;
    state?: PlacementState;
    skills?: Skill[];
    previous?: Partial<Record<Skill | 'vocab', SkillBand>>;
  } = { seed: 1 },
) {
  const srs = o.srs ?? new SrsState();
  const random = seededRandom(o.seed * 7919 + 17);
  let n = 0;
  const now = o.now ?? Date.UTC(2026, 11, 18, 10);
  const saves: (PlacementState | null)[] = [];
  const deps: PlacementDeps = {
    srs,
    pack,
    now: () => now,
    random,
    speechConfigured: () => !!o.speech,
    save: async (st) => {
      saves.push(st ? JSON.parse(JSON.stringify(st)) : null);
    },
    appendMany: async (events) => {
      srs.add(events.map((e) => ({ id: `${e.ts.toString(36)}-sim-${++n}`, deviceId: 'sim', ...e }) as AnswerEvent));
    },
    onFinished: () => undefined,
    previous: () => o.previous ?? {},
  };
  const state = o.state ?? newPlacementState(deps, o.skills);
  return { placement: new PlacementImpl(deps, state), srs, saves, deps };
}

export function packOf(data: PackData): ContentPack {
  return new ContentPack(data);
}

export interface SkillAccuracy {
  /** Mean of θ̂ − θ. */
  bias: number;
  rmse: number;
  /** Share of runs whose CEFR band is within ±1 band of the true band (after caps). */
  within1: number;
  /** Share of runs with exactly the true band. */
  exact: number;
  /** Mean estimated minutes for the skill (its section, plus vocabulary for reading). */
  minutes: number;
  /** Mean items answered. */
  items: number;
}

/** Runs `seeds` single-skill tests per true θ (same θ for every skill) and reports accuracy per skill. */
export async function skillAccuracy(
  pack: ContentPack,
  thetas: number[],
  seeds: number,
  skills: Skill[] = ['reading', 'listening', 'writing', 'speaking'],
): Promise<Record<number, Partial<Record<Skill, SkillAccuracy>>>> {
  const out: Record<number, Partial<Record<Skill, SkillAccuracy>>> = {};
  for (const theta of thetas) {
    out[theta] = {};
    for (const skill of skills) {
      const errs: number[] = [];
      let within = 0;
      let exact = 0;
      let ms = 0;
      let items = 0;
      for (let seed = 1; seed <= seeds; seed++) {
        const { placement } = simPlacement(pack, { seed, speech: skill === 'speaking', skills: [skill] });
        const truth: Truth = { vocab: theta, reading: theta, listening: theta, writing: theta, speaking: theta };
        const run = await runLearner(placement, pack, truth, seededRandom(seed * 31 + 7));
        const e = placement.estimates().skills[skill];
        if (!e) continue;
        errs.push(e.theta - theta);
        const cap = cefrIndex(SKILL_CAP[skill]);
        const est = Math.min(cap, cefrIndex(cefrAt(e.theta)));
        const tru = Math.min(cap, cefrIndex(cefrAt(theta)));
        if (Math.abs(est - tru) <= 1) within++;
        if (est === tru) exact++;
        ms += (run.bySection[skill] ?? 0) + (skill === 'reading' ? (run.bySection.vocab ?? 0) : 0);
        items += e.n;
      }
      const n = Math.max(1, errs.length);
      out[theta][skill] = {
        bias: round2(errs.reduce((a, b) => a + b, 0) / n),
        rmse: round2(Math.sqrt(errs.reduce((a, b) => a + b * b, 0) / n)),
        within1: round2(within / n),
        exact: round2(exact / n),
        minutes: round2(ms / n / 60_000),
        items: round2(items / n),
      };
    }
  }
  return out;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}
