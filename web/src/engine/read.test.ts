// ⑫ Read it (CONTRACTS §10): the sentence filter (only known words), rotation, the ladder row and its fallback,
// grading, the Read sentences deck, extra reading that writes no review, and the server accepting the new events.
import 'fake-indexeddb/auto';
import { State } from 'ts-fsrs';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanEvent } from '../../api/sync';
import { buildCardsCard, ladderKinds } from './cards';
import { createEngine, type EngineImplementation } from './index';
import { buildRead, familiarity, readSentences, sentenceFits, READ_MAX_HAN } from './read';
import { isBuried, type Core } from './session';
import { isValidEvent, outcomeGrade, SrsState } from './srs';
import { clock, ev, local, packFetch, router, uniqueDb } from './testutil';
import type { Card, CardId, LevelIndex, Manifest, Sentence, Token, Tone, Word } from './types';

const DAY = 86_400_000;
const engines: EngineImplementation[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.dispose();
});

/* ───────────── a small pack with sentences ───────────── */

const WORDS: [string, string, string[], string, boolean?][] = [
  // hanzi, pinyin syllables (tone marks), meaning, pos, proper
  ['我', 'wǒ', ['wǒ'], 'I'],
  ['喜歡', 'xǐhuān', ['xǐ', 'huān'], 'to like'],
  ['喝', 'hē', ['hē'], 'to drink'],
  ['茶', 'chá', ['chá'], 'tea'],
  ['是', 'shì', ['shì'], 'to be'],
  ['學生', 'xuéshēng', ['xué', 'shēng'], 'student'],
  ['咖啡', 'kāfēi', ['kā', 'fēi'], 'coffee'],
  ['很', 'hěn', ['hěn'], 'very'],
  ['好', 'hǎo', ['hǎo'], 'good'],
  ['不', 'bù', ['bù'], 'not'],
  ['看', 'kàn', ['kàn'], 'to look'],
  ['書', 'shū', ['shū'], 'book'],
  ['台北', 'Táiběi', ['Tái', 'běi'], 'Taipei', true],
  ['你', 'nǐ', ['nǐ'], 'you'],
];
const id = (n: number) => `w${String(n).padStart(5, '0')}`;
const byHanzi = new Map(WORDS.map((w, i) => [w[0], id(i + 1)]));
const W = (hz: string) => byHanzi.get(hz)!;

function toneOf(s: string): Tone {
  const d = s.normalize('NFD');
  return d.includes('̄') ? 1 : d.includes('́') ? 2 : d.includes('̌') ? 3 : d.includes('̀') ? 4 : 5;
}

const words: Word[] = WORDS.map(([hanzi, pinyin, syl, meaning, proper], i) => ({
  id: id(i + 1), hanzi, forms: [], pinyin, syl, tones: syl.map(toneOf), zhuyin: syl.map(() => ''), level: 0 as LevelIndex, pos: 'N',
  topic: null, meanings: [meaning], meaningSource: 'manual', audio: false, sentences: [], ...(proper ? { proper: true } : {}),
}));

/** A sentence from pieces: list words by hanzi, other text as plain tokens (Han text outside the list gets a reading). */
function S(n: number, parts: string[], en = 'An English line.'): Sentence {
  const tokens: Token[] = parts.map((t) => {
    const w = byHanzi.get(t);
    if (w) { const word = words.find((x) => x.id === w)!; return { t, w, syl: word.syl, tones: word.tones }; }
    if (/\p{Script=Han}/u.test(t)) return { t, syl: [...t].map(() => 'x'), tones: [...t].map(() => 5 as Tone) };
    return { t };
  });
  return { id: `s${String(n).padStart(6, '0')}`, hanzi: parts.join(''), en, tokens, level: 0, source: 'manual', audio: false };
}

