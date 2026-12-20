// createEngine(): the single object screens talk to (types.ts `Engine`).
import { ContentPack, EMPTY_MANIFEST, loadContent } from './content';
import { EngineDB, META, META_KEPT_ON_WIPE } from './db';
import { displaySupport, peeksInWindow, supportFor as tableSupport } from './ruby';
import { aiAllowed, buildPlan, createSession, forecast, LEARN_AHEAD_MS, studied, type AnswerResult, type Core } from './session';
import { deckOverview, emptyOverview, funStats, matchRound as buildMatchRound, topicsOf } from './cards';
import {
  answerXp,
  capForPeek,
  CARD_TYPES,
  exerciseFor,
  nextCombo,
  TALK_ID,
  formatInterval,
  outcomeGrade,
  SrsState,
  stateName,
} from './srs';
import { studyDay, weekDays } from './day';
import { fetchStatus, isOnline, SyncClient } from './sync';
import { ALL_SKILLS, isPlacementState, newPlacementState, PlacementImpl, REUSE_DAYS, type PlacementDeps, type PlacementState } from './placement';
import { skillLevelsOf } from './cefr';
export { skillLevelsOf } from './cefr';
import {
  LEVEL_NAMES,
  type Account,
  type AnswerEvent,
  type Card,
  type CardId,
  type CharInfo,
  type Deck,
  type DeckOverview,
  type Engine,
  type FunStats,
  type MatchRound,
  type LevelIndex,
  type LevelProgress,
  type Manifest,
  type Outcome,
  type Placement,
  type PlacementResult,
  type Progress,
  type Sentence,
  type Session,
  type SessionMode,
  type Skill,
  type SkillBand,
  type SessionSummary,
  type Settings,
  type StatusResponse,
  type Support,
  type SyncResult,
  type TalkId,
  type TodayPlan,
  type Token,
  type Word,
  type WordState,
  THEMES,
} from './types';
import { State } from 'ts-fsrs';

export interface EngineOptions {
  /** Where the content pack is served. Default "/content/". */
  contentBase?: string;
  /** Prefix for /api/*. Default "" (same origin). */
  apiBase?: string;
  fetch?: typeof fetch;
  /** IndexedDB name. Default "diandian". */
  dbName?: string;
  now?: () => number;
  /** Randomness for option shuffling and distractor choice. Default Math.random. */
  random?: () => number;
  /** Sync automatically (start, background, after sessions, every 5 min, after 20 events). Default: in browsers. */
  autoSync?: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  readingMode: 'auto',
  script: 'pinyin',
  newPerDay: 20,
  dailyMinutes: 60,
  writing: false,
  aiEnabled: true,
  audioRate: 1,
  accessCode: null,
  token: null,
  account: null,
  dailyCards: 50,
  onboarded: false,
  name: null,
  wordColors: true,
  theme: 'paper',
};

/** §12 Daily goal choices (cards answered per day). */
export const DAILY_CARDS_CHOICES: readonly number[] = [20, 30, 50, 75, 100, 150];
/** §12 How long signIn / signOut wait for their sync before going on (the sync keeps running after signIn). */
export const SIGN_IN_SYNC_MS = 4_000;
export const SIGN_OUT_SYNC_MS = 2_000;

export const AUTO_SYNC_EVERY_MS = 5 * 60_000;
export const AUTO_SYNC_AFTER_EVENTS = 20;
export const STATUS_TTL_MS = 5 * 60_000;
export const PEEK_DEDUPE_MS = 30_000;
const MARK_CONTEXT_MAX = 120;

export type EngineImplementation = Engine & {
  /** Stops timers and listeners, closes IndexedDB. */
  dispose(): void;
  /** Diagnostics for tests. */
  readonly internals: { srs: SrsState; sync: SyncClient | null; db: EngineDB | null; deviceId: string; owner: string | null };
};

export function createEngine(opts: EngineOptions = {}): EngineImplementation {
  return new EngineImpl(opts);
}

/** The last /api/status answer, for the token it was fetched with (§12). */
interface StatusCache {
  token: string;
  data: StatusResponse | null;
  at: number;
}

class EngineImpl implements Engine {
  private readonly opts: Required<Omit<EngineOptions, 'autoSync'>> & { autoSync: boolean };
  private db: EngineDB | null = null;
  private pack: ContentPack | null = null;
  private readonly srs = new SrsState();
  private syncClient: SyncClient | null = null;
  private settingsVal: Settings = { ...DEFAULT_SETTINGS };
  private deviceId = '';
  private counter = 0;
  private pendingCount = 0;
  private statusCache: StatusCache | null = null;
  private statusRefresh: Promise<void> | null = null;
  private initPromise: Promise<void> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly cleanups: (() => void)[] = [];
  private disposed = false;
  private readonly core: Core;
  /** The unfinished level test saved on this device (loaded at init). */
  private placementSaved: PlacementState | null = null;
  /** The level test object handed out by placement() (same object while it runs). */
  private placementLive: PlacementImpl | null = null;
  /** Sentence ids recently used by level tests on this device. */
  private placementSeen: Record<string, number> = {};
  /** §12 Whose data this device holds (META.owner): an account id, 'offline', 'legacy', or null = nobody's. */
  private owner: string | null = null;

