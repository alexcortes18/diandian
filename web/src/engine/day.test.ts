import { describe, expect, it } from 'vitest';
import { dayStartOf, nextDayStart, studyDay, weekDays } from './day';
import { local } from './testutil';

describe('study day (04:00 boundary)', () => {
  it('03:59 belongs to the previous day, 04:00 to the new one', () => {
    expect(studyDay(local(2026, 12, 18, 3, 59))).toBe('2026-12-17');
    expect(studyDay(local(2026, 12, 18, 4, 0))).toBe('2026-12-18');
    expect(studyDay(local(2026, 12, 18, 23, 59))).toBe('2026-12-18');
    expect(studyDay(local(2027, 1, 1, 2, 0))).toBe('2026-12-31');
  });

  it('day start and next day start', () => {
    expect(dayStartOf(local(2026, 12, 18, 3, 0))).toBe(local(2026, 12, 17, 4, 0));
    expect(dayStartOf(local(2026, 12, 18, 9, 0))).toBe(local(2026, 12, 18, 4, 0));
    expect(nextDayStart(local(2026, 12, 18, 9, 0))).toBe(local(2026, 12, 19, 4, 0));
    expect(nextDayStart(local(2026, 12, 18, 3, 0))).toBe(local(2026, 12, 18, 4, 0));
  });

  it('week runs Monday to Sunday', () => {
    // 2026-12-18 is a Friday
    const w = weekDays(local(2026, 12, 18, 10));
    expect(w).toEqual(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);
    // Monday 02:00 still belongs to the previous week's Sunday
    expect(weekDays(local(2026, 12, 21, 2))[6]).toBe('2026-12-20');
  });
});
