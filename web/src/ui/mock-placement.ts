// Mock level test (Placement, types.ts §6) for the mock engine: a short fixed bank with every item kind per skill
// (self-rating, vocabulary, reading, listening, writing, speaking), progress, pause/resume, skip section, and a
// believable per-skill CEFR result. The real adaptive test is in src/engine/placement.ts.
import { CAN_DO, cefrOf } from '../engine/cefr';
import type {
  LevelIndex, Placement, PlacementAnswer, PlacementItem, PlacementProgress, PlacementResult, PlacementSection, Skill, SkillBand,
} from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';

type Raw = PlacementItem extends infer T ? (T extends { id: string } ? Omit<T, 'id'> : never) : never;
interface Entry { raw: Raw; right?: number | string | string[]; real?: boolean; check?: string[] }

const BANK: Record<Exclude<PlacementSection, 'self'>, Entry[]> = {
  vocab: [
    { raw: { kind: 'yesno', section: 'vocab', hanzi: '喜歡' }, real: true, check: ['to like', 'to wash', 'to borrow', 'to be afraid'] },
    { raw: { kind: 'yesno', section: 'vocab', hanzi: '木店' }, real: false },
    { raw: { kind: 'yesno', section: 'vocab', hanzi: '計程車' }, real: true },
    { raw: { kind: 'yesno', section: 'vocab', hanzi: '經驗' }, real: true },
  ],
  reading: [
    { raw: { kind: 'choice', section: 'reading', hanzi: '我每天早上坐捷運去公司。', options: ['I take the MRT to work every morning.', 'I walk to school every morning.', 'I take a taxi home every evening.', 'My office is next to the MRT station.'] }, right: 0 },
    { raw: { kind: 'gap', section: 'reading', before: '這家店的牛肉麵又便宜又', after: '。', options: ['好吃', '好看', '好聽', '好玩'] }, right: 0 },
    { raw: { kind: 'ctest', section: 'reading', parts: [{ text: '小美每天早上七點' }, { shown: '起', missing: 1 }, { text: '，八點坐捷運去' }, { shown: '公', missing: 1 }, { text: '。中午她常常去便利' }, { shown: '商', missing: 1 }, { text: '買午餐。' }] }, right: ['床', '司', '店'] },
  ],
  listening: [
    { raw: { kind: 'listen', section: 'listening', audioUrl: null, text: '請問，捷運站在哪裡？', options: ['Excuse me, where is the MRT station?', 'Excuse me, how much is this?', 'Is the bus stop far from here?', 'When does the MRT close?'], plays: 2 }, right: 0 },
    { raw: { kind: 'transcript', section: 'listening', audioUrl: null, text: '我想買一杯珍珠奶茶。', options: ['我想買一杯珍珠奶茶。', '我想賣一杯珍珠奶茶。', '我想買一杯真珠奶茶。', '我想買一被珍珠奶茶。'], plays: 2 }, right: 0 },
    { raw: { kind: 'dictation', section: 'listening', audioUrl: null, text: '明天會下雨。', length: 5, plays: 1 }, right: '明天會下雨' },
  ],
  writing: [
    { raw: { kind: 'pinyin', section: 'writing', before: '我們叫一輛', after: '去機場吧。', pinyin: 'jìchéngchē', syl: ['jì', 'chéng', 'chē'], tones: [4, 2, 1], en: 'taxi', length: 3 }, right: '計程車' },
    { raw: { kind: 'order', section: 'writing', tiles: ['喝', '我', '茶', '喜歡'], en: 'I like drinking tea.' }, right: ['我', '喜歡', '喝', '茶'] },
    { raw: { kind: 'dictation', section: 'writing', audioUrl: null, text: '今天天氣很好。', length: 6, plays: 2 }, right: '今天天氣很好' },
  ],
  speaking: [
    { raw: { kind: 'repeat', section: 'speaking', audioUrl: null, text: '我喜歡喝茶。', syl: ['wǒ', 'xǐ', 'huān', 'hē', 'chá', ''], tones: [3, 3, 1, 1, 2, 0] } },
    { raw: { kind: 'speak', section: 'speaking', target: '今天天氣很好。', syl: ['jīn', 'tiān', 'tiān', 'qì', 'hěn', 'hǎo', ''], tones: [1, 1, 1, 4, 3, 3, 0] } },
  ],
};

