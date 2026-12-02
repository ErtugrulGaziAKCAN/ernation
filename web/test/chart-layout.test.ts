import { describe, expect, it } from 'vitest';
import { fitLabel, layoutBars, layoutDonut, layoutLine, niceTicks } from '../src/database/chart/layout';

// The chart's geometry (Plan 5 Task 7): pure numbers for the SVG renderer — axis ticks, bars
// (stacked or side by side, vertical or horizontal), line points and donut slices.

const SIZE = { width: 600, height: 300 };
const two = [
  { values: [3, 5, 0] },
  { values: [2, null, 4] },
];

describe('niceTicks', () => {
  it('niceTicks(0, 97, 5) = [0, 20, 40, 60, 80, 100]', () => {
    expect(niceTicks(0, 97, 5)).toEqual([0, 20, 40, 60, 80, 100]);
  });

  it('covers negatives, fractions and an empty range without float noise', () => {
    expect(niceTicks(-12, 30, 4)).toEqual([-20, -10, 0, 10, 20, 30]);
    expect(niceTicks(0, 0.7, 4)).toEqual([0, 0.2, 0.4, 0.6, 0.8]);
    expect(niceTicks(0, 0, 5)).toEqual([0, 1]);
    expect(niceTicks(5, 5, 5)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('counts take whole steps', () => {
    expect(niceTicks(0, 2, 5)).toEqual([0, 0.5, 1, 1.5, 2]);
    expect(niceTicks(0, 2, 5, true)).toEqual([0, 1, 2]);
  });
});

describe('layoutBars', () => {
  it('stacked bars sum to the category total', () => {
    const l = layoutBars(two, SIZE, false, true);
    const scale = l.plot.height / (l.ticks.at(-1)! - l.ticks[0]!);
    for (const [c, total] of [[0, 5], [1, 5], [2, 4]] as const) {
      const mine = l.bars.filter((b) => b.category === c);
      expect(mine.reduce((s, b) => s + b.height, 0)).toBeCloseTo(total * scale, 6);
      // Stacked: one column, each segment on the one below.
      expect(new Set(mine.map((b) => b.x)).size).toBe(1);
    }
    // A null or zero value draws nothing.
    expect(l.bars.filter((b) => b.category === 1)).toHaveLength(1);
    expect(l.bars.every((b) => b.y >= l.plot.y - 1e-9 && b.y + b.height <= l.plot.y + l.plot.height + 1e-9)).toBe(true);
  });

  it('horizontal bars swap axes', () => {
    const one = [{ values: [10, 20, 40] }];
    const v = layoutBars(one, SIZE, false, false);
    const h = layoutBars(one, SIZE, true, false);
    // Vertical: equal widths, heights follow the values; horizontal: equal heights, widths follow them.
    expect(new Set(v.bars.map((b) => b.width)).size).toBe(1);
    expect(v.bars[2]!.height / v.bars[0]!.height).toBeCloseTo(4, 6);
    expect(new Set(h.bars.map((b) => b.height)).size).toBe(1);
    expect(h.bars[2]!.width / h.bars[0]!.width).toBeCloseTo(4, 6);
    // Categories run down the side, the value axis along the bottom.
    expect(h.bars[0]!.y).toBeLessThan(h.bars[1]!.y);
    expect(new Set(h.bars.map((b) => b.x)).size).toBe(1);
    expect(h.horizontal).toBe(true);
  });

  it('side by side bars share their category band', () => {
    const l = layoutBars(two, SIZE, false, false);
    const first = l.bars.filter((b) => b.category === 0);
    expect(first).toHaveLength(2);
    expect(first[0]!.x + first[0]!.width).toBeLessThanOrEqual(first[1]!.x);
    expect(l.bars.find((b) => b.category === 2 && b.series === 1)!.value).toBe(4);
  });

  it('a negative value hangs below the zero line', () => {
    const l = layoutBars([{ values: [5, -5] }], SIZE, false, false);
    const [up, down] = l.bars;
    expect(up!.y + up!.height).toBeCloseTo(down!.y, 6);
    expect(up!.height).toBeCloseTo(down!.height, 6);
  });
});

describe('layoutLine and layoutDonut', () => {
  it('a line skips its null values', () => {
    const l = layoutLine(two, SIZE);
    expect(l.lines[0]!.points).toHaveLength(3);
    expect(l.lines[1]!.points.map((p) => p.category)).toEqual([0, 2]);
    // The gap starts a new segment.
    expect(l.lines[1]!.path.match(/M/g)).toHaveLength(2);
  });

  it('donut angles sum to 2π', () => {
    const d = layoutDonut([{ values: [3, 1, 0, 4, null] }], SIZE);
    expect(d.slices.reduce((s, x) => s + (x.end - x.start), 0)).toBeCloseTo(2 * Math.PI, 9);
    expect(d.slices.map((s) => s.category)).toEqual([0, 1, 3]);
    expect(d.slices.map((s) => s.percent)).toEqual([37.5, 12.5, 50]);
    expect(layoutDonut([{ values: [0, null] }], SIZE).slices).toEqual([]);
    // One slice is the whole ring.
    const whole = layoutDonut([{ values: [7] }], SIZE).slices;
    expect(whole[0]!.end - whole[0]!.start).toBeCloseTo(2 * Math.PI, 9);
  });
});

describe('fitLabel', () => {
  it('cuts a label that does not fit with an ellipsis', () => {
    expect(fitLabel('Tamamlandı', 200)).toBe('Tamamlandı');
    const cut = fitLabel('Ödeme akışının uçtan uca testleri', 60);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut.length).toBeLessThan(12);
    expect(fitLabel('Uzun', 3)).toBe('…');
  });
});