const SENTENCES: Sentence[] = [
  S(1, ['我', '喜歡', '喝', '茶', '。'], 'I like to drink tea.'),
  S(2, ['你', '喜歡', '喝', '茶', '嗎', '？']),                 // 嗎 isn't in the list: never readable
  S(3, ['我', '喜歡', '喝', '咖啡', '。']),                     // 咖啡: unknown at first
  S(4, ['我', '是', '學生', '。']),                             // 學生: learning (one is allowed)
  S(5, ['湯姆', '喜歡', '喝', '茶', '。']),                     // a name: ignored
  S(6, ['我', '很', '好']),                                     // 3 characters: too short
  S(7, ['我', '不', '喜歡', '看', '書', '。']),
  S(8, ['台北', '很', '好', '。']),                             // proper noun: ignored
  S(9, [...Array(3).fill(['我', '喜歡']).flat(), '喝', '茶']),  // 11 characters: fine
  S(10, [...Array(6).fill(['我', '喜歡']).flat(), '我', '喝', '茶']), // 21 characters: too long
  S(11, ['我', '們', '喜歡', '喝', '茶', '。']),                // 們: read as known
  S(12, ['學生', '喝', '咖啡', '。']),                          // two learning words: too many
  S(13, ['我', '喝', '茶', '。'], ''),                          // no English line: never shown
];

function pack() {
  const version = 'read-1';
  const manifest: Manifest = {
    version, built: '2026-12-20T00:00:00Z',
    levels: [0, 1, 2, 3, 4, 5, 6].map((i) => ({ index: i as LevelIndex, name: `L${i}`, nameZh: `L${i}`, words: i === 0 ? words.length : 0 })),
    counts: { words: words.length, sentences: SENTENCES.length, chars: 0, audio: 0 },
    files: { words: `words.${version}.json`, sentences: `sentences.${version}.json`, chars: `chars.${version}.json` },
    audioBase: '/content/audio/',
  };
  // listed examples (best first): 茶 lists s1, 喝 lists s9
  const ws = words.map((w) => (w.hanzi === '茶' ? { ...w, sentences: ['s000001'] } : w.hanzi === '喝' ? { ...w, sentences: ['s000009'] } : w));
  return { manifest, words: ws, sentences: SENTENCES, chars: [] };
}

function seededRandom(seed = 7) {
  let x = seed;
  return () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
}

async function makeEngine() {
  const c = clock(local(2026, 12, 20, 10));
  const engine = createEngine({ fetch: router(null, packFetch(pack()).fetch), dbName: uniqueDb('read'), now: c.now, random: seededRandom(), autoSync: false });
  engines.push(engine);
  await engine.init();
  return { engine, clock: c };
}
const coreOf = (e: EngineImplementation): Core => (e as unknown as { core: Core }).core;

/** Puts the word's recog card in Review with stability `s` (verified seed), due at `due`. `at`: when (a later seed
 *  replaces an earlier one, so re-seeding in a test passes a recent time). */
function known(e: EngineImplementation, hz: string, s: number, due: number, at = due - 40 * DAY) {
  e.internals.srs.add([ev({ ts: at, cardId: `${W(hz)}:recog` as CardId, kind: 'seed', data: { stability: s, difficulty: 5, due } })]);
  for (const c of e.internals.srs.cards.values()) if (c.seeded) c.verified = true;
}
/** One "Learn it" intro: the recog card is in learning steps. */
function learning(e: EngineImplementation, hz: string, ts: number) {
  e.internals.srs.add([ev({ ts, cardId: `${W(hz)}:recog` as CardId, kind: 'review', grade: 3, ex: 'intro', data: { known: false } })]);
}
/** The usual learner: everything known (S 10 d, due in 5 days) except 學生 (learning) and 咖啡 (not started). */
async function learner() {
  const r = await makeEngine();
  const now = r.clock.now();
  for (const hz of ['我', '喜歡', '喝', '茶', '是', '很', '好', '不', '看', '書', '你']) known(r.engine, hz, 10, now + 5 * DAY);
  learning(r.engine, '學生', now - 3_600_000);
  for (const c of r.engine.internals.srs.cards.values()) if (c.type === 'recog') c.meaningOk = true;
  return { ...r, core: coreOf(r.engine), srs: r.engine.internals.srs, now };
}
const sent = (n: number) => SENTENCES[n - 1];
const word = (e: EngineImplementation, hz: string) => e.word(W(hz))!;
const lastEvent = (srs: SrsState) => srs.allEvents()[srs.allEvents().length - 1];

/* ───────────── the filter ───────────── */

