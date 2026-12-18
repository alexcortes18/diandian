import { describe, expect, it } from 'vitest';
import { budgetInfo, capMicroFromEnv, costMicro, inputTokenBound, worstCaseMicro } from './_budget';
import { SCENARIOS } from './_scenarios';
import { parseCorrection } from './_prompts';

describe('cost math', () => {
  it('prices Haiku 5.5 usage with the 1.1× safety multiplier', () => {
    expect(costMicro({ input_tokens: 100_000, output_tokens: 0 })).toBe(11_000); // $0.10/MTok × 1.1
    expect(costMicro({ input_tokens: 0, output_tokens: 1_000_000 })).toBe(550_000); // $0.50/MTok × 1.1
    expect(costMicro({ input_tokens: 1000, output_tokens: 300 })).toBe(275);
    expect(costMicro({ input_tokens: 0, output_tokens: 0 })).toBe(0);
  });
  it('uses the long-prompt row above 100K prompt tokens (cache tokens included)', () => {
    expect(costMicro({ input_tokens: 100_001, output_tokens: 0 })).toBe(Math.ceil(100_001 * 0.5 * 1.1));
    expect(costMicro({ input_tokens: 60_000, cache_read_input_tokens: 50_000, output_tokens: 0 })).toBe(Math.ceil((60_000 * 0.5 + 50_000 * 0.05) * 1.1));
  });
  it('input bound is at least the UTF-8 byte count', () => {
    expect(inputTokenBound(['你好'], 1)).toBe(6 + 16 + 64);
    expect(worstCaseMicro(1000, 300)).toBe(275);
  });
  it('AI_CAP_USD defaults to $2 and never becomes unlimited', () => {
    expect(capMicroFromEnv({})).toBe(2_000_000);
    expect(capMicroFromEnv({ AI_CAP_USD: '5' })).toBe(5_000_000);
    expect(capMicroFromEnv({ AI_CAP_USD: 'lots' })).toBe(2_000_000);
    expect(capMicroFromEnv({ AI_CAP_USD: '-1' })).toBe(2_000_000);
    expect(capMicroFromEnv({ AI_CAP_USD: '0' })).toBe(0);
  });
  it('budget flags', () => {
    const now = Date.UTC(2026, 0, 31);
    expect(budgetInfo(1_599_999, 2_000_000, now)).toMatchObject({ month: '2026-01', warn: false, blocked: false });
    expect(budgetInfo(1_600_000, 2_000_000, now)).toMatchObject({ warn: true, blocked: false });
    expect(budgetInfo(2_000_000, 2_000_000, now)).toMatchObject({ warn: true, blocked: true, spentUsd: 2 });
  });
});

describe('scenarios', () => {
  it('8–10 scenarios with unique keys, Traditional openings and words', () => {
    expect(SCENARIOS.length).toBeGreaterThanOrEqual(8);
    expect(SCENARIOS.length).toBeLessThanOrEqual(10);
    expect(new Set(SCENARIOS.map((s) => s.key)).size).toBe(SCENARIOS.length);
    // A few Simplified-only characters that must never appear.
    const simplified = /[们这说话买车钱饮颗点么还过来时间吗请问开对]/;
    for (const s of SCENARIOS) {
      expect(s.opening).toMatch(/\p{Script=Han}/u);
      expect(s.opening).not.toMatch(simplified);
      for (const w of s.words) expect(w).not.toMatch(simplified);
      expect(s.level).toBeLessThanOrEqual(3);
    }
  });
});

describe('parseCorrection', () => {
  it('null, fenced JSON, garbage', () => {
    expect(parseCorrection('null', 'x')).toBeNull();
    expect(parseCorrection('```json\n{"original":"a","better":"b","note":"n"}\n```', 'a')).toEqual({ original: 'a', better: 'b', note: 'n' });
    expect(parseCorrection('Sure! {"better": 3}', 'a')).toBeNull();
    expect(parseCorrection('not json', 'a')).toBeNull();
  });
});
