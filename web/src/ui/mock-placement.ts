// Mock level test (Placement, types.ts §6) for the mock engine: a short fixed item bank in all four sections,
// progress, pause/resume, skip section, and a believable result. The real adaptive test is agent G's (src/engine).
import type {
  LevelIndex, Placement, PlacementAnswer, PlacementItem, PlacementProgress, PlacementResult, PlacementSection, SkillBand, Tone,
} from '../engine/types';
import { LEVEL_NAMES } from '../engine/types';

type Raw =
  | { kind: 'yesno'; hanzi: string; real: boolean; check?: { options: string[] } }
  | { kind: 'reading'; hanzi: string; options: string[] }
  | { kind: 'listen'; text: string; options: string[] }
  | { kind: 'speak'; target: string; syl: string[]; tones: Tone[] };

/** First option is the right one; the item shuffles them. */
const BANK: Record<PlacementSection, Raw[]> = {
  vocab: [
    { kind: 'yesno', hanzi: '喜歡', real: true, check: { options: ['to like', 'to wash', 'to borrow', 'to be afraid'] } },
    { kind: 'yesno', hanzi: '木店', real: false },
    { kind: 'yesno', hanzi: '計程車', real: true },
    { kind: 'yesno', hanzi: '習慣', real: true, check: { options: ['habit; to be used to', 'weather', 'kitchen', 'to practise'] } },
    { kind: 'yesno', hanzi: '天杯', real: false },
    { kind: 'yesno', hanzi: '經驗', real: true },
    { kind: 'yesno', hanzi: '機會', real: true },
  ],
  reading: [
    { kind: 'reading', hanzi: '我每天早上坐捷運去公司。', options: ['I take the MRT to work every morning.', 'I walk to school every morning.', 'I take a taxi home every evening.', 'My office is next to the MRT station.'] },
    { kind: 'reading', hanzi: '小美每天早上七點起床，八點坐捷運去公司。中午她常常去便利商店買午餐。', options: ['Xiaomei often buys lunch at a convenience store.', 'Xiaomei gets up at eight and drives to work.', 'Xiaomei works at a convenience store.', 'Xiaomei never eats lunch.'] },
    { kind: 'reading', hanzi: '這家店的牛肉麵又便宜又好吃。', options: ['The beef noodles at this shop are cheap and tasty.', 'This shop only sells expensive noodles.', 'The beef noodle shop is closed today.', 'I want to open a noodle shop.'] },
  ],
  listening: [
    { kind: 'listen', text: '請問，捷運站在哪裡？', options: ['Excuse me, where is the MRT station?', 'Excuse me, how much is this?', 'Is the bus stop far from here?', 'When does the MRT close?'] },
    { kind: 'listen', text: '我想要一杯珍珠奶茶，半糖少冰。', options: ["I'd like a bubble tea, half sugar, less ice.", "I'd like a black tea with no ice.", 'Two cups of milk tea, please.', "I don't drink sweet drinks."] },
    { kind: 'listen', text: '明天下雨的話，我們就不去爬山了。', options: ["If it rains tomorrow, we won't go hiking.", 'It rained yesterday, so we stayed home.', "Tomorrow we'll go hiking in the rain.", 'We go hiking every weekend.'] },
  ],
  speaking: [
    { kind: 'speak', target: '我喜歡喝茶。', syl: ['wǒ', 'xǐ', 'huān', 'hē', 'chá', ''], tones: [3, 3, 1, 1, 2, 0] },
    { kind: 'speak', target: '今天天氣很好。', syl: ['jīn', 'tiān', 'tiān', 'qì', 'hěn', 'hǎo', ''], tones: [1, 1, 1, 4, 3, 3, 0] },
  ],
};