describe('⑫ sentence filter: only words the learner knows', () => {
  it('known words, at most one learning word; unknown words, outside-the-list Han text or no English: out', async () => {
    const { core } = await learner();
    const fits = (n: number, hz: string) => sentenceFits(core, sent(n), W(hz));
    expect(fits(1, '茶')).toBe(true);
    expect(fits(1, '我')).toBe(true);
    expect(fits(2, '茶')).toBe(false);  // 嗎 is not a list word
    expect(fits(3, '喝')).toBe(false);  // 咖啡 not started
    expect(fits(4, '我')).toBe(true);   // 學生 learning: one is fine
    expect(fits(12, '喝')).toBe(false); // 學生 + 咖啡 → nope (咖啡 unknown)
    expect(fits(7, '書')).toBe(true);
    expect(fits(1, '書')).toBe(false);  // the target must be in the sentence
    expect(fits(13, '茶')).toBe(false); // no English line to check against
  });

  it('names, proper nouns, 們 and punctuation are ignored; 4–20 Han characters', async () => {
    const { core } = await learner();
    expect(sentenceFits(core, sent(5), W('茶'))).toBe(true);   // 湯姆
    expect(sentenceFits(core, sent(8), W('很'))).toBe(true);   // 台北 (proper)
    expect(sentenceFits(core, sent(11), W('茶'))).toBe(true);  // 我們 split as 我 + 們
    expect(sentenceFits(core, sent(6), W('很'))).toBe(false);  // 我很好: 3 characters
    expect(sentenceFits(core, sent(9), W('茶'))).toBe(true);   // 11
    expect([...sent(10).hanzi].length).toBe(READ_MAX_HAN + 1);
    expect(sentenceFits(core, sent(10), W('茶'))).toBe(false); // 21
  });

  it('two learning words are too many; a Don’t-know mark counts as learning', async () => {
    const { engine, core, srs, now } = await learner();
    learning(engine, '咖啡', now - 3_000_000);
    expect(familiarity(srs, W('咖啡'))).toBe('learning');
    expect(sentenceFits(core, sent(3), W('喝'))).toBe(true);  // one learning word
    expect(sentenceFits(core, sent(12), W('喝'))).toBe(false); // 學生 + 咖啡
    await engine.mark(W('看'), false, 'test');
    expect(familiarity(srs, W('看'))).toBe('learning');
    expect(sentenceFits(core, sent(7), W('書'))).toBe(true); // 看 is the only learning word
    await engine.mark(W('不'), false, 'test');
    expect(sentenceFits(core, sent(7), W('書'))).toBe(false); // 看 + 不
  });
});

/* ───────────── rotation ───────────── */

describe('⑫ sentence rotation', () => {
  it('never-shown sentences first (fewest learning words, the word’s own example, then length), then the oldest shown', async () => {
    const { engine, core, clock } = await learner();
    const tea = word(engine, '茶');
    // s1: 茶's own example; then by length (s9 has 11 characters, s5 and s11 have 6: farther from 9)
    expect(readSentences(core, tea).map((s) => s.id)).toEqual(['s000001', 's000009', 's000005', 's000011']);
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      const card = buildRead(core, tea, { practice: true })!;
      seen.push(card.kind === 'read' ? card.sentence.id : '');
      await core.answer(card, { kind: 'flip', grade: 3, ms: 3000 }, 3000);
      clock.advance(60_000);
    }
    expect(seen.slice(0, 4).sort()).toEqual(['s000001', 's000005', 's000009', 's000011']); // each once
    expect(seen[4]).toBe(seen[0]); // then the one shown longest ago
  });
});

/* ───────────── the ladder ───────────── */

