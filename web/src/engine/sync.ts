// Sync client: POST /api/sync (push pending local events, pull other devices' events) and
// GET /api/status. Never throws; offline-safe; backs off on errors (CONTRACTS §2–§4).
// Both send the session token as `Authorization: Bearer <token>` (§12).
import { EngineDB, META, type StoredEvent } from './db';
import { isValidEvent } from './srs';
import type { AnswerEvent, StatusResponse, SyncRequest, SyncResponse, SyncResult } from './types';

export const MAX_BATCH = 2000;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 30 * 60_000;
export const NOT_CONFIGURED_WAIT_MS = 30 * 60_000;
/** §13 The account waits for approval: automatic syncs try again on the normal cadence (not a failure backoff). */
export const PENDING_RETRY_MS = 5 * 60_000;
const MAX_ROUNDS = 200;
/** A server clock this far from the device clock means one of them is wrong (CONTRACTS §2). */
export const MAX_CLOCK_SKEW_MS = 24 * 3_600_000;

export function isOnline(): boolean {
  const nav = (globalThis as { navigator?: { onLine?: boolean } }).navigator;
  return nav?.onLine !== false;
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`;
}

export interface SyncDeps {
  db: EngineDB;
  fetch: typeof fetch;
  apiBase: string;
  now(): number;
  deviceId: string;
  /** §12 The session token (null = signed out of the server: no server calls). */
  token(): string | null;
  /** §12 The server answered 401 for this token (session ended or revoked). */
  unauthorized?(token: string): void;
  /** Called with pulled events that were new to this device (already stored). */
  receive(events: AnswerEvent[]): void;
}

/** §12 `Authorization` header for a session token. */
export function bearer(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

type Failure = NonNullable<SyncResult['error']>;

export class SyncClient {
  private readonly d: SyncDeps;
  private cursor: string | null = null;
  private last: SyncResult | null = null;
  private inFlight: Promise<SyncResult> | null = null;
  private failures = 0;
  private nextAllowed = 0;
  /** Token the server rejected (401): automatic syncs stop until the token changes. */
  private rejectedToken: string | null = null;
  private batch = MAX_BATCH;
  /** Bumped by reset(): a sync started before a wipe must not write into the wiped device. */
  private gen = 0;

  constructor(deps: SyncDeps) {
    this.d = deps;
  }

  async init(): Promise<void> {
    try {
      this.cursor = (await this.d.db.getMeta<string>(META.cursor)) ?? null;
      this.last = (await this.d.db.getMeta<SyncResult>(META.lastSync)) ?? null;
    } catch {
      // keep defaults
    }
  }

  lastSync(): SyncResult | null {
    return this.last;
  }

  /** Earliest time an automatic sync may run (backoff). */
  get retryAt(): number {
    return this.nextAllowed;
  }

  resetBackoff(): void {
    this.failures = 0;
    this.nextAllowed = 0;
    this.rejectedToken = null;
  }

  /**
   * §12 Forgets everything about the server log (the device's data was wiped): cursor, last result,
   * backoff. A sync still in flight finishes without writing anything (its result is dropped).
   */
  reset(): void {
    this.gen++;
    this.cursor = null;
    this.last = null;
    this.batch = MAX_BATCH;
    this.inFlight = null;
    this.resetBackoff();
  }

  /** §12 Drops a sync in flight (its result is not stored), keeping the cursor: the token changed. */
  abort(): void {
    this.gen++;
    this.inFlight = null;
  }

  /** Automatic trigger: respects backoff and a rejected token. Returns null when skipped. */
  auto(): Promise<SyncResult | null> {
    if (this.inFlight) return this.inFlight;
    const token = this.d.token();
    if (!token || token === this.rejectedToken) return Promise.resolve(null);
    if (this.d.now() < this.nextAllowed) return Promise.resolve(null);
    if (!isOnline()) return Promise.resolve(null);
    return this.sync();
  }

  /** Manual sync: runs now (coalesced with one already running). Never throws. */
  sync(): Promise<SyncResult> {
    if (!this.inFlight) {
      const gen = this.gen;
      const p: Promise<SyncResult> = this.run(gen)
        .catch((): SyncResult => (gen === this.gen ? this.fail('server', 0, 0) : stale()))
        .finally(() => {
          if (this.inFlight === p) this.inFlight = null;
        });
      this.inFlight = p;
    }
    return this.inFlight;
  }

  private async run(gen: number): Promise<SyncResult> {
    const token = this.d.token();
    if (!token) return this.fail('unauthorized', 0, 0, false);
    if (!isOnline()) return this.fail('offline', 0, 0, false);
    /** The device was wiped (reset()) while this sync ran: write nothing more. */
    const gone = () => gen !== this.gen;

    let pushed = 0;
    let pulled = 0;
    let resets = 0;
    let serverTime: number | null = null;
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const pending = await this.d.db.events.where('pending').equals(1).limit(this.batch).toArray();
      if (gone()) return stale();
      pending.sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1));
      const body: SyncRequest = {
        deviceId: this.d.deviceId,
        cursor: this.cursor,
        events: pending.map(EngineDB.toEvent),
      };
      let res: Response;
      try {
        res = await this.d.fetch(joinUrl(this.d.apiBase, '/api/sync'), {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...bearer(token) },
          body: JSON.stringify(body),
        });
      } catch {
        if (gone()) return stale();
        return this.fail('offline', pushed, pulled);
      }
      if (gone()) return stale();
      if (res.status === 401) {
        this.rejectedToken = token;
        const r = this.fail('unauthorized', pushed, pulled, false);
        this.d.unauthorized?.(token);
        return r;
      }
      if (res.status === 413 && this.batch > 50) {
        this.batch = Math.max(50, Math.floor(this.batch / 2));
        continue;
      }
      if (res.status === 403) {
        // §13 `pending`: the admin hasn't approved this account yet. Nothing was stored; the events stay pending
        // here and go up with the first sync after approval. Not a failure: no backoff growth, no sign-out.
        const code = await res
          .json()
          .then((j: { error?: { code?: unknown } } | null) => j?.error?.code)
          .catch(() => undefined);
        if (gone()) return stale();
        if (code === 'pending') {
          this.failures = 0;
          this.nextAllowed = this.d.now() + PENDING_RETRY_MS;
          return this.fail('pending', pushed, pulled, false);
        }
        return this.fail('server', pushed, pulled);
      }
      if (res.status === 503) {
        this.failures++;
        this.nextAllowed = this.d.now() + NOT_CONFIGURED_WAIT_MS;
        return this.fail('not-configured', pushed, pulled, false);
      }
      if (!res.ok) return this.fail('server', pushed, pulled);

      let data: SyncResponse;
      try {
        data = (await res.json()) as SyncResponse;
      } catch {
        if (gone()) return stale();
        return this.fail('server', pushed, pulled);
      }
      if (gone()) return stale();
      if (!data || typeof data.cursor !== 'string' || !Array.isArray(data.events)) {
        return this.fail('server', pushed, pulled);
      }
      if (typeof data.serverTime === 'number' && Number.isFinite(data.serverTime)) serverTime = data.serverTime;

      if (data.reset === true) {
        // The server's store was wiped or replaced: re-upload the whole local history (ours and
        // what we pulled from other devices) and pull from the start. Once per sync() call, so a
        // misbehaving server cannot loop us.
        if (resets++ > 0) return this.fail('server', pushed, pulled);
        console.warn('sync: the server store was reset; re-uploading the full local history');
        await this.d.db.events.toCollection().modify({ pending: 1 });
        if (gone()) return stale();
        this.cursor = null;
        await this.d.db.setMeta(META.cursor, null);
        continue;
      }

      // Acknowledge what we sent (the server stores append-only and dedupes by id). Events it
      // rejected are acknowledged too: they stay local only and never block later pushes.
      if (Array.isArray(data.rejected) && data.rejected.length) {
        const sample = data.rejected.slice(0, 5).map((r) => `${r.id}: ${r.reason}`).join('; ');
        console.warn(`sync: the server rejected ${data.rejected.length} event(s); kept on this device only (${sample})`);
      }
      if (pending.length) {
        await this.d.db.events
          .where('id')
          .anyOf(pending.map((e) => e.id))
          .modify({ pending: 0 });
        if (gone()) return stale();
      }
      // Store events that are new to this device.
      const incoming = data.events.filter(isValidEvent);
      let fresh: AnswerEvent[] = [];
      if (incoming.length) {
        const existing = await this.d.db.events.bulkGet(incoming.map((e) => e.id));
        if (gone()) return stale();
        const seen = new Set<string>();
        fresh = incoming.filter((e, i) => {
          if (existing[i] || seen.has(e.id)) return false;
          seen.add(e.id);
          return true;
        });
        if (fresh.length) {
          await this.d.db.events.bulkPut(fresh.map((e): StoredEvent => ({ ...stripExtra(e), pending: 0 })));
          if (gone()) return stale();
        }
      }
      this.cursor = data.cursor;
      await this.d.db.setMeta(META.cursor, this.cursor);
      if (gone()) return stale();
      if (fresh.length) this.d.receive(fresh);
      pushed += pending.length;
      pulled += fresh.length;

      if (!data.more && pending.length < this.batch) break;
    }

    this.failures = 0;
    this.nextAllowed = 0;
    const now = this.d.now();
    if (serverTime !== null && Math.abs(serverTime - now) > MAX_CLOCK_SKEW_MS) {
      // Synced fine, but this device's clock is off by more than a day: its new answers would be
      // refused by the server (or sort wrongly). Surface it; keep working locally.
      const hours = Math.round((now - serverTime) / 3_600_000);
      console.warn(`sync: this device's clock is ${hours > 0 ? hours + ' h ahead of' : -hours + ' h behind'} the server`);
      this.last = { ok: false, pushed, pulled, at: now, error: 'server' };
    } else {
      this.last = { ok: true, pushed, pulled, at: now };
    }
    await this.d.db.setMeta(META.lastSync, this.last).catch(() => undefined);
    return this.last;
  }

  /** Records a failure; `backoff` = exponential backoff for automatic retries. */
  private fail(error: Failure, pushed: number, pulled: number, backoff = true): SyncResult {
    if (backoff) {
      this.failures++;
      const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (this.failures - 1));
      this.nextAllowed = this.d.now() + wait;
    }
    const result: SyncResult = { ok: false, pushed, pulled, at: this.last?.at ?? null, error };
    this.last = result;
    void this.d.db.setMeta(META.lastSync, result).catch(() => undefined);
    return result;
  }
}