function shuffleIdx(n: number, seed: number): number[] {
  const out = Array.from({ length: n }, (_, i) => i);
  let s = seed || 1;
  for (let i = n - 1; i > 0; i--) {
    s = (s * 9301 + 49297) % 233280;
    const j = Math.floor((s / 233280) * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

interface Built { item: PlacementItem; right?: number; real?: boolean; check?: Raw }
interface Logged { section: PlacementSection; ok: boolean; skipped: boolean }

export interface MockPlacementHost {
  now: () => number;
  wait: <T>(v: T) => Promise<T>;
  speech: boolean;
  onFinish: (r: PlacementResult) => void;
  onChange: () => void;
}

export function createMockPlacement(host: MockPlacementHost, n: number): Placement & { finished: boolean } {
  const id = `mockpl${n}`;
  const sections: PlacementSection[] = host.speech ? ['vocab', 'reading', 'listening', 'speaking'] : ['vocab', 'reading', 'listening'];
  const queue: { section: PlacementSection; raw: Raw; isCheck?: boolean }[] = sections.flatMap((s) => BANK[s].map((raw) => ({ section: s, raw })));
  const total0 = queue.length + 2; // + the meaning checks
  let pos = 0, seq = 0;
  let served: Built | null = null;
  const log: Logged[] = [];
  let paused = false;

  const build = (q: (typeof queue)[number]): Built => {
    const iid = `${id}-${++seq}`;
    const r = q.raw;
    const mix = (opts: string[]) => { const order = shuffleIdx(opts.length, seq * 7 + n); return { options: order.map((i) => opts[i]), right: order.indexOf(0) }; };
    if (r.kind === 'yesno' && q.isCheck) { const m = mix(r.check!.options); return { item: { kind: 'choice', id: iid, section: 'vocab', hanzi: r.hanzi, options: m.options }, right: m.right }; }
    if (r.kind === 'yesno') return { item: { kind: 'yesno', id: iid, section: 'vocab', hanzi: r.hanzi }, real: r.real, check: r.check ? r : undefined };
    if (r.kind === 'reading') { const m = mix(r.options); return { item: { kind: 'choice', id: iid, section: 'reading', hanzi: r.hanzi, options: m.options }, right: m.right }; }
    if (r.kind === 'listen') { const m = mix(r.options); return { item: { kind: 'listen', id: iid, section: 'listening', audioUrl: null, text: r.text, options: m.options }, right: m.right }; }
    return { item: { kind: 'speak', id: iid, section: 'speaking', target: r.target, syl: r.syl, tones: r.tones } };
  };

  const bandOf = (s: PlacementSection): SkillBand => {
    const rs = log.filter((x) => x.section === s);
    const frac = rs.length ? rs.filter((x) => x.ok).length / rs.length : 0;
    const level = Math.max(0, Math.min(6, Math.round(1 + frac * 3))) as LevelIndex;
    return { level, label: LEVEL_NAMES[level], measured: new Date(host.now()).toISOString() };
  };

  const p: Placement & { finished: boolean } = {
    id,
    finished: false,
    progress(): PlacementProgress {
      const section = (queue[pos] ?? queue[queue.length - 1]).section;
      const left = queue.length - pos;
      return {
        section, sectionIndex: sections.indexOf(section) + 1, sections: sections.length,
        fraction: Math.min(1, log.length / Math.max(total0, log.length + left)),
        minutesLeft: Math.max(1, Math.round(left * 0.8)),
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
      let ok = false;
      if (a.kind === 'yesno') {
        ok = b?.real ? a.yes : !a.yes;
        if (a.yes && b?.real && b.check) queue.splice(pos + 1, 0, { section: 'vocab', raw: b.check, isCheck: true });
      } else if (a.kind === 'choice') ok = a.index === b?.right;
      else if (a.kind === 'speak') ok = a.score >= 70;
      log.push({ section: item.section, ok, skipped: a.kind === 'skip' });
      pos++;
      served = null;
      host.onChange();
      await host.wait(undefined);
    },
    skipSection() {
      const s = queue[pos]?.section;
      while (pos < queue.length && queue[pos].section === s) { log.push({ section: s!, ok: false, skipped: true }); pos++; }
      host.onChange();
    },
    async pause() { paused = true; served = null; host.onChange(); await host.wait(undefined); },
    async finish() {
      const skills: PlacementResult['skills'] = { vocab: bandOf('vocab'), reading: bandOf('reading'), listening: bandOf('listening') };
      if (sections.includes('speaking') && log.some((x) => x.section === 'speaking' && !x.skipped)) skills.speaking = bandOf('speaking');
      const vocabFrac = log.filter((x) => x.section === 'vocab' && x.ok).length / Math.max(1, log.filter((x) => x.section === 'vocab').length);
      const knownWords = Math.round((120 + vocabFrac * 900) / 10) * 10;
      const result: PlacementResult = {
        id, finished: new Date(host.now()).toISOString(), skills, seeded: Math.round(knownWords * 0.9), knownWords,
        startLevel: Math.min(skills.vocab.level, skills.reading.level) as LevelIndex,
      };
      p.finished = true;
      host.onFinish(result);
      return host.wait(result);
    },
  };
  return p;
}
