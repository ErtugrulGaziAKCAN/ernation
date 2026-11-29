import { describe, expect, it } from 'vitest';
import { between, betweenRandom, isPositionKey } from '../src/position';

// A tiny seeded generator so a failure can be replayed.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('between', () => {
  it('keeps order for 1.000 random inserts and never returns equal keys', () => {
    const r = rng(42);
    const keys: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const at = Math.floor(r() * (keys.length + 1));
      const k = between(keys[at - 1] ?? null, keys[at] ?? null);
      expect(isPositionKey(k), k).toBe(true);
      keys.splice(at, 0, k);
    }
    for (let i = 1; i < keys.length; i++) expect(keys[i - 1]! < keys[i]!, `${keys[i - 1]} < ${keys[i]}`).toBe(true);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('keeps order when always inserting at the front, at the end and at one spot', () => {
    let front: string | null = null;
    let end: string | null = null;
    let lo = between(null, null);
    const hi = between(lo, null);
    for (let i = 0; i < 300; i++) {
      const f = between(null, front);
      if (front !== null) expect(f < front).toBe(true);
      front = f;
      const e = between(end, null);
      if (end !== null) expect(e > end).toBe(true);
      end = e;
      const m = between(lo, hi);
      expect(m > lo && m < hi).toBe(true);
      lo = m;
    }
    // Keys stay short when appending: base-62 digits, not one character per insert.
    expect(end!.length).toBeLessThan(12);
  });

  it('is compared the same way as SQLite BINARY (code units)', () => {
    const a = between(null, null);
    const b = between(a, null);
    expect([b, a].sort()).toEqual([a, b]);
    expect(/^[0-9A-Za-z]+$/.test(a + b)).toBe(true);
  });

  it('refuses keys out of order or malformed', () => {
    const a = between(null, null);
    expect(() => between(a, a)).toThrow();
    expect(() => between(between(a, null), a)).toThrow();
    expect(() => between('a!', null)).toThrow();
    expect(() => between('a00', null)).toThrow(); // a fraction never ends in the lowest digit
  });
});

describe('isPositionKey', () => {
  it('accepts keys up to 1024 characters', () => {
    expect(isPositionKey('a0' + 'V'.repeat(1022))).toBe(true);
    expect(isPositionKey('a0' + 'V'.repeat(1023))).toBe(false);
    expect(isPositionKey('')).toBe(false);
  });
});

describe('betweenRandom', () => {
  it('stays strictly between its bounds and two calls with the same bounds differ', () => {
    const r = rng(7);
    for (let i = 0; i < 500; i++) {
      const a = r() < 0.2 ? null : between(null, null) + (r() < 0.5 ? 'V' : '');
      const b = r() < 0.2 ? null : between(a, null);
      const x = betweenRandom(a, b);
      const y = betweenRandom(a, b);
      expect(isPositionKey(x) && isPositionKey(y)).toBe(true);
      expect(x).not.toBe(y);
      for (const k of [x, y]) {
        if (a !== null) expect(k > a, `${k} > ${a}`).toBe(true);
        if (b !== null) expect(k < b, `${k} < ${b}`).toBe(true);
      }
    }
  });

  it('works when the lower bound is a prefix of the upper one', () => {
    for (let i = 0; i < 200; i++) {
      const k = betweenRandom('a0', 'a01');
      expect(k > 'a0' && k < 'a01').toBe(true);
    }
  });
});