/** Result of a sync the device's wipe overtook: nothing was kept, nothing to report. */
function stale(): SyncResult {
  return { ok: false, pushed: 0, pulled: 0, at: null, error: 'unauthorized' };
}

/** Keeps only AnswerEvent fields (drops anything a server might add). */
function stripExtra(e: AnswerEvent): AnswerEvent {
  const out: AnswerEvent = { id: e.id, deviceId: e.deviceId, ts: e.ts, cardId: e.cardId, kind: e.kind };
  if (e.grade !== undefined) out.grade = e.grade;
  if (e.ms !== undefined) out.ms = e.ms;
  if (e.peeked !== undefined) out.peeked = e.peeked;
  if (e.ex !== undefined) out.ex = e.ex;
  if (e.data !== undefined) out.data = e.data;
  return out;
}

export type StatusFetch =
  | { ok: true; data: StatusResponse }
  | { ok: false; error: 'offline' | 'unauthorized' | 'server' };

/** GET /api/status with the session token (§12). Never throws. */
export async function fetchStatus(
  fetchFn: typeof fetch,
  apiBase: string,
  token: string,
  timeoutMs = 5_000,
): Promise<StatusFetch> {
  if (!isOnline()) return { ok: false, error: 'offline' };
  try {
    const res = await withTimeout(fetchFn(joinUrl(apiBase, '/api/status'), { headers: bearer(token) }), timeoutMs);
    if (res.status === 401) return { ok: false, error: 'unauthorized' };
    if (!res.ok) return { ok: false, error: 'server' };
    const data = (await res.json()) as StatusResponse;
    if (!data || typeof data !== 'object' || !data.configured) return { ok: false, error: 'server' };
    return { ok: true, data };
  } catch {
    return { ok: false, error: 'offline' };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