interface Logged { section: PlacementSection; score: number; skipped: boolean }

export interface MockPlacementHost {
  now: () => number;
  wait: <T>(v: T) => Promise<T>;
  speech: boolean;
  skills?: Skill[];
  onFinish: (r: PlacementResult) => void;
  onChange: () => void;
}

const ORDER: Skill[] = ['reading', 'listening', 'writing', 'speaking'];

export function createMockPlacement(host: MockPlacementHost, n: number): Placement & { finished: boolean; skills: Skill[] } {
  const id = `mockpl${n}`;
  const skills = ORDER.filter((s) => !host.skills?.length || host.skills.includes(s));
  const all: PlacementSection[] = ['self', ...skills.flatMap((s): PlacementSection[] => (s === 'reading' ? ['vocab', 'reading'] : [s]))];
  const queue: { section: PlacementSection; e: Entry; isCheck?: boolean }[] = [];
  for (const s of skills) if (s !== 'speaking' || host.speech) queue.push({ section: 'self', e: { raw: { kind: 'selfrate', section: 'self', skill: s, statements: CAN_DO[s] } } });
  for (const sec of all) {
    if (sec === 'self') continue;
    if (sec === 'speaking' && !host.speech) {
      queue.push({ section: 'speaking', e: { raw: { kind: 'selfrate', section: 'speaking', skill: 'speaking', mode: 'production', statements: CAN_DO.speaking } } });
      queue.push({ section: 'speaking', e: { raw: { kind: 'selfrate', section: 'speaking', skill: 'speaking', mode: 'interaction', statements: CAN_DO.interaction } } });
    } else for (const e of BANK[sec]) queue.push({ section: sec, e });
  }
  const sections = all.filter((sec) => queue.some((q) => q.section === sec));
  const total0 = queue.length + 1;
  let pos = 0, seq = 0;
  let served: { item: PlacementItem; e: Entry; isCheck?: boolean } | null = null;
  const log: Logged[] = [];
  let paused = false;

  const mix = (opts: string[], right: number) => {
    const order = opts.map((_, i) => i).sort((a, b) => ((a * 7 + seq * 3 + n) % 5) - ((b * 7 + seq * 3 + n) % 5));
    return { options: order.map((i) => opts[i]), right: order.indexOf(right) };
  };
  const build = (q: (typeof queue)[number]) => {
    const iid = `${id}-${++seq}`;
    const r = q.e.raw;
    if (q.isCheck && r.kind === 'yesno') {
      const m = mix(q.e.check!, 0);
      return { item: { kind: 'choice', id: iid, section: 'vocab', hanzi: r.hanzi, options: m.options } as PlacementItem, e: { ...q.e, right: m.right }, isCheck: true };
    }
    if ('options' in r && typeof q.e.right === 'number' && r.kind !== 'gap') {
      const m = mix(r.options, q.e.right);
      return { item: { ...r, id: iid, options: m.options } as PlacementItem, e: { ...q.e, right: m.right } };
    }
    return { item: { ...r, id: iid } as PlacementItem, e: q.e };
  };

  const bandOf = (s: Skill): SkillBand | undefined => {
    const secs: PlacementSection[] = s === 'reading' ? ['reading'] : [s];
    const rs = log.filter((x) => secs.includes(x.section) && !x.skipped);
    if (!rs.length) return undefined;
    const frac = rs.reduce((a, x) => a + x.score, 0) / rs.length;
    const level = Math.max(0, Math.min(s === 'writing' || s === 'speaking' ? 4 : 6, Math.round(1 + frac * 3))) as LevelIndex;
    const cefr = cefrOf(level);
    const b: SkillBand = { level, label: `${cefr} · ${LEVEL_NAMES[level]}`, measured: new Date(host.now()).toISOString(), cefr, theta: level + 1.2, se: 0.55 };
    if (frac < 0.9 && level < 6) b.range = [cefr, cefrOf(level + 1)];
    if (s === 'speaking' && !host.speech) b.flags = ['self-rated'];
    if (s === 'listening' && level > 3) b.flags = ['provisional'];
    return b;
  };

  const p: Placement & { finished: boolean; skills: Skill[] } = {
    id,
    skills,
    finished: false,
    progress(): PlacementProgress {
      const cur = queue[pos] ?? queue[queue.length - 1];
      const section = cur.section;
      const inSec = queue.filter((q) => q.section === section);
      const doneInSec = queue.slice(0, pos).filter((q) => q.section === section).length;
      const left = queue.length - pos;
      return {
        section, sectionIndex: sections.indexOf(section) + 1, sections: sections.length,
        fraction: Math.min(1, log.length / Math.max(total0, log.length + left)),
        minutesLeft: Math.max(1, Math.round(left * 0.5)),
        sectionFraction: inSec.length ? doneInSec / inSec.length : 0,
      };
    },
    async next() {
      if (paused) paused = false;
      if (pos >= queue.length) { served = null; return host.wait(null); }
      served = build(queue[pos]);
      return host.wait(served.item);
    },
    async answer(item, a: PlacementAnswer) {
      const b = served && served.item.id === item.id ? served : null;
      let score = 0;
      const right = b?.e.right;
      if (a.kind === 'yesno') {
        score = b?.e.real ? (a.yes ? 1 : 0) : a.yes ? 0 : 1;
        if (a.yes && b?.e.real && b.e.check && !b.isCheck) queue.splice(pos + 1, 0, { section: 'vocab', e: b.e, isCheck: true });
      } else if (a.kind === 'choice') score = a.index === right ? 1 : 0;
      else if (a.kind === 'typed') score = typeof right === 'string' && a.text.replace(/[^\p{Script=Han}]/gu, '') === right ? 1 : 0;
      else if (a.kind === 'gaps' && Array.isArray(right)) score = a.texts.filter((t, i) => t.trim() === right[i]).length / right.length;
      else if (a.kind === 'order' && item.kind === 'order' && Array.isArray(right)) score = a.order.map((i) => item.tiles[i]).join('') === right.join('') ? 1 : 0.3;
      else if (a.kind === 'speak') score = a.score / 100;
      else if (a.kind === 'selfrate') score = a.can.filter(Boolean).length / Math.max(1, a.can.length);
      log.push({ section: item.section, score, skipped: a.kind === 'skip' });
      pos++;
      served = null;
      host.onChange();
      await host.wait(undefined);
    },
    skipSection() {
      const s = queue[pos]?.section;
      while (pos < queue.length && queue[pos].section === s) { log.push({ section: s!, score: 0, skipped: true }); pos++; }
      host.onChange();
    },
    async pause() { paused = true; served = null; host.onChange(); await host.wait(undefined); },
    async finish() {
      const out: PlacementResult['skills'] = {};
      for (const s of skills) { const b = bandOf(s); if (b) out[s] = b; }
      const voc = log.filter((x) => x.section === 'vocab' && !x.skipped);
      const vocabFrac = voc.reduce((a, x) => a + x.score, 0) / Math.max(1, voc.length);
      const knownWords = Math.round((120 + vocabFrac * 900) / 10) * 10;
      if (skills.includes('reading') && voc.length) {
        const level = Math.round(1 + vocabFrac * 3) as LevelIndex;
        out.vocab = { level, label: `${cefrOf(level)} · ${LEVEL_NAMES[level]}`, measured: new Date(host.now()).toISOString(), cefr: cefrOf(level), words: knownWords };
      }
      const result: PlacementResult = {
        id, finished: new Date(host.now()).toISOString(), skills: out, seeded: out.vocab ? Math.round(knownWords * 0.9) : 0, knownWords,
        startLevel: (out.vocab?.level ?? 0) as LevelIndex,
      };
      p.finished = true;
      host.onFinish(result);
      return host.wait(result);
    },
  };
  return p;
}
