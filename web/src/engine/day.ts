// Study days: a study day starts at 04:00 local time (CONTRACTS §2).

export const DAY_START_HOUR = 4;
const DAY_MS = 86_400_000;

/** Local start (04:00) of the study day containing `ts`. DST-safe (uses local calendar fields). */
export function dayStartOf(ts: number): number {
  const d = new Date(ts);
  if (d.getHours() < DAY_START_HOUR) d.setDate(d.getDate() - 1);
  d.setHours(DAY_START_HOUR, 0, 0, 0);
  return d.getTime();
}

/** Start of the study day `n` days after the one containing `ts` (n may be negative). */
export function dayStartAfter(ts: number, n: number): number {
  const d = new Date(dayStartOf(ts));
  d.setDate(d.getDate() + n);
  d.setHours(DAY_START_HOUR, 0, 0, 0);
  return d.getTime();
}

/** Start of the next study day after `ts`. */
export function nextDayStart(ts: number): number {
  return dayStartAfter(ts, 1);
}

/** "YYYY-MM-DD" of the study day containing `ts`. */
export function studyDay(ts: number): string {
  const d = new Date(dayStartOf(ts));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Study days (as "YYYY-MM-DD") Monday → Sunday of the week containing `ts`. */
export function weekDays(ts: number): string[] {
  const start = dayStartOf(ts);
  const dow = (new Date(start).getDay() + 6) % 7; // Monday = 0
  const out: string[] = [];
  for (let i = 0; i < 7; i++) out.push(studyDay(dayStartAfter(start, i - dow) + 3_600_000));
  return out;
}

/**
 * Fast repeated day lookups for a mostly sorted stream of timestamps (replay).
 */
export class DayCache {
  private start = 0;
  private end = -1;
  private key = '';
  get(ts: number): string {
    if (ts >= this.start && ts < this.end) return this.key;
    this.start = dayStartOf(ts);
    this.end = nextDayStart(ts);
    this.key = studyDay(ts);
    return this.key;
  }
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export { DAY_MS };
