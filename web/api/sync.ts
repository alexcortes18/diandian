// POST /api/sync — append-only answer log shared by Alex's devices.
// Storage: one Redis list of event JSON in arrival order plus a set of seen ids, so a retried
// push never stores a duplicate. The cursor is a position in that list.
// Every cursor carries the store's epoch, so a wiped/replaced store is detected and the devices
// re-upload their full history (SyncResponse.reset).
// Per call: 1 rate-limit script + 1 epoch script + append scripts (only when there are events,
// ≤ 500 per script) + 1 read pipeline = ≤ 7 store requests.
import { randomBytes } from 'node:crypto';
import type { AnswerEvent, CardType, EventKind, Exercise, SyncRequest, SyncResponse } from '../src/engine/types.js';
import { BODY_LIMITS, HttpError, handle, ok, readJsonLimited, requireAccess, windowRules } from './_guard.js';
import { getStore, type Store } from './_store.js';

export const MAX_EVENTS = 2000;
/** Stored entries scanned per response (the response holds at most this many events). */
export const PAGE = 2000;
const LOG = 'events';

const KINDS: EventKind[] = ['review', 'peek', 'seed', 'verify', 'suspend', 'unsuspend', 'reset', 'talk', 'placement', 'mark'];
const EXERCISES: Exercise[] = ['intro', 'flip', 'cloze', 'listen', 'speak', 'write', 'verify', 'placement', 'talk'];
const CARD_TYPES: CardType[] = ['recog', 'listen', 'cloze', 'speak', 'recall', 'write', 'tone'];
const ID_RE = /^[A-Za-z0-9._:-]{1,96}$/;
const DEVICE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CARD_RE = new RegExp(`^[A-Za-z0-9_-]{1,32}:(${CARD_TYPES.join('|')})$`);
const TALK_RE = /^[A-Za-z0-9_-]{1,32}:talk$/;
const PLACEMENT_RE = /^[A-Za-z0-9_-]{1,32}:placement$/;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validates one event and returns a clean copy with only known fields, or a reason. */
export function cleanEvent(v: unknown): AnswerEvent | string {
  if (!isObj(v)) return 'not an object';
  const { id, deviceId, ts, cardId, kind, grade, ms, peeked, ex, data } = v;
  if (typeof id !== 'string' || !ID_RE.test(id)) return 'bad id';
  if (typeof deviceId !== 'string' || !DEVICE_RE.test(deviceId)) return 'bad deviceId';
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) return 'bad ts';
  if (typeof kind !== 'string' || !KINDS.includes(kind as EventKind)) return 'bad kind';
  if (typeof cardId !== 'string' || !(kind === 'talk' ? TALK_RE : kind === 'placement' ? PLACEMENT_RE : CARD_RE).test(cardId)) return 'bad cardId';
  const e: AnswerEvent = { id, deviceId, ts, cardId: cardId as AnswerEvent['cardId'], kind: kind as EventKind };
  if (grade !== undefined) {
    if (grade !== 1 && grade !== 2 && grade !== 3 && grade !== 4) return 'bad grade';
    e.grade = grade;
  } else if (kind === 'review') return 'review without grade';
  if (ms !== undefined) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'bad ms';
    e.ms = ms;
  }
  if (peeked !== undefined) {
    if (typeof peeked !== 'boolean') return 'bad peeked';
    e.peeked = peeked;
  }
  if (ex !== undefined) {
    if (typeof ex !== 'string' || !EXERCISES.includes(ex as Exercise)) return 'bad ex';
    e.ex = ex as Exercise;
  }
  if (data !== undefined) {
    if (!isObj(data)) return 'bad data';
    if (JSON.stringify(data).length > 1024) return 'data over 1 KB';
    e.data = data;
  }
  return e;
}

/** Earliest accepted event time: nothing in this app predates 2026. */
export const MIN_TS = Date.UTC(2026, 0, 1);
/** Latest accepted event time, relative to the server clock. */
export const MAX_FUTURE_MS = 24 * 3_600_000;

/** Server-side time checks (separate from `cleanEvent`, which only checks shape). */
export function checkTime(e: AnswerEvent, now: number): string | null {
  if (e.ts < MIN_TS) return 'ts before 2026';
  if (e.ts > now + MAX_FUTURE_MS) return 'ts more than a day in the future';
  return null;
}

const EPOCH_RE = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * Cursor = `c2.<epoch>.<position>`. `null` → start of the log. An old `c1.<n>` cursor has no
 * epoch, so it is treated as "unknown epoch" (the client resets). Anything else → 400.
 */