describe('⑫ in the card ladder', () => {
  it('stable recog cards (S ≥ 3 d, ③ passed once, a sentence) mix read in next to ③ and ①', async () => {
    const { engine, core, srs } = await learner();
    const k = (hz: string) => ladderKinds(core, word(engine, hz), 'recog', true);
    expect(k('茶')).toEqual([
      { kind: 'meaning', weight: 0.55 },
      { kind: 'read', weight: 0.3 },
      { kind: 'flip', weight: 0.15 },
    ]);
    srs.card(W('茶'), 'recog')!.meaningOk = false;
    expect(k('茶').map((x) => x.kind)).toEqual(['meaning', 'flip']); // ③ first
  });

  it('S 3–7 d: meaning 0.4 · flip 0.3 · read 0.3; below 3 d: no read', async () => {
    const { engine, core, now } = await learner();
    known(engine, '書', 5, now + DAY, now - 500);
    for (const c of engine.internals.srs.cards.values()) if (c.type === 'recog') c.meaningOk = true;
    expect(ladderKinds(core, word(engine, '書'), 'recog', true)).toEqual([
      { kind: 'meaning', weight: 0.4 },
      { kind: 'flip', weight: 0.3 },
      { kind: 'read', weight: 0.3 },
    ]);
    known(engine, '書', 2.5, now + DAY, now - 400);
    for (const c of engine.internals.srs.cards.values()) if (c.type === 'recog') c.meaningOk = true;
    expect(ladderKinds(core, word(engine, '書'), 'recog', true).map((x) => x.kind)).toEqual(['meaning', 'flip']);
  });

  it('falls back to ③ / ① when no sentence qualifies', async () => {
    const { engine, core } = await learner();
    // 你 is known (S 10 d, ③ passed) but its only sentence has 嗎, which isn't in the list
    expect(readSentences(core, word(engine, '你'))).toEqual([]);
    expect(ladderKinds(core, word(engine, '你'), 'recog', true).map((x) => x.kind)).toEqual(['meaning', 'flip']);
    expect(buildRead(core, word(engine, '你'))).toBeNull();
    for (let i = 0; i < 20; i++) expect(buildCardsCard(core, W('你'), 'recog', false, null)?.kind).toMatch(/^(meaning|flip)$/);
    // and a word with a sentence does get read cards from the same builder
    const kinds = new Set<string>();
    for (let i = 0; i < 40; i++) kinds.add(buildCardsCard(core, W('茶'), 'recog', false, null)!.kind);
    expect([...kinds].sort()).toEqual(['flip', 'meaning', 'read']);
  });

  it('a right ③ answer in the log turns on meaningOk (replayed on every device)', () => {
    const srs = new SrsState();
    const t = local(2026, 12, 20, 9);
    srs.add([ev({ ts: t, cardId: 'w00001:recog', grade: 3, ex: 'intro', data: { known: false } })]);
    srs.add([ev({ ts: t + 600_000, cardId: 'w00001:recog', grade: 1, ex: 'flip', data: { k: 'meaning', ok: false } })]);
    expect(srs.card('w00001', 'recog')!.meaningOk).toBeFalsy();
    srs.add([ev({ ts: t + 1_200_000, cardId: 'w00001:recog', grade: 2, ex: 'flip', data: { k: 'meaning', ok: true } })]); // right, slow
    expect(srs.card('w00001', 'recog')!.meaningOk).toBe(true);
  });
});

/* ───────────── grading ───────────── */

