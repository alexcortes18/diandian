// 04:00 study-day boundary across DST in several zones. Run: npx vitest run --config review/vitest.config.ts review/day
import { describe, expect, it } from 'vitest';
import { dayStartOf, dayStartAfter, nextDayStart, studyDay, weekDays, DayCache } from '../src/engine/day';

const ZONES = ['America/New_York', 'Europe/London', 'Australia/Lord_Howe', 'America/Havana', 'America/Asuncion', 'Asia/Taipei', 'Pacific/Apia', 'Africa/Cairo', 'America/Santiago'];
describe('study day across DST', () => {
  for (const tz of ZONES) {
    it(tz, () => {
      const prev = process.env.TZ; process.env.TZ = tz;
      try {
        const bad: string[] = [];
        let prevKey = ''; let prevStart = 0;
        for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 15 * 60_000) {
          const s = dayStartOf(t), n = nextDayStart(t);
          if (!(s <= t && t < n)) bad.push(`bounds ${new Date(t).toISOString()}`);
          if (new Date(s).getHours() !== 4 && !bad.length) bad.push(`start not 04:00 ${new Date(s).toString()}`);
          if (dayStartOf(n) !== n) bad.push(`next not fixed point ${new Date(n).toString()}`);
          const key = studyDay(t);
          if (key === prevKey && s !== prevStart) bad.push(`same key different start ${key}`);
          if (key !== prevKey && s === prevStart) bad.push(`different key same start ${key}`);
          prevKey = key; prevStart = s;
          if (bad.length > 3) break;
        }
        // DayCache must agree with studyDay on a sorted stream
        const dc = new DayCache();
        for (let t = Date.UTC(2026, 2, 1); t < Date.UTC(2026, 4, 1); t += 7 * 60_000) if (dc.get(t) !== studyDay(t)) { bad.push('daycache ' + new Date(t).toISOString()); break; }
        // week list is 7 distinct consecutive study days
        for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += 6 * 3_600_000) { const w = weekDays(t); if (new Set(w).size !== 7) { bad.push('week ' + new Date(t).toISOString() + ' ' + w.join()); break; } }
        expect(bad).toEqual([]);
      } finally { process.env.TZ = prev; }
    });
  }
});