export function parseCursor(c: unknown): { epoch: string | null; n: number } {
  if (c === null || c === undefined) return { epoch: null, n: 0 };
  if (typeof c !== 'string') throw new HttpError('bad-request', 'Bad cursor.');
  const m2 = /^c2\.([A-Za-z0-9_-]{1,32})\.(\d{1,10})$/.exec(c);
  if (m2) return { epoch: m2[1], n: Number(m2[2]) };
  const m1 = /^c1\.(\d{1,10})$/.exec(c);
  if (m1) return { epoch: '', n: Number(m1[1]) };
  throw new HttpError('bad-request', 'Bad cursor.');
}
export const makeCursor = (epoch: string, n: number) => `c2.${epoch}.${n}`;

export interface SyncOptions {
  /** Epoch to create when the store has none yet (tests pass a fixed one). */
  freshEpoch?: string;
}

export async function handleSync(request: Request, store: Store | null, now: number, opts: SyncOptions = {}): Promise<Response> {
  requireAccess(request);
  const body = await readJsonLimited(request, BODY_LIMITS.sync);
  if (!store) throw new HttpError('not-configured', 'Sync storage is not set up yet.');

  // 400 only when the body itself is malformed; single bad events are refused one by one.
  if (!isObj(body)) throw new HttpError('bad-request', 'Body must be a SyncRequest object.');
  const req = body as Partial<SyncRequest>;
  if (typeof req.deviceId !== 'string' || !DEVICE_RE.test(req.deviceId)) throw new HttpError('bad-request', 'Bad deviceId.');
  if (!Array.isArray(req.events)) throw new HttpError('bad-request', 'events must be an array.');
  if (req.events.length > MAX_EVENTS) throw new HttpError('too-large', `At most ${MAX_EVENTS} events per call.`);
  const cursor = parseCursor(req.cursor);

  const events: AnswerEvent[] = [];
  const rejected: SyncResponse['rejected'] = [];
  const seen = new Set<string>();
  for (const raw of req.events) {
    const e = cleanEvent(raw);
    if (typeof e === 'string') {
      rejected.push({ id: rawId(raw), reason: e });
      continue;
    }
    const late = checkTime(e, now);
    if (late) {
      rejected.push({ id: e.id, reason: late });
      continue;
    }
    if (seen.has(e.id)) continue; // duplicate inside one request
    seen.add(e.id);
    events.push(e);
  }

  const rules = windowRules('sync', now, 30, 3000);
  const failed = await store.admit(rules);
  if (failed !== null) throw new HttpError('limit', rules[failed].message);

  const head = await store.logHead(LOG, opts.freshEpoch ?? randomBytes(9).toString('base64url'));
  if (!EPOCH_RE.test(head.epoch)) throw new Error('bad store epoch');
  if (cursor.epoch !== null && (cursor.epoch !== head.epoch || cursor.n > head.length)) {
    // The cursor belongs to an older store (wiped or replaced): nothing is stored; the client
    // marks all its events pending again and starts over from `cursor: null`.
    const reset: SyncResponse = {
      cursor: makeCursor(head.epoch, 0),
      events: [],
      more: false,
      accepted: 0,
      rejected: [],
      reset: true,
      serverTime: now,
    };
    return ok(reset);
  }

  // Write only when there is something new; the id set makes retries idempotent.
  if (events.length > 0) {
    await store.appendLog(
      LOG,
      events.map((e) => ({ id: e.id, value: JSON.stringify(e) })),
    );
  }

  const from = cursor.n;
  const { items, length } = await store.readLog(LOG, from, PAGE);
  const out: AnswerEvent[] = [];
  for (const raw of items) {
    try {
      const e = JSON.parse(raw) as AnswerEvent;
      if (e.deviceId !== req.deviceId) out.push(e);
    } catch {
      // A corrupt entry should never happen; skip it rather than block syncing forever.
    }
  }
  const next = from + items.length;
  const res: SyncResponse = {
    cursor: makeCursor(head.epoch, next),
    events: out,
    more: next < length,
    // Every valid event of the request is stored now (new, or stored by an earlier try).
    accepted: req.events.length - rejected.length,
    rejected,
    reset: false,
    serverTime: now,
  };
  return ok(res);
}

/** Best-effort id of an event that failed validation (for `rejected`). */
function rawId(v: unknown): string {
  const id = isObj(v) ? v.id : undefined;
  return typeof id === 'string' ? id.slice(0, 96) : '';
}

export function POST(request: Request): Promise<Response> {
  return handle(() => handleSync(request, getStore(), Date.now()));
}