describe('⑫ grading (the target word’s recog card, like ①)', () => {
  it('Got it = Good, Didn’t get it = Again, up = Easy', () => {
    const card = { kind: 'read' } as Card;
    expect(outcomeGrade(card, { kind: 'flip', grade: 3, ms: 1 })).toBe(3);
    expect(outcomeGrade(card, { kind: 'flip', grade: 1, ms: 1 })).toBe(1);
    expect(outcomeGrade(card, { kind: 'flip', grade: 4, ms: 1 })).toBe(4);
  });

  it('a due word in the Read deck: a graded review logged with ex "read" and the sentence id', async () => {
    const { engine, srs, now } = await learner();
    known(engine, '茶', 10, now - 1000, now - 500); // due now
    const s = await engine.session('cards', { deck: { kind: 'read' } });
    const card = (await s.next())!;
    expect(card.kind).toBe('read');
    if (card.kind !== 'read') return;
    expect(card.word.hanzi).toBe('茶');
    expect(card.practice).toBeUndefined();
    expect(card.intervals[3]).toMatch(/d$/);
    const before = srs.card(W('茶'), 'recog')!.fsrs.reps;
    const r = await s.answer(card, { kind: 'flip', grade: 3, ms: 4000 });
    expect(r.grade).toBe(3);
    const e = lastEvent(srs);
    expect(e).toMatchObject({ kind: 'review', cardId: `${W('茶')}:recog`, grade: 3, ex: 'read', data: { s: card.sentence.id } });
    expect(srs.card(W('茶'), 'recog')!.fsrs.reps).toBe(before + 1);
    expect(srs.card(W('茶'), 'recog')!.fsrs.due.getTime()).toBeGreaterThan(now + DAY);
    expect(srs.readSeen.get(card.sentence.id)).toBe(e.ts);
    expect(srs.days.get('2026-12-20')!.reviews).toBe(1);
  });

  it('Didn’t get it sends the word to relearning; it comes back in the session as a read card', async () => {
    const { engine, srs, now, clock } = await learner();
    known(engine, '茶', 10, now - 1000, now - 500);
    const s = await engine.session('cards', { deck: { kind: 'read' } });
    const card = (await s.next())!;
    const r = await s.answer(card, { kind: 'flip', grade: 1, ms: 4000 });
    expect(r.grade).toBe(1);
    expect(srs.card(W('茶'), 'recog')!.fsrs.state).toBe(State.Relearning);
    expect(r.again).toBe(true);
    clock.advance(11 * 60_000);
    const seen: string[] = [];
    for (let c = await s.next(); c; c = await s.next()) {
      seen.push(`${c.word.hanzi}:${c.kind}${c.kind === 'read' && c.practice ? ':practice' : ''}`);
      await s.answer(c, { kind: 'flip', grade: 3, ms: 2000 });
      if (seen.length > 30) break;
    }
    expect(seen[0]).toBe('茶:read'); // the learning step, graded again
  });

  it('a peek on the word since its last review caps Got it at Hard (§2)', async () => {
    const { engine, srs, now } = await learner();
    known(engine, '茶', 10, now - 1000, now - 500);
    await engine.peek(W('茶'), 'test');
    const s = await engine.session('cards', { deck: { kind: 'read' } });
    const card = (await s.next())!;
    const r = await s.answer(card, { kind: 'flip', grade: 3, ms: 4000 });
    expect(r).toMatchObject({ grade: 2, capped: true });
    expect(lastEvent(srs)).toMatchObject({ grade: 2, peeked: true, ex: 'read' });
  });
});

/* ───────────── the deck and extra reading ───────────── */