  constructor(o: EngineOptions) {
    const f = o.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    this.opts = {
      contentBase: o.contentBase ?? '/content/',
      apiBase: o.apiBase ?? '',
      fetch: f as typeof fetch,
      dbName: o.dbName ?? 'diandian',
      now: o.now ?? Date.now,
      random: o.random ?? Math.random,
      autoSync: o.autoSync ?? (typeof window !== 'undefined' && typeof document !== 'undefined'),
    };
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    this.core = {
      get srs() {
        return self.srs;
      },
      get pack() {
        return self.requirePack();
      },
      now: () => this.opts.now(),
      random: () => this.opts.random(),
      settings: () => this.settingsVal,
      status: () => this.statusCache?.data ?? null,
      answer: (card, outcome, ms, ctx) => this.answerCard(card, outcome, ms, ctx),
      sessionFinished: (s) => this.onSessionFinished(s),
    };
  }

  get internals() {
    return { srs: this.srs, sync: this.syncClient, db: this.db, deviceId: this.deviceId, owner: this.owner };
  }

  /* ───────────── init ───────────── */

  init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInit().catch((e) => {
        this.initPromise = null;
        throw e;
      });
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    const db = new EngineDB(this.opts.dbName);
    await db.open();
    this.db = db;

    let deviceId = await db.getMeta<string>(META.deviceId);
    if (!deviceId) {
      deviceId = randomId();
      await db.setMeta(META.deviceId, deviceId);
    }
    this.deviceId = deviceId;
    this.counter = (await db.getMeta<number>(META.counter)) ?? 0;
    const stored = await db.getMeta<Partial<Settings>>(META.settings);
    this.settingsVal = sanitizeSettings({ ...DEFAULT_SETTINGS, ...(stored ?? {}) });
    const status = await db.getMeta<StatusCache>(META.status);
    if (status && this.settingsVal.token && status.token === this.settingsVal.token) this.statusCache = status;
    const saved = await db.getMeta<unknown>(META.placement).catch(() => undefined);
    this.placementSaved = isPlacementState(saved) && !saved.result ? saved : null;
    const seen = await db.getMeta<Record<string, number>>(META.placementSeen).catch(() => undefined);
    this.placementSeen = seen && typeof seen === 'object' ? seen : {};

    this.pack = (await loadContent(db, this.opts.fetch, this.opts.contentBase)).pack;

    const rows = await db.events.toArray();
    this.pendingCount = 0;
    const events = rows.map((r) => {
      if (r.pending) this.pendingCount++;
      return EngineDB.toEvent(r);
    });
    this.srs.load(events);
    // Never reuse a counter value, even if the stored counter lagged behind.
    for (const e of events) {
      if (e.deviceId !== deviceId) continue;
      const n = Number(e.id.slice(e.id.lastIndexOf('-') + 1));
      if (Number.isFinite(n) && n > this.counter) this.counter = n;
    }

    // §12 Whose data is this? Set once: the signed-in account, the old access-code data, or offline practice.
    const owner = await db.getMeta<string>(META.owner).catch(() => undefined);
    if (typeof owner === 'string' && owner) this.owner = owner;
    else {
      const s = this.settingsVal;
      this.owner = s.token && s.account ? s.account.id : s.accessCode ? 'legacy' : rows.length ? 'offline' : null;
      if (this.owner) await db.setMeta(META.owner, this.owner).catch(() => undefined);
    }

    this.syncClient = new SyncClient({
      db,
      fetch: this.opts.fetch,
      apiBase: this.opts.apiBase,
      now: () => this.opts.now(),
      deviceId,
      token: () => this.settingsVal.token,
      unauthorized: (token) => this.onUnauthorized(token),
      receive: (evts) => {
        this.srs.add(evts);
        this.emit();
      },
    });
    await this.syncClient.init();

