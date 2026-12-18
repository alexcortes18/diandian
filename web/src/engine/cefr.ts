// CEFR bands for the Level page (CONTRACTS §9, research `App Design/research/level-tests.md` §4, §7.0).
// Pure data + helpers, shared by the engine (scoring) and the screens (labels, ladder, can-do lines).
import { LEVEL_NAMES, LEVEL_NAMES_ZH, type BandFlag, type Cefr, type LevelIndex, type PlacementResult, type Skill, type SkillBand } from './types';

export const CEFR_BANDS: readonly Cefr[] = ['Pre-A1', 'A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
export const SKILLS: readonly Skill[] = ['listening', 'reading', 'speaking', 'writing'];
export const SKILL_NAME: Record<Skill | 'vocab', string> = {
  listening: 'Listening',
  reading: 'Reading',
  speaking: 'Speaking',
  writing: 'Writing',
  vocab: 'Vocabulary',
};

/** Official TOCFL ↔ CEFR chart: Novice 1–2 → Pre-A1, Level 1 → A1 … Level 5 → C1 (TOCFL L/R [t-l7]). */
export const CEFR_OF_LEVEL: readonly Cefr[] = ['Pre-A1', 'Pre-A1', 'A1', 'A2', 'B1', 'B2', 'C1'];

/** A level L counts as reached when θ ≥ L + CUT_OFFSET (≈ 67% expected on that level's typed items, research §7.0). */
export const CUT_OFFSET = 0.7;

/** Level index reached at ability θ (level scale, b = TOCFL level index). Below the Novice 1 cut → 0 ("starting"). */
export function levelReached(theta: number): LevelIndex {
  return Math.max(0, Math.min(6, Math.floor(theta - CUT_OFFSET + 1e-9))) as LevelIndex;
}

export function cefrOf(level: number): Cefr {
  return CEFR_OF_LEVEL[Math.max(0, Math.min(6, Math.round(level)))];
}

export function cefrAt(theta: number): Cefr {
  return cefrOf(levelReached(theta));
}

export function cefrIndex(c: Cefr): number {
  return CEFR_BANDS.indexOf(c);
}

/** Middle of a CEFR band on the θ scale (for self-ratings and old results without θ). */
export function cefrMidTheta(c: Cefr): number {
  switch (c) {
    case 'Pre-A1':
      return 1.2;
    case 'C2':
      return 7.7;
    default:
      return CEFR_OF_LEVEL.indexOf(c) + CUT_OFFSET + 0.5;
  }
}

/** Highest band each skill can show with the automatic items (research §7.7; contract §9 update). */
export const SKILL_CAP: Record<Skill | 'vocab', Cefr> = {
  listening: 'C1',
  reading: 'C1',
  vocab: 'C1',
  writing: 'B1',
  speaking: 'B1',
};
/** Listening above this band uses the device voice (pack audio only to TOCFL Level 2) → "provisional". */
export const LISTENING_RELIABLE: Cefr = 'A2';

/** What a band reads as on screen: "A2", "B1+" (capped), "C1+" (top of the list), "Pre-A1". */
export function bandText(b: Pick<SkillBand, 'cefr' | 'level' | 'flags'>): string {
  const c = b.cefr ?? cefrOf(b.level);
  if (b.flags?.includes('capped')) return `${c}+`;
  return c;
}

/** "A2" or "A2–B1" when the estimate spans two or more bands. */
export function rangeText(b: Pick<SkillBand, 'cefr' | 'level' | 'flags' | 'range'>): string {
  if (b.range && b.range[0] !== b.range[1]) return `${b.range[0]}–${b.range[1]}`;
  return bandText(b);
}

/** "≈ 基礎級 Level 2" (TOCFL-style; not an official score). */
export function tocflText(level: LevelIndex): string {
  return `${LEVEL_NAMES_ZH[level]} ${LEVEL_NAMES[level]}`;
}

export function hasFlag(b: Pick<SkillBand, 'flags'> | undefined, f: BandFlag): boolean {
  return !!b?.flags?.includes(f);
}

/** Old results (before CEFR) have only a level index: fill in the CEFR band. */
export function withCefr(b: SkillBand): SkillBand {
  return b.cefr ? b : { ...b, cefr: cefrOf(b.level) };
}

/** One line per band for "What do A1–C2 mean?" (CEFR Companion Volume 2020, overall oral/reading comprehension
 *  and production scales, shortened; research §4). */
export const CEFR_MEANING: Record<Cefr, string> = {
  'Pre-A1': 'Recognise everyday, familiar words and signs; give basic personal information.',
  A1: 'Understand very short, simple texts a phrase at a time; use simple, isolated phrases.',
  A2: 'Understand short, simple texts and clear, slow speech on familiar matters; link simple sentences with “and”, “but”, “because”.',
  B1: 'Understand straightforward factual information on everyday topics; describe things as a simple sequence of points.',
  B2: 'Read and listen with a large degree of independence; speak fluently and accurately on a wide range of topics.',
  C1: 'Follow long, complex texts and talk on abstract topics; express yourself fluently and almost effortlessly.',
  C2: 'Understand virtually everything with ease; express yourself smoothly and precisely, even on complex subjects.',
};

/** Can-do statements for the self-assessment (CEFR Companion Volume 2020 overall scales, first lines shortened,
 *  research §4: oral comprehension p. 48, reading p. 54, written production p. 66, oral production p. 62,
 *  oral interaction p. 72). A1…C1; ticking none means Pre-A1. */
export const CAN_DO: Record<Skill | 'interaction', { cefr: Cefr; text: string }[]> = {
  listening: [
    { cefr: 'A1', text: 'I can follow very slow, carefully spoken Chinese with long pauses.' },
    { cefr: 'A2', text: 'I can understand enough for concrete needs when people speak clearly and slowly.' },
    { cefr: 'B1', text: 'I can understand straightforward factual information about everyday or work topics.' },
    { cefr: 'B2', text: 'I can understand standard spoken Chinese on familiar and unfamiliar topics.' },
    { cefr: 'C1', text: 'I can follow extended talk on abstract, complex topics beyond my own field.' },
  ],
  reading: [
    { cefr: 'A1', text: 'I can understand very short, simple texts, a single phrase at a time.' },
    { cefr: 'A2', text: 'I can understand short, simple texts on familiar, concrete matters.' },
    { cefr: 'B1', text: 'I can read straightforward factual texts on subjects that interest me.' },
    { cefr: 'B2', text: 'I can read with a large degree of independence, adapting my speed.' },
    { cefr: 'C1', text: 'I can understand long, complex texts in detail, rereading difficult parts.' },
  ],
  writing: [
    { cefr: 'A1', text: 'I can write simple, isolated phrases and sentences.' },
    { cefr: 'A2', text: 'I can write simple sentences linked with “and”, “but” and “because”.' },
    { cefr: 'B1', text: 'I can write straightforward connected texts on familiar topics.' },
    { cefr: 'B2', text: 'I can write clear, detailed texts, weighing up information and arguments.' },
    { cefr: 'C1', text: 'I can write clear, well-structured texts on complex subjects.' },
  ],
  speaking: [
    { cefr: 'A1', text: 'I can say simple, mainly isolated phrases about people and places.' },
    { cefr: 'A2', text: 'I can describe something simply, as a short list of phrases and sentences.' },
    { cefr: 'B1', text: 'I can give a straightforward description, reasonably fluently, as a sequence of points.' },
    { cefr: 'B2', text: 'I can give clear, systematically developed descriptions and presentations.' },
    { cefr: 'C1', text: 'I can give clear, detailed presentations on complex subjects.' },
  ],
  interaction: [
    { cefr: 'A1', text: 'I can interact simply, but only if the other person repeats and slows down.' },
    { cefr: 'A2', text: 'I can handle short conversations in structured situations if people help me.' },
    { cefr: 'B1', text: 'I can talk with some confidence on familiar routine and non-routine matters.' },
    { cefr: 'B2', text: 'I can talk fluently, accurately and effectively on a wide range of topics.' },
    { cefr: 'C1', text: 'I can express myself fluently and spontaneously, almost effortlessly.' },
  ],
};

/** Self-rating → θ: the highest statement ticked with every easier one ticked too (one gap allowed). */
export function selfRatingTheta(can: readonly boolean[], statements: readonly { cefr: Cefr }[]): number {
  let top = -1;
  let misses = 0;
  for (let i = 0; i < statements.length; i++) {
    if (can[i]) top = i;
    else if (++misses > 1) break;
  }
  return top < 0 ? cefrMidTheta('Pre-A1') : cefrMidTheta(statements[top].cefr);
}

/** Latest band per skill across all tests, oldest first (a per-skill retest replaces only its skill).
 *  Old results (before CEFR) get their CEFR band filled in. */
export function skillLevelsOf(history: readonly PlacementResult[]): Partial<Record<Skill | 'vocab', SkillBand>> {
  const out: Partial<Record<Skill | 'vocab', SkillBand>> = {};
  for (const r of history)
    for (const k of [...SKILLS, 'vocab'] as const) {
      const b = r.skills?.[k];
      if (b && typeof b === 'object' && typeof b.level === 'number') out[k] = withCefr(b);
    }
  return out;
}