describe('⑫ Read sentences deck', () => {
  it('counts sentences the learner can read, readable words and due ones', async () => {
    const { engine, now } = await learner();
    let d = engine.decks().read;
    // s1 s4 s5 s7 s8 s9 s11 (s4 with 學生 still learning); never s2 (嗎) s3 s12 (咖啡) s6 s10 (length) s13 (no English)
    expect(d.sentences).toBe(7);
    expect(d).toMatchObject({ fresh: 0, learning: 0, due: 0 });
    expect(d.words).toBe(d.known);
    expect(d.words).toBe(10); // 我 喜歡 喝 茶 是 不 看 書 很 好 (你 is only in s2)
    known(engine, '茶', 10, now - 1000, now - 500);
    d = engine.decks().read;
    expect(d.due).toBe(1);
    expect(d.next[0]).toBe('茶');
  });

  it('nothing due → extra reading: practice cards that write a practice event and change no schedule', async () => {
    const { engine, srs, now } = await learner();
    const before = JSON.stringify([...srs.cards.values()].map((c) => [c.id, c.fsrs]));
    const funBefore = engine.fun();
    const s = await engine.session('cards', { deck: { kind: 'read' } });
    expect(s.total()).toBeGreaterThan(3);
    const card = (await s.next())!;
    expect(card.kind).toBe('read');
    if (card.kind !== 'read') return;
    expect(card.practice).toBe(true);
    const r = await s.answer(card, { kind: 'flip', grade: 3, ms: 5000 });
    expect(r).toMatchObject({ grade: 3, again: false, faded: false, capped: false });
    const e = lastEvent(srs);
    expect(e).toMatchObject({ kind: 'practice', cardId: `${card.word.id}:recog`, ex: 'read', ms: 5000, data: { s: card.sentence.id, ok: true, combo: 1 } });
    expect(e.grade).toBeUndefined();
    expect(JSON.stringify([...srs.cards.values()].map((c) => [c.id, c.fsrs]))).toBe(before); // no schedule moved
    // it counts for the day: an answer (daily goal), minutes, XP; not a review
    const f = engine.fun();
    expect(f.cardsToday).toBe(funBefore.cardsToday + 1);
    expect(f.xpToday).toBe(funBefore.xpToday + 10);
    expect(srs.days.get('2026-12-20')?.reviews ?? 0).toBe(0);
    // and it doesn't bury the word's other cards
    expect(isBuried(srs, card.word.id, 'listen', now + 1000)).toBe(false);
    // a wrong practice answer: 2 XP, combo reset, still nothing scheduled
    const c2 = (await s.next())!;
    await s.answer(c2, { kind: 'flip', grade: 1, ms: 3000 });
    expect(lastEvent(srs)).toMatchObject({ kind: 'practice', data: { ok: false, combo: 0 } });
    expect(engine.fun().xpToday).toBe(funBefore.xpToday + 12);
    expect(JSON.stringify([...srs.cards.values()].map((c) => [c.id, c.fsrs]))).toBe(before);
    expect(s.finish()).toMatchObject({ answered: 2, correct: 1 });
  });

  it('due words first (graded), then extra reading; words with no readable sentence are left out', async () => {
    const { engine, now } = await learner();
    known(engine, '茶', 10, now - 1000, now - 500);
    known(engine, '咖啡', 10, now - 1000, now - 500); // due too: s3 我喜歡喝咖啡 now fits
    const s = await engine.session('cards', { deck: { kind: 'read' }, size: 6 });
    const got: string[] = [];
    for (let c = await s.next(); c; c = await s.next()) {
      if (c.kind !== 'read') throw new Error(`not a read card: ${c.kind}`);
      got.push(`${c.word.hanzi}${c.practice ? '·' : ''}`);
      await s.answer(c, { kind: 'flip', grade: 3, ms: 2000 });
    }
    expect(got.length).toBe(6);
    expect(got.slice(0, 2).sort()).toEqual(['咖啡', '茶']);
    expect(got.slice(2).every((x) => x.endsWith('·'))).toBe(true);
    expect(new Set(got).size).toBe(6); // each word once
  });

  it('an empty deck when nothing can be read yet', async () => {
    const { engine } = await makeEngine();
    expect(engine.decks().read).toMatchObject({ sentences: 0, words: 0, due: 0 });
    const s = await engine.session('cards', { deck: { kind: 'read' } });
    expect(await s.next()).toBeNull();
  });

  it('replay: a practice event makes no card, still counts its XP; old-style kinds untouched', () => {
    const srs = new SrsState();
    const t = local(2026, 12, 20, 9);
    const e = ev({ ts: t, cardId: 'w00003:recog', kind: 'practice', ex: 'read', ms: 4000, data: { s: 's000001', ok: true, combo: 6 } });
    expect(isValidEvent(e)).toBe(true);
    srs.add([e]);
    expect(srs.card('w00003', 'recog')).toBeUndefined();
    expect(srs.days.get('2026-12-20')).toMatchObject({ answers: 1, reviews: 0, xp: 15, bestCombo: 6, ms: 4000 });
    expect(srs.readSeen.get('s000001')).toBe(t);
    expect(srs.readLast.get('w00003')).toBe(t);
  });
});

/* ───────────── server ───────────── */

describe('⑫ /api/sync accepts the new events', () => {
  const base = { id: 'abc-dev-1', deviceId: 'dev', ts: Date.UTC(2026, 11, 20), cardId: 'w00001:recog' };
  it('review with ex "read" and practice events pass; nonsense still fails', () => {
    expect(cleanEvent({ ...base, kind: 'review', grade: 3, ex: 'read', data: { s: 's000001', combo: 2, ok: true } })).toMatchObject({ ex: 'read', grade: 3 });
    expect(cleanEvent({ ...base, kind: 'practice', ex: 'read', ms: 3000, data: { s: 's000001', ok: true } })).toMatchObject({ kind: 'practice' });
    expect(cleanEvent({ ...base, kind: 'practice', ex: 'reed' })).toBe('bad ex');
    expect(cleanEvent({ ...base, kind: 'reading' })).toBe('bad kind');
    expect(cleanEvent({ ...base, kind: 'practice', cardId: 'chat1:talk' })).toBe('bad cardId');
  });
});
