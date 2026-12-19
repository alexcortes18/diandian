// IndexedDB storage (Dexie): the answer log, device meta/settings, and the cached content pack.
import Dexie, { type Table } from 'dexie';
import type { AnswerEvent, CharInfo, Manifest, PlacementBank, Sentence, Word } from './types';

/** An answer event as stored on this device. `pending` = 1 until the server has acknowledged it. */
export interface StoredEvent extends AnswerEvent {
  pending: 0 | 1;
}

export interface MetaRow {
  key: string;
  value: unknown;
}

export interface PackRow {
  key: 'current';
  manifest: Manifest;
  words: Word[];
  sentences: Sentence[];
  chars: CharInfo[];
  /** Level-test pseudowords, when the pack has them. */
  placement?: PlacementBank;
  savedAt: number;
}

export class EngineDB extends Dexie {
  events!: Table<StoredEvent, string>;
  meta!: Table<MetaRow, string>;
  pack!: Table<PackRow, string>;

  constructor(name: string) {
    super(name);
    this.version(1).stores({
      events: 'id, ts, pending',
      meta: 'key',
      pack: 'key',
    });
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    const row = await this.meta.get(key);
    return row?.value as T | undefined;
  }

  async setMeta(key: string, value: unknown): Promise<void> {
    await this.meta.put({ key, value });
  }

  /** Strips the storage-only field. */
  static toEvent(s: StoredEvent): AnswerEvent {
    const { pending: _p, ...e } = s;
    return e;
  }
}

/** Meta keys, in one place. */
export const META = {
  deviceId: 'deviceId',
  counter: 'counter',
  settings: 'settings',
  cursor: 'syncCursor',
  lastSync: 'lastSync',
  status: 'status',
  /** The unfinished level test on this device (PlacementState in placement.ts). */
  placement: 'placement',
  /** Sentence ids used by level tests on this device → ms epoch (not served again for 30 days). */
  placementSeen: 'placementSeen',
  /** §12 Whose data this device holds: an account id, 'offline' (practised without an account) or
   *  'legacy' (the old access-code data). Unset = nobody's yet. */
  owner: 'owner',
} as const;

/** §12 Meta rows that survive a wipe (sign-out, or signing in as someone else): device identity only. */
export const META_KEPT_ON_WIPE: readonly string[] = [META.deviceId, META.counter];