    this.emit();
    if (this.opts.autoSync) this.startAutoSync();
  }

  private requirePack(): ContentPack {
    if (!this.pack) throw new Error('engine.init() has not finished');
    return this.pack;
  }

  get manifest(): Manifest {
    return this.pack?.manifest ?? EMPTY_MANIFEST;
  }

  /* ───────────── content ───────────── */

  word(id: string): Word | undefined {
    return this.pack?.word(id);
  }
  sentence(id: string): Sentence | undefined {
    return this.pack?.sentence(id);
  }
  words(level: LevelIndex): Word[] {
    return this.pack?.words(level) ?? [];
  }
  search(q: string): Word[] {
    return this.pack?.search(q, 50) ?? [];
  }
  audioUrl(item: Word | Sentence): string | null {
    if (!item.audio) return null;
    return this.pack ? this.pack.audioUrl(item) : null;
  }
  tokenize(text: string): Token[] {
    return this.pack ? this.pack.tokenize(text) : [{ t: text }];
  }
  char(c: string): CharInfo | undefined {
    return this.pack?.char(c);
  }

  /* ───────────── plan and sessions ───────────── */

  async today(): Promise<TodayPlan> {
    await this.init();
    await this.ensureStatus();
    return buildPlan(this.core);
  }

  async session(mode: SessionMode, opts?: { deck?: Deck; size?: number }): Promise<Session> {
    await this.init();
    if (mode === 'speaking' || mode === 'mixed') await this.ensureStatus();
    return createSession(this.core, mode, opts);
  }

  /** ⑧ Match pairs from words answered in the last ~30 minutes (fallback: recent learning words). */
  matchRound(n = 5): MatchRound | null {
    if (!this.pack) return null;
    return buildMatchRound(this.core, n);
  }

  /** XP, streak and today's best combo (§10), from the replayed log. */
  fun(): FunStats {
    return funStats(this.core);
  }

  /** Topics that have words, in list order (the "By topic" deck). */
  topics(): { topic: string; words: number }[] {
    return this.pack ? topicsOf(this.pack) : [];
  }

  /** §11 Anki-style counts for every deck (Home, Cards tab). */
  decks(): DeckOverview {
    if (!this.pack) return emptyOverview();
    const plan = buildPlan(this.core);
    return deckOverview(this.core, { due: plan.due, newLeft: plan.newLeft });
  }

  /* ───────────── support ───────────── */

  supportFor(wordId: string): Support {
    return displaySupport(this.settingsVal.readingMode, tableSupport(this.srs, wordId, this.opts.now()));
  }

  async peek(wordId: string, context: string): Promise<void> {
    await this.init();
    const now = this.opts.now();
    const rec = this.srs.wordsRec.get(wordId);
    const lastPeek = rec?.peeks[rec.peeks.length - 1];
    // Repeated taps in one reading count once (unless the word was reviewed in between).
    if (rec?.peekedSinceReview && lastPeek !== undefined && now - lastPeek >= 0 && now - lastPeek < PEEK_DEDUPE_MS) return;
    await this.append({
      id: this.nextId(now),
      deviceId: this.deviceId,
      ts: now,
      cardId: `${wordId}:recog`,
      kind: 'peek',
      data: { context: String(context ?? '').slice(0, 120) },
    });
  }

  /**
   * Know / Don't know mark (CONTRACTS §8). Know on a word without a started card = "I know it" (Easy intro),
   * unless today's 3 × newPerDay intro cap is used up (the mark is still recorded). Know on a card: no schedule
   * change. Don't know: front of the New words frontier, or (started card) next grade capped at Hard and a
   * Review card due now. Repeating the current mark with nothing in between writes nothing.
   */
  async mark(wordId: string, known: boolean, context: string): Promise<void> {
    await this.init();
    if (!this.pack?.word(wordId)) return;
    const now = this.opts.now();
    const rec = this.srs.wordsRec.get(wordId);
    const recog = this.srs.card(wordId, 'recog');
    const started = !!recog && recog.fsrs.state !== State.New;
    // Same mark again with no review since: nothing changes (except a Know whose intro the cap blocked before).
    const unchanged = rec?.mark === (known ? 'known' : 'unknown') && rec.markTs >= rec.lastReviewTs;
    const intro = known && !started && !recog?.suspended && this.introCapLeft(now) > 0;
    if (unchanged && !intro) return;
    const data: Record<string, unknown> = { known, context: String(context ?? '').slice(0, MARK_CONTEXT_MAX) };
    if (intro) data.intro = true;
    await this.append({
      id: this.nextId(now),
      deviceId: this.deviceId,
      ts: now,
      cardId: `${wordId}:recog`,
      kind: 'mark',
      data,
    });
  }

  markOf(wordId: string): 'known' | 'unknown' | null {
    return this.srs.wordsRec.get(wordId)?.mark ?? null;
  }

  /** Intros still allowed today under the 3 × newPerDay cap (CONTRACTS §3). */
  private introCapLeft(now: number): number {
    const npd = Math.max(0, Math.floor(this.settingsVal.newPerDay));
    const s = this.srs.days.get(studyDay(now));
    return 3 * npd - (s?.intros ?? 0) - (s?.introsKnown ?? 0);
  }

  wordState(wordId: string): WordState {
    const now = this.opts.now();
    const m = this.srs.byWord.get(wordId);
    const cards: WordState['cards'] = [];
    if (m)
      for (const t of CARD_TYPES) {
        const c = m.get(t);
        if (!c) continue;
        cards.push({
          type: t,
          state: stateName(c.fsrs),
          due: c.fsrs.due.getTime(),
          stability: c.fsrs.stability,
          suspended: c.suspended,
        });
      }
    return {
      wordId,
      support: tableSupport(this.srs, wordId, now),
      cards,
      peeks7d: peeksInWindow(this.srs.wordsRec.get(wordId)?.peeks ?? [], now),
    };
  }

  /* ───────────── answers ───────────── */

  private nextId(ts: number): string {
    this.counter++;
    return `${ts.toString(36)}-${this.deviceId}-${this.counter}`;
  }

  /** Persists many local events in one transaction (placement seeds), applies them, notifies once. */
  private async appendMany(partials: Omit<AnswerEvent, 'id' | 'deviceId'>[]): Promise<void> {
    if (!partials.length) return;
    const events: AnswerEvent[] = partials.map((p) => ({ id: this.nextId(p.ts), deviceId: this.deviceId, ...p }));
    const db = this.db;
    if (db) {
      try {
        await db.transaction('rw', db.events, db.meta, async () => {
          await db.events.bulkPut(events.map((e) => ({ ...e, pending: 1 as const })));
          await db.meta.put({ key: META.counter, value: this.counter });
        });
      } catch (err) {
        console.warn('[engine] could not store events', err);
      }
    }
    this.srs.add(events);
    this.pendingCount += events.length;
    this.emit();
    if (this.opts.autoSync && this.pendingCount >= AUTO_SYNC_AFTER_EVENTS) void this.autoSync();
  }

  /** Persists a local event, applies it, notifies. Keeps working (in memory) if storage fails. */
  private async append(e: AnswerEvent): Promise<void> {
    const db = this.db;
    if (db) {
      try {
        await db.transaction('rw', db.events, db.meta, async () => {
          await db.events.put({ ...e, pending: 1 });
          await db.meta.put({ key: META.counter, value: this.counter });
        });
      } catch (err) {
        console.warn('[engine] could not store event', err);
      }
    }
    this.srs.add([e]);
    this.pendingCount++;
    this.emit();
    if (this.opts.autoSync && this.pendingCount >= AUTO_SYNC_AFTER_EVENTS) void this.autoSync();
  }

  private async answerCard(
    card: Card,
    outcome: Outcome,
    measuredMs: number | undefined,
    ctx?: { combo: number },
  ): Promise<AnswerResult> {
    if (card.kind === 'read' && card.practice) return this.answerPractice(card, outcome, measuredMs, ctx);
    const now = this.opts.now();
    const wordId = card.word.id;
    const peeked = !!this.srs.wordsRec.get(wordId)?.peekedSinceReview;
    const { grade, capped } = capForPeek(outcomeGrade(card, outcome), peeked);
    const before = tableSupport(this.srs, wordId, now);
    const ms = 'ms' in outcome && typeof outcome.ms === 'number' ? outcome.ms : measuredMs;

    const e: AnswerEvent = {
      id: this.nextId(now),
      deviceId: this.deviceId,
      ts: now,
      cardId: card.cardId as CardId,
      kind: card.kind === 'verify' ? 'verify' : 'review',
      grade,
      ex: exerciseFor(card.kind),
    };
    if (ms !== undefined && Number.isFinite(ms)) e.ms = Math.max(0, Math.round(ms));
    if (peeked) e.peeked = true;
    const data = outcomeData(outcome);
    // "I know it" after a peek is graded Hard, so it counts as a normal (learned) intro.
    if (data && card.kind === 'intro' && capped) data.known = false;
    const intro = card.kind === 'intro';
    const prevCombo = ctx && Number.isFinite(ctx.combo) ? Math.max(0, Math.floor(ctx.combo)) : 0;
    // Right answer, independent of speed (a slow right answer is graded Hard but still counts for combo and XP).
    const right =
      outcome.kind === 'choice' ? outcome.correct
      : outcome.kind === 'build' ? outcome.correct
      : outcome.kind === 'verify' ? outcome.known
      : grade >= 3;
    const combo = nextCombo(prevCombo, intro, grade, right);
    const extra: Record<string, unknown> = { ...(data ?? {}) };
    // The Cards kinds log as the nearest exercise; their own kind goes in data.k.
    if (e.ex !== card.kind) extra.k = card.kind;
    // ⑫ the sentence shown (sentence rotation on every device)
    if (card.kind === 'read') extra.s = card.sentence.id;
    // The in-session combo after this answer, so XP replays the same on every device (§10).
    if (ctx && !intro) {
      extra.combo = combo;
      extra.ok = right;
    }
    if (Object.keys(extra).length) e.data = extra;
    const xp = answerXp({ intro, known: !!extra.known, rusty: !!extra.rusty, grade, combo: ctx && !intro ? combo : 0, right: ctx && !intro ? right : undefined });
    await this.append(e);

    const type = card.cardId.slice(card.cardId.lastIndexOf(':') + 1);
    const rec = this.srs.card(wordId, type as never);
    const due = rec ? rec.fsrs.due.getTime() : now;
    const learning = !!rec && (rec.fsrs.state === State.Learning || rec.fsrs.state === State.Relearning);
    const after = tableSupport(this.srs, wordId, now);
    return {
      grade,
      capped,
      due,
      interval: formatInterval(due - now),
      faded: before !== 'none' && after === 'none',
      again: learning && due - now <= LEARN_AHEAD_MS,
      xp,
      combo,
    };
  }

  /**
   * ⑫ Extra reading (Read sentences deck, nothing due): a `practice` event. It counts for the day (daily goal,
   * minutes, XP, combo) and rotates the sentence, but changes no schedule: no FSRS review, no burying, the peek
   * cap and marks stay as they were.
   */
  private async answerPractice(
    card: Extract<Card, { kind: 'read' }>,
    outcome: Outcome,
    measuredMs: number | undefined,
    ctx?: { combo: number },
  ): Promise<AnswerResult> {
    const now = this.opts.now();
    const grade = outcomeGrade(card, outcome);
    const right = grade >= 3;
    const prevCombo = ctx && Number.isFinite(ctx.combo) ? Math.max(0, Math.floor(ctx.combo)) : 0;
    const combo = nextCombo(prevCombo, false, grade, right);
    const ms = 'ms' in outcome && typeof outcome.ms === 'number' ? outcome.ms : measuredMs;
    const e: AnswerEvent = {
      id: this.nextId(now),
      deviceId: this.deviceId,
      ts: now,
      cardId: card.cardId as CardId,
      kind: 'practice',
      ex: 'read',
      data: { s: card.sentence.id, ok: right, ...(ctx ? { combo } : {}) },
    };
    if (ms !== undefined && Number.isFinite(ms)) e.ms = Math.max(0, Math.round(ms));
    const xp = answerXp({ intro: false, grade, combo: ctx ? combo : 0, right });
    await this.append(e);
    const due = this.srs.card(card.word.id, 'recog')?.fsrs.due.getTime() ?? now;
    return { grade, capped: false, due, interval: formatInterval(Math.max(0, due - now)), faded: false, again: false, xp, combo };
  }

  /* ───────────── placement (level test, CONTRACTS §7) ───────────── */

  async placement(opts: { restart?: boolean; skills?: Skill[] } = {}): Promise<Placement> {
    await this.init();
    await this.ensureStatus();
    const want = opts.skills?.length ? ALL_SKILLS.filter((s) => opts.skills!.includes(s)) : null;
    const same = (st: PlacementState) => !want || (st.skills.length === want.length && want.every((s) => st.skills.includes(s)));
    const live = this.placementLive;
    if (live && !live.state.result && !opts.restart && same(live.state)) return live;
    let state: PlacementState | null = null;
    if (!opts.restart) {
      const saved = await this.db?.getMeta<unknown>(META.placement).catch(() => undefined);
      if (isPlacementState(saved) && !saved.result) state = saved;
      else if (this.placementSaved) state = this.placementSaved;
      // A paused test of other skills is replaced by the one asked for.
      if (state && !same(state)) state = null;
    }
    if (!state) {
      if (this.placementSaved || live) await this.savePlacement(null);
      state = newPlacementState(this.placementDeps, want ?? ALL_SKILLS);
    }
    this.placementLive = new PlacementImpl(this.placementDeps, state);
    return this.placementLive;
  }

  placementInProgress(): boolean {
    return !!this.placementSaved;
  }

  lastPlacement(): PlacementResult | null {
    return this.srs.lastPlacement;
  }

  placementHistory(): PlacementResult[] {
    return this.srs.placements.slice();
  }

  skillLevels(): Partial<Record<Skill | 'vocab', SkillBand>> {
    return skillLevelsOf(this.srs.placements);
  }

  private get placementDeps(): PlacementDeps {
    return {
      srs: this.srs,
      pack: this.requirePack(),
      now: () => this.opts.now(),
      random: () => this.opts.random(),
      speechConfigured: () => !!this.statusCache?.data?.configured.speech && aiAllowed(this.core),
      save: (st) => this.savePlacement(st),
      appendMany: (events) => this.appendMany(events),
      onFinished: () => {
        this.placementSaved = null;
        this.emit();
      },
      previous: () => this.skillLevels(),
      recent: () => {
        const cutoff = this.opts.now() - REUSE_DAYS * 86_400_000;
        return new Set(Object.entries(this.placementSeen).filter(([, ts]) => ts >= cutoff).map(([id]) => id));
      },
      remember: async (refs) => {
        const now = this.opts.now();
        const cutoff = now - REUSE_DAYS * 86_400_000;
        const next: Record<string, number> = {};
        for (const [id, ts] of Object.entries(this.placementSeen)) if (ts >= cutoff) next[id] = ts;
        for (const id of refs) next[id] = now;
        this.placementSeen = next;
        await this.db?.setMeta(META.placementSeen, next).catch(() => undefined);
      },
    };
  }

  private async savePlacement(st: PlacementState | null): Promise<void> {
    const had = !!this.placementSaved;
    this.placementSaved = st;
    try {
      if (st) await this.db?.setMeta(META.placement, JSON.parse(JSON.stringify(st)));
      else await this.db?.meta.delete(META.placement);
    } catch (err) {
      console.warn('[engine] could not store the level test', err);
    }
    if (had !== !!st) this.emit();
  }

  /* ───────────── talk ───────────── */

  async recordTalk(chat: { chatId: string; scenario: string; messages: number; ms: number }): Promise<void> {
    await this.init();
    const cardId = `${chat.chatId}:talk` as TalkId;
    if (!TALK_ID.test(cardId)) throw new Error('recordTalk: chatId must be 1–32 of A–Z a–z 0–9 _ -');
    const now = this.opts.now();
    await this.append({
      id: this.nextId(now),
      deviceId: this.deviceId,
      ts: now,
      cardId,
      kind: 'talk',
      ex: 'talk',
      ms: Math.max(0, Math.round(chat.ms)),
      data: { scenario: String(chat.scenario).slice(0, 40), messages: Math.max(0, Math.round(chat.messages)) },
    });
  }

  /* ───────────── progress ───────────── */

  async progress(): Promise<Progress> {
    await this.init();
    const pack = this.requirePack();
    const now = this.opts.now();
    const levels: LevelProgress[] = [];
    for (let i = 0 as LevelIndex; i <= 6; i = (i + 1) as LevelIndex) {
      const list = pack.words(i);
      let known = 0;
      let learning = 0;
      for (const w of list) {
        const m = this.srs.byWord.get(w.id);
        if (!m) continue;
        const r = m.get('recog');
        if (r && r.fsrs.state === State.Review) known++;
        else
          for (const c of m.values())
            if (c.fsrs.state === State.Learning || c.fsrs.state === State.Relearning) {
              learning++;
              break;
            }
      }
      levels.push({ index: i, name: LEVEL_NAMES[i], known, learning, total: list.length });
      if (i === 6) break;
    }
    let faded = 0;
    for (const wordId of this.srs.byWord.keys()) if (tableSupport(this.srs, wordId, now) === 'none') faded++;
    const stat = this.srs.days.get(studyDay(now));
    return {
      levels,
      faded,
      reviewsToday: stat?.answers ?? 0,
      minutesToday: Math.round((stat?.ms ?? 0) / 60_000),
      week: weekDays(now).map((d) => studied(this.srs.days.get(d))),
      forecast: forecast(this.core, now, 7),
      skills: skillsOf(this.skillLevels()),
    };
  }

  /* ───────────── settings ───────────── */

  settings(): Settings {
    return this.settingsVal;
  }

  /** Changes settings. To sign in use signIn() (it decides whose data stays); a token set here is used as is. */
  async setSettings(patch: Partial<Settings>): Promise<void> {
    const prevToken = this.settingsVal.token;
    const prevAccount = this.settingsVal.account;
    this.settingsVal = sanitizeSettings({ ...this.settingsVal, ...patch });
    try {
      await this.db?.setMeta(META.settings, this.settingsVal);
    } catch (err) {
      console.warn('[engine] could not store settings', err);
    }
    if (this.settingsVal.token !== prevToken) this.onTokenChanged();
    else if (wasApproved(prevAccount, this.settingsVal.account)) this.onApproved();
    this.emit();
  }

  /** §13 The admin approved this account: what was practised while pending goes up now. */
  private onApproved(): void {
    this.syncClient?.resetBackoff();
    if (this.opts.autoSync) void this.autoSync();
  }

  private onTokenChanged(): void {
    this.statusCache = null;
    this.syncClient?.resetBackoff();
    if (this.settingsVal.token) {
      void this.refreshStatus();
      if (this.opts.autoSync) void this.autoSync();
    }
  }

  /* ───────────── accounts (§12) ───────────── */

  async signIn(res: { token: string; account: Account }): Promise<void> {
    await this.init();
    const token = cleanToken(res?.token);
    const account = sanitizeAccount(res?.account);
    if (!token || !account) throw new Error('signIn: needs a token and an account');
    const owner = this.effectiveOwner();
    const keep =
      owner === null || owner === account.id || owner === 'offline' || (owner === 'legacy' && account.admin);
    const base = keep ? this.settingsVal : { ...DEFAULT_SETTINGS, theme: this.settingsVal.theme };
    const next = sanitizeSettings({ ...base, token, account, onboarded: true, accessCode: null });
    if (!keep) {
      // Someone else's data (their server log has it): remove this device's copy first. Still signed in
      // as them (switching accounts): push their last answers first, like signOut.
      if (this.settingsVal.token && owner !== 'legacy') await withTimeout(this.sync(), SIGN_OUT_SYNC_MS);
      await this.wipeLocal(next, account.id);
    } else {
      const db = this.db;
      if (owner === null || owner === 'offline') {
        // Practised offline (or the old log of a signed-out device), or nothing yet: upload all of it into
        // this account and pull this account's log from the start. Drops a sync still running for another token.
        this.syncClient?.reset();
        if (db)
          await db.transaction('rw', db.events, db.meta, async () => {
            await db.events.toCollection().modify({ pending: 1 });
            await db.meta.bulkDelete([META.cursor, META.lastSync]);
          });
        this.pendingCount = await (db?.events.count() ?? Promise.resolve(this.srs.size)).catch(() => this.srs.size);
      } else {
        // This account's data (or the legacy log, which the server moved into the admin account with its
        // epoch, so the cursor stays valid): keep the cursor, drop a sync still running with the old token.
        this.syncClient?.abort();
      }
      if (db)
        await db.transaction('rw', db.meta, async () => {
          await db.meta.put({ key: META.settings, value: next });
          await db.meta.put({ key: META.owner, value: account.id });
        });
      this.settingsVal = next;
      this.owner = account.id;
    }
    this.onTokenChanged();
    this.emit();
    // Restore history from the account; don't hold the screen longer than a few seconds.
    await withTimeout(this.sync(), SIGN_IN_SYNC_MS);
  }

  async signOut(): Promise<void> {
    await this.init();
    if (this.settingsVal.token) await withTimeout(this.sync(), SIGN_OUT_SYNC_MS);
    await this.wipeLocal({ ...DEFAULT_SETTINGS, theme: this.settingsVal.theme }, null);
    this.emit();
  }

  /** The stored owner, or for a device that has none yet: its local data is offline practice (or legacy). */
  private effectiveOwner(): string | null {
    if (this.owner) return this.owner;
    if (this.srs.size === 0 && this.pendingCount === 0) return null;
    return this.settingsVal.accessCode ? 'legacy' : 'offline';
  }

  /**
   * §12 Removes everything learned on this device: the answer log (cards, marks, talks, level tests, the
   * pending queue), the sync cursor and last result, the cached status, the unfinished level test and its
   * seen sentences, every setting. Keeps the deviceId, the event counter and the cached content pack.
   * Writes `settings` and `owner` in the same transaction. Callers notify subscribers.
   */
  private async wipeLocal(settings: Settings, owner: string | null): Promise<void> {
    this.syncClient?.reset();
    const db = this.db;
    if (db) {
      await db.transaction('rw', db.events, db.meta, async () => {
        await db.events.clear();
        const keys = (await db.meta.toCollection().primaryKeys()) as string[];
        await db.meta.bulkDelete(keys.filter((k) => !META_KEPT_ON_WIPE.includes(k)));
        await db.meta.put({ key: META.settings, value: settings });
        if (owner) await db.meta.put({ key: META.owner, value: owner });
      });
    }
    this.settingsVal = sanitizeSettings(settings);
    this.owner = owner;
    this.statusCache = null;
    this.pendingCount = 0;
    this.placementSaved = null;
    this.placementLive = null;
    this.placementSeen = {};
    this.srs.load([]);
  }

  /** §12 The server refused this token (401): forget it, keep the account (for the login form) and the data. */
  private onUnauthorized(token: string): void {
    if (this.settingsVal.token !== token) return;
    this.settingsVal = { ...this.settingsVal, token: null };
    this.statusCache = null;
    const db = this.db;
    if (db) {
      void db.setMeta(META.settings, this.settingsVal).catch((err) => console.warn('[engine] could not store settings', err));
      void db.meta.delete(META.status).catch(() => undefined);
    }
    this.emit();
  }

  /* ───────────── status (/api/status) ───────────── */

  /** Makes sure a status is known: waits (briefly) only when nothing is cached for this token. */
  private async ensureStatus(): Promise<void> {
    const token = this.settingsVal.token;
    if (!token) return;
    const c = this.statusCache;
    if (c && c.token === token) {
      if (this.opts.now() - c.at > STATUS_TTL_MS) void this.refreshStatus();
      return;
    }
    await this.refreshStatus();
  }

  private refreshStatus(): Promise<void> {
    if (!this.statusRefresh) {
      this.statusRefresh = this.doRefreshStatus().finally(() => {
        this.statusRefresh = null;
      });
    }
    return this.statusRefresh;
  }

  private async doRefreshStatus(): Promise<void> {
    const token = this.settingsVal.token;
    if (!token) return;
    const r = await fetchStatus(this.opts.fetch, this.opts.apiBase, token, 3_000);
    if (token !== this.settingsVal.token) return;
    if (!r.ok) {
      if (r.error === 'unauthorized') this.onUnauthorized(token);
      return; // offline/server: keep what we had
    }
    const next: StatusCache = { token, data: r.data, at: this.opts.now() };
    let changed = JSON.stringify(next.data) !== JSON.stringify(this.statusCache?.data ?? null);
    this.statusCache = next;
    await this.db?.setMeta(META.status, next).catch(() => undefined);
    // A fresh copy of the account (the admin may have turned Talk & Speaking on or off).
    const account = sanitizeAccount(r.data.account);
    if (account && token === this.settingsVal.token && JSON.stringify(account) !== JSON.stringify(this.settingsVal.account)) {
      const approved = wasApproved(this.settingsVal.account, account);
      this.settingsVal = { ...this.settingsVal, account };
      await this.db?.setMeta(META.settings, this.settingsVal).catch(() => undefined);
      changed = true;
      if (approved) this.onApproved();
    }
    if (changed) this.emit();
  }

  /* ───────────── sync ───────────── */

  async sync(): Promise<SyncResult> {
    try {
      await this.init();
    } catch {
      return { ok: false, pushed: 0, pulled: 0, at: null, error: 'offline' };
    }
    const r = await this.syncClient!.sync();
    this.afterSync(r);
    return r;
  }

  lastSync(): SyncResult | null {
    return this.syncClient?.lastSync() ?? null;
  }

  private async autoSync(): Promise<void> {
    if (!this.syncClient || this.disposed) return;
    const r = await this.syncClient.auto();
    if (r) this.afterSync(r);
  }

  private afterSync(r: SyncResult): void {
    // §13 A sync went through while this device still thinks the account is pending: it was approved. Fetch the
    // fresh account so the "Waiting for approval" banner goes away.
    if (r.ok && this.settingsVal.account?.status === 'pending') void this.refreshStatus();
    if (r.ok && this.db) {
      void this.db.events
        .where('pending')
        .equals(1)
        .count()
        .then((n) => {
          this.pendingCount = n;
        })
        .catch(() => undefined);
    }
    this.emit();
  }

  private onSessionFinished(_s: SessionSummary): void {
    if (this.opts.autoSync) void this.autoSync();
  }

  private startAutoSync(): void {
    void this.autoSync();
    const g = globalThis as unknown as {
      document?: Document;
      window?: Window;
      setInterval: typeof setInterval;
      clearInterval: typeof clearInterval;
    };
    if (g.window && typeof g.window.addEventListener === 'function') {
      const onOnline = () => {
        this.syncClient?.resetBackoff();
        void this.autoSync();
      };
      g.window.addEventListener('online', onOnline);
      this.cleanups.push(() => g.window!.removeEventListener('online', onOnline));
      const onHide = () => void this.autoSync();
      g.window.addEventListener('pagehide', onHide);
      this.cleanups.push(() => g.window!.removeEventListener('pagehide', onHide));
    }
    if (g.document && typeof g.document.addEventListener === 'function') {
      const onVis = () => {
        if (g.document!.visibilityState === 'hidden') void this.autoSync();
      };
      g.document.addEventListener('visibilitychange', onVis);
      this.cleanups.push(() => g.document!.removeEventListener('visibilitychange', onVis));
    }
    if (g.window) {
      const t = setInterval(() => {
        const visible = !g.document || g.document.visibilityState !== 'hidden';
        if (visible && isOnline()) void this.autoSync();
      }, AUTO_SYNC_EVERY_MS);
      this.cleanups.push(() => clearInterval(t));
    }
  }

  /* ───────────── subscribe ───────────── */

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch (err) {
        console.error('[engine] listener failed', err);
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const c of this.cleanups.splice(0)) c();
    this.listeners.clear();
    this.db?.close();
  }
}

