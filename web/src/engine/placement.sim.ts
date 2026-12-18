// Test-only: simulated learners for the level test (answers drawn from the model's own probabilities).
import { ContentPack, seededRandom, type PackData } from './content';
import {
  banksFor,
  ITEM_MS,
  pKnown,
  PlacementImpl,
  newPlacementState,
  type PlacementDeps,
  type PlacementState,
} from './placement';
import { meaningText } from './session';
import { SrsState } from './srs';
import type { AnswerEvent, Placement, PlacementAnswer, PlacementItem, Sentence } from './types';

export interface Truth {
  vocab: number;
  reading: number;
  listening: number;
  speaking?: number;
  /** Says "yes" to an unknown item (pseudoword or unknown word) with this probability. */
  fa?: number;
}

export interface SimRun {
  items: number;
  /** Sum of the per-item time estimates (ms). */
  estMs: number;
  byKind: Record<PlacementItem['kind'], number>;
}

/** Answers every item of `p` as a learner with true abilities `truth` would (deterministic with `rnd`). */
export async function runLearner(
  p: Placement,
  pack: ContentPack,
  truth: Truth,
  rnd: () => number,
  onItem?: (item: PlacementItem, a: PlacementAnswer) => void,
): Promise<SimRun> {
  const banks = banksFor(pack);
  const sentByHanzi = new Map<string, Sentence>();
  for (const s of pack.allSentences()) sentByHanzi.set(s.hanzi, s);
  const known = new Map<string, boolean>();
  const fa = truth.fa ?? 0.03;
  const byKind = { yesno: 0, choice: 0, listen: 0, speak: 0 };
  let items = 0;
  let estMs = 0;
  const pick4 = (right: number, k: boolean) => (k ? right : Math.floor(rnd() * 4));
  for (let guard = 0; guard < 400; guard++) {
    const item = await p.next();
    if (!item) break;
    let a: PlacementAnswer;
    switch (item.kind) {
      case 'yesno': {
        const w = pack.wordsByForm(item.hanzi).find((x) => banks.byWord.has(x.id));
        if (w) {
          const k = rnd() < pKnown(truth.vocab, banks.byWord.get(w.id)!.b);
          known.set(w.id, k);
          a = { kind: 'yesno', yes: k || rnd() < fa, ms: ITEM_MS.yesno };
        } else a = { kind: 'yesno', yes: rnd() < fa, ms: ITEM_MS.yesno };
        break;
      }
      case 'choice': {
        if (item.section === 'vocab') {
          const w = pack.wordsByForm(item.hanzi).find((x) => banks.byWord.has(x.id))!;
          a = { kind: 'choice', index: pick4(item.options.indexOf(meaningText(w)), !!known.get(w.id)), ms: ITEM_MS.choice };
        } else {
          const s = sentByHanzi.get(item.hanzi)!;
          const k = rnd() < pKnown(truth.reading, banks.bySentence.get(s.id)!.b);
          a = { kind: 'choice', index: pick4(item.options.indexOf(s.en), k), ms: ITEM_MS.choice };
        }
        break;
      }
      case 'listen': {
        const s = sentByHanzi.get(item.text)!;
        const k = rnd() < pKnown(truth.listening, banks.bySentence.get(s.id)!.b);
        a = { kind: 'choice', index: pick4(item.options.indexOf(s.en), k), ms: ITEM_MS.listen, replays: 0 };
        break;
      }
      case 'speak': {
        const s = sentByHanzi.get(item.target)!;
        const q = pKnown(truth.speaking ?? truth.reading, s.level);
        a = { kind: 'speak', score: Math.round(100 * q), tones: q, ms: ITEM_MS.speak };
        break;
      }
    }
    onItem?.(item, a);
    byKind[item.kind]++;
    estMs += ITEM_MS[item.kind];
    items++;
    await p.answer(item, a);
  }
  return { items, estMs, byKind };
}

/** A PlacementImpl on an in-memory log (no IndexedDB), for fast simulations. */
export function simPlacement(
  pack: ContentPack,
  o: { seed: number; speech?: boolean; srs?: SrsState; now?: number; state?: PlacementState } = { seed: 1 },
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
  };
  const state = o.state ?? newPlacementState(deps);
  return { placement: new PlacementImpl(deps, state), srs, saves, deps };
}

export function packOf(data: PackData): ContentPack {
  return new ContentPack(data);
}
