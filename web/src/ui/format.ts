// Small pure helpers: tones, pinyin → zhuyin, intervals, dates.
import type { Tone } from '../engine/types';

const T1 = 'āēīōūǖĀĒĪŌŪǕ', T2 = 'áéíóúǘÁÉÍÓÚǗ', T3 = 'ǎěǐǒǔǚǍĚǏǑǓǙ', T4 = 'àèìòùǜÀÈÌÒÙǛ';

/** Tone of one pinyin syllable with a tone mark (no mark → 5 neutral, "" → 0). */
export function toneOf(syl: string): Tone {
  if (!syl) return 0;
  for (const c of syl) {
    if (T1.includes(c)) return 1;
    if (T2.includes(c)) return 2;
    if (T3.includes(c)) return 3;
    if (T4.includes(c)) return 4;
  }
  return /[a-zü]/i.test(syl) ? 5 : 0;
}

/** "xǐhuān" → "xihuan" (keeps ü as u for search). */
export function stripTones(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC');
}

/** Removes tone marks but keeps ü. */
function bare(syl: string): string {
  return syl.normalize('NFD').replace(/[̀-̇̉-ͯ]/g, '').normalize('NFC').toLowerCase().replace(/v/g, 'ü');
}

const INITIALS: [string, string][] = [
  ['zh', 'ㄓ'], ['ch', 'ㄔ'], ['sh', 'ㄕ'], ['b', 'ㄅ'], ['p', 'ㄆ'], ['m', 'ㄇ'], ['f', 'ㄈ'], ['d', 'ㄉ'], ['t', 'ㄊ'],
  ['n', 'ㄋ'], ['l', 'ㄌ'], ['g', 'ㄍ'], ['k', 'ㄎ'], ['h', 'ㄏ'], ['j', 'ㄐ'], ['q', 'ㄑ'], ['x', 'ㄒ'], ['r', 'ㄖ'],
  ['z', 'ㄗ'], ['c', 'ㄘ'], ['s', 'ㄙ'],
];
const FINALS: Record<string, string> = {
  a: 'ㄚ', o: 'ㄛ', e: 'ㄜ', ê: 'ㄝ', ai: 'ㄞ', ei: 'ㄟ', ao: 'ㄠ', ou: 'ㄡ', an: 'ㄢ', en: 'ㄣ', ang: 'ㄤ', eng: 'ㄥ',
  er: 'ㄦ', ong: 'ㄨㄥ', i: 'ㄧ', ia: 'ㄧㄚ', io: 'ㄧㄛ', ie: 'ㄧㄝ', iao: 'ㄧㄠ', iu: 'ㄧㄡ', ian: 'ㄧㄢ', in: 'ㄧㄣ',
  iang: 'ㄧㄤ', ing: 'ㄧㄥ', iong: 'ㄩㄥ', u: 'ㄨ', ua: 'ㄨㄚ', uo: 'ㄨㄛ', uai: 'ㄨㄞ', ui: 'ㄨㄟ', uan: 'ㄨㄢ',
  un: 'ㄨㄣ', uang: 'ㄨㄤ', ueng: 'ㄨㄥ', ü: 'ㄩ', üe: 'ㄩㄝ', üan: 'ㄩㄢ', ün: 'ㄩㄣ',
};
const YW: Record<string, string> = {
  yi: 'i', ya: 'ia', yo: 'io', ye: 'ie', yao: 'iao', you: 'iu', yan: 'ian', yin: 'in', yang: 'iang', ying: 'ing',
  yong: 'iong', yu: 'ü', yue: 'üe', yuan: 'üan', yun: 'ün', wu: 'u', wa: 'ua', wo: 'uo', wai: 'uai', wei: 'ui',
  wan: 'uan', wen: 'un', wang: 'uang', weng: 'ueng',
};
const MARK: Record<number, string> = { 2: 'ˊ', 3: 'ˇ', 4: 'ˋ' };

/** One pinyin syllable (tone marks) → zhuyin with tone mark, neutral "˙" first. Used for sentence tokens,
 *  which carry pinyin only (Word has zhuyin). Returns "" when it can't convert. */
export function pinyinToZhuyin(syl: string, tone?: Tone): string {
  if (!syl) return '';
  const t = tone ?? toneOf(syl);
  let s = bare(syl);
  if (s === 'r') return 'ㄦ';
  let body = '';
  if (YW[s]) body = FINALS[YW[s]] ?? '';
  else {
    let ini = '';
    for (const [p, z] of INITIALS) if (s.startsWith(p)) { ini = z; s = s.slice(p.length); break; }
    if (ini && /^[ㄐㄑㄒ]$/.test(ini) && s.startsWith('u')) s = 'ü' + s.slice(1);
    if (ini && 'ㄓㄔㄕㄖㄗㄘㄙ'.includes(ini) && s === 'i') body = ini;
    else {
      const fin = FINALS[s];
      if (fin === undefined) return '';
      body = ini + fin;
    }
  }
  if (!body) return '';
  if (t === 5) return '˙' + body;
  return body + (MARK[t] ?? '');
}

/** "1m" / "10m" / "3d" / "2mo" → "1 min" / "10 min" / "3 days" / "2 mo". Unknown formats pass through. */
export function humanInterval(s: string): string {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|min|h|d|w|mo|y)$/.exec(s.trim());
  if (!m) return s;
  const n = Number(m[1]);
  const u = m[2];
  const pl = (w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  switch (u) {
    case 's': return `${n} sec`;
    case 'm': case 'min': return `${n} min`;
    case 'h': return `${n} h`;
    case 'd': return pl('day');
    case 'w': return pl('week');
    case 'mo': return `${n} mo`;
    case 'y': return pl('year');
    default: return s;
  }
}

/** ms from now → "10m", "3d" style. */
export function shortInterval(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return `${min}m`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h`;
  const d = Math.round(h / 24);
  if (d < 31) return `${d}d`;
  const mo = Math.round(d / 30);
  if (mo < 12) return `${mo}mo`;
  return `${Math.round(d / 365)}y`;
}

export function longDate(d = new Date()): string {
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
}

export function greeting(d = new Date()): string {
  const h = d.getHours();
  if (h < 4) return '晚安';
  if (h < 11) return '早安';
  if (h < 18) return '午安';
  return '晚上好';
}

export function timeAgo(ts: number, now = Date.now()): string {
  const s = Math.round((now - ts) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function minutesLabel(min: number): string {
  if (min < 60) return `${Math.round(min)}m`;
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** Code points of a string (hanzi alignment is per code point). */
export function chars(s: string): string[] { return [...s]; }

export function isHan(c: string): boolean { return /\p{Script=Han}/u.test(c); }

/** TOCFL level, short: 0 → "N1", 2 → "L1", 6 → "L5". */
export function levelShort(i: number): string {
  return i <= 1 ? `N${i + 1}` : `L${i - 1}`;
}
/** Rough CEFR match of a TOCFL level (Novice levels sit below A1). */
export function levelCefr(i: number): string {
  return ['Pre-A1', 'Pre-A1', 'A1', 'A2', 'B1', 'B2', 'C1'][i] ?? '';
}
/** "18 Dec 2026" from an ISO time. */
export function shortDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