function skillsOf(levels: Partial<Record<Skill | 'vocab', SkillBand>>): Progress['skills'] {
  const out: Progress['skills'] = {};
  for (const k of ALL_SKILLS) if (levels[k]) out[k] = levels[k];
  return out;
}

function outcomeData(o: Outcome): Record<string, unknown> | undefined {
  switch (o.kind) {
    case 'intro':
      return o.known && o.rusty ? { known: true, rusty: true } : { known: o.known };
    case 'verify':
      return { known: o.known };
    case 'speak':
      return { score: o.score, tones: o.tones };
    case 'choice': {
      const d: Record<string, unknown> = { correct: o.correct };
      if (o.hint) d.hint = true;
      if (o.replays !== undefined) d.replays = o.replays;
      if (o.slow) d.slow = true;
      if (o.dontKnow) d.idk = true;
      return d;
    }
    case 'tone':
      return o.dontKnow ? { picked: [], idk: true } : { picked: o.picked.slice(0, 12) };
    case 'build':
      return o.dontKnow ? { correct: false, mistakes: o.mistakes, idk: true } : { correct: o.correct, mistakes: o.mistakes };
    case 'flip':
      return undefined;
  }
}

function sanitizeSettings(s: Settings): Settings {
  const out = { ...s };
  if (!['auto', 'pinyin', 'hanzi'].includes(out.readingMode)) out.readingMode = 'auto';
  if (out.script !== 'pinyin' && out.script !== 'zhuyin') out.script = 'pinyin';
  out.newPerDay = Number.isFinite(out.newPerDay) ? Math.max(0, Math.min(200, Math.round(out.newPerDay))) : 20;
  out.dailyMinutes = Number.isFinite(out.dailyMinutes) ? Math.max(5, Math.min(240, Math.round(out.dailyMinutes))) : 60;
  if (out.audioRate !== 1 && out.audioRate !== 0.8) out.audioRate = 1;
  out.writing = !!out.writing;
  out.aiEnabled = out.aiEnabled !== false;
  out.onboarded = !!out.onboarded;
  out.accessCode = typeof out.accessCode === 'string' && out.accessCode.trim() ? out.accessCode.trim() : null;
  out.token = cleanToken(out.token);
  out.account = sanitizeAccount(out.account);
  out.dailyCards = DAILY_CARDS_CHOICES.includes(out.dailyCards) ? out.dailyCards : 50;
  out.name = typeof out.name === 'string' && out.name.trim() ? out.name.trim().slice(0, 40) : null;
  out.wordColors = out.wordColors !== false;
  if (!THEMES.includes(out.theme)) out.theme = 'paper';
  return out;
}

function cleanToken(t: unknown): string | null {
  return typeof t === 'string' && t.trim() ? t.trim() : null;
}

/** A well-formed Account copy (only its own fields), or null. */
function sanitizeAccount(a: unknown): Account | null {
  if (!a || typeof a !== 'object') return null;
  const { id, username, admin, ai, status } = a as Record<string, unknown>;
  if (typeof id !== 'string' || !id || typeof username !== 'string' || !username) return null;
  const out: Account = { id, username, admin: admin === true, ai: ai === true };
  if (status === 'pending' || status === 'active') out.status = status;
  return out;
}

/** §13 The same account went from waiting for approval to active. */
function wasApproved(prev: Account | null, next: Account | null): boolean {
  return !!prev && !!next && prev.id === next.id && prev.status === 'pending' && next.status !== 'pending';
}

/** Waits for `p` at most `ms` (the work itself keeps going). */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<undefined>((resolve) => {
      t = setTimeout(() => resolve(undefined), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

function randomId(): string {
  const bytes = new Uint8Array(8);
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => (b % 36).toString(36)).join('');
}

export type { Engine } from './types';
