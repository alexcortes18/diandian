// POST /api/sync — append-only answer log shared by Alex's devices.
// Storage: one Redis list of event JSON in arrival order plus a set of seen ids, so a retried
// push never stores a duplicate. The cursor is a position in that list.
// Per call: 1 rate-limit script + 1 append script (only when there are events) + 1 read
// pipeline = ≤ 3 store requests.
import type { AnswerEvent, CardType, EventKind, Exercise, SyncRequest, SyncResponse } from '../src/engine/types.js';
import { BODY_LIMITS, HttpError, handle, ok, readJsonLimited, requireAccess, windowRules } from './_guard.js';
import { getStore, type Store } from './_store.js';

export const MAX_EVENTS = 2000;
/** Stored entries scanned per response (the response holds at most this many events). */
export const PAGE = 2000;
const LOG = 'events';

const KINDS: EventKind[] = ['review', 'peek', 'seed', 'verify', 'suspend', 'unsuspend', 'reset', 'talk'];
const EXERCISES: Exercise[] = ['intro', 'flip', 'cloze', 'listen', 'speak', 'write', 'verify', 'placement', 'talk'];
const CARD_TYPES: CardType[] = ['recog', 'listen', 'cloze', 'speak', 'recall', 'write'];
const ID_RE = /^[A-Za-z0-9._:-]{1,96}$/;
const DEVICE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CARD_RE = new RegExp(`^[A-Za-z0-9_-]{1,32}:(${CARD_TYPES.join('|')})$`);
const TALK_RE = /^[A-Za-z0-9_-]{1,32}:talk$/;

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
  if (typeof cardId !== 'string' || !(kind === 'talk' ? TALK_RE : CARD_RE).test(cardId)) return 'bad cardId';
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

export function parseCursor(c: unknown): number {
  if (c === null || c === undefined) return 0;
  if (typeof c !== 'string') throw new HttpError('bad-request', 'Bad cursor.');
  const m = /^c1\.(\d{1,10})$/.exec(c);
  if (!m) throw new HttpError('bad-request', 'Bad cursor.');
  return Number(m[1]);
}
const makeCursor = (n: number) => `c1.${n}`;

export async function handleSync(request: Request, store: Store | null, now: number): Promise<Response> {
  requireAccess(request);
  const body = await readJsonLimited(request, BODY_LIMITS.sync);
  if (!store) throw new HttpError('not-configured', 'Sync storage is not set up yet.');

  if (!isObj(body)) throw new HttpError('bad-request', 'Body must be a SyncRequest object.');
  const req = body as Partial<SyncRequest>;
  if (typeof req.deviceId !== 'string' || !DEVICE_RE.test(req.deviceId)) throw new HttpError('bad-request', 'Bad deviceId.');
  if (!Array.isArray(req.events)) throw new HttpError('bad-request', 'events must be an array.');
  if (req.events.length > MAX_EVENTS) throw new HttpError('too-large', `At most ${MAX_EVENTS} events per call.`);
  let from = parseCursor(req.cursor);

  const events: AnswerEvent[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < req.events.length; i++) {
    const e = cleanEvent(req.events[i]);
    if (typeof e === 'string') throw new HttpError('bad-request', `events[${i}]: ${e}.`);
    if (seen.has(e.id)) continue; // duplicate inside one request
    seen.add(e.id);
    events.push(e);
  }

  const rules = windowRules('sync', now, 30, 3000);
  const failed = await store.admit(rules);
  if (failed !== null) throw new HttpError('limit', rules[failed].message);

  // Write only when there is something new; the id set makes retries idempotent.
  if (events.length > 0) {
    await store.appendLog(
      LOG,
      events.map((e) => ({ id: e.id, value: JSON.stringify(e) })),
    );
  }

  let { items, length } = await store.readLog(LOG, from, PAGE);
  if (from > length) {
    // Cursor from a store that was reset: start over (the client dedupes by id).
    from = 0;
    ({ items, length } = await store.readLog(LOG, 0, PAGE));
  }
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
    cursor: makeCursor(next),
    events: out,
    more: next < length,
    // Every valid event of the request is stored now (new, or stored by an earlier try).
    accepted: req.events.length,
    serverTime: now,
  };
  return ok(res);
}

export function POST(request: Request): Promise<Response> {
  return handle(() => handleSync(request, getStore(), Date.now()));
}
