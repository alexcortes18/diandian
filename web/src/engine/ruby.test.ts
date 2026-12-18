import { describe, expect, it } from 'vitest';
import { displaySupport, supportFor } from './ruby';
import { SrsState } from './srs';
import { ev } from './testutil';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 1, 12);

function seeded(stability: number, opts: { verified?: boolean; at?: number } = {}) {
  const s = new SrsState();
  const at = opts.at ?? T0;
  s.add([ev({ ts: at, cardId: 'w1:recog', kind: 'seed', data: { stability, difficulty: 5, due: at + stability * DAY } })]);
  if (opts.verified) s.add([ev({ ts: at + 1, cardId: 'w1:recog', kind: 'verify', grade: 3, data: { known: true } })]);
  return s;
}

describe('supportFor', () => {
  it('full without a card or while learning', () => {
    const s = new SrsState();
    expect(supportFor(s, 'w1', T0)).toBe('full');
    s.add([ev({ ts: T0, cardId: 'w1:recog', grade: 3, ex: 'intro' })]);
    expect(supportFor(s, 'w1', T0 + 1000)).toBe('full'); // Learning
    // a listen card alone does not give support
    const s2 = new SrsState();
    s2.add([ev({ ts: T0, cardId: 'w1:listen', grade: 4 })]);
    expect(supportFor(s2, 'w1', T0)).toBe('full');
  });

  it('full below S = 3 d, faint from S = 3 d', () => {
    expect(supportFor(seeded(2.99), 'w1', T0)).toBe('full');
    expect(supportFor(seeded(3), 'w1', T0)).toBe('faint');
    expect(supportFor(seeded(20.9), 'w1', T0)).toBe('faint');
  });

  it('none at S ≥ 21 d with R ≥ 0.85; faint once R drops below', () => {
    const s = seeded(21);
    expect(supportFor(s, 'w1', T0)).toBe('none');
    // R(t) for S=21: find a time where R is just below 0.85
    expect(supportFor(s, 'w1', T0 + 21 * DAY)).toBe('none'); // R ≈ 0.90
    expect(supportFor(s, 'w1', T0 + 60 * DAY)).toBe('faint');
  });

  it('seeded and verified → none even below 21 d', () => {
    expect(supportFor(seeded(5), 'w1', T0 + 10)).toBe('faint');
    expect(supportFor(seeded(5, { verified: true }), 'w1', T0 + 10)).toBe('none');
  });

  it('two peeks in 7 days turn a would-be none word to full', () => {
    const s = seeded(40);
    expect(supportFor(s, 'w1', T0 + DAY)).toBe('none');
    s.add([ev({ ts: T0 + DAY, cardId: 'w1:recog', kind: 'peek' })]);
    expect(supportFor(s, 'w1', T0 + DAY + 10)).toBe('none'); // one peek
    s.add([ev({ ts: T0 + 2 * DAY, cardId: 'w1:recog', kind: 'peek' })]);
    expect(supportFor(s, 'w1', T0 + 2 * DAY + 10)).toBe('full');
    // 7 days after the first peek only one is left in the window
    expect(supportFor(s, 'w1', T0 + 8 * DAY)).toBe('none');
  });

  it('peeks do not change a faint word', () => {
    const s = seeded(5);
    s.add([ev({ ts: T0 + 10, cardId: 'w1:recog', kind: 'peek' }), ev({ ts: T0 + 20, cardId: 'w1:recog', kind: 'peek' })]);
    expect(supportFor(s, 'w1', T0 + 30)).toBe('faint');
  });

  it('reading mode overrides the table', () => {
    expect(displaySupport('pinyin', 'none')).toBe('full');
    expect(displaySupport('hanzi', 'full')).toBe('none');
    expect(displaySupport('auto', 'faint')).toBe('faint');
  });
});
