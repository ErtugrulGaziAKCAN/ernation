// The chart's geometry (Plan 5 Task 7): pure numbers for Chart.tsx's SVG — the value axis' ticks,
// bars (stacked or side by side, vertical or horizontal), line points and donut slices. No DOM:
// labels are measured by an average character width (`fitLabel`), cut with an ellipsis and given
// whole in a <title> by the renderer.

export type Size = { width: number; height: number };
/** One series' values per category (null: no value). */
export type SeriesValues = { values: readonly (number | null)[] };
export type Plot = { x: number; y: number; width: number; height: number };
export type Bar = { series: number; category: number; value: number; x: number; y: number; width: number; height: number };
export type BarLayout = {
  horizontal: boolean;
  plot: Plot;
  ticks: number[];
  /** Where a tick (or any value) sits along the value axis, in px. */
  at(value: number): number;
  /** The centre of each category along the category axis, and the band each gets. */
  centers: number[];
  band: number;
  bars: Bar[];
};
export type LinePoint = { category: number; value: number; x: number; y: number };
export type LineLayout = { plot: Plot; ticks: number[]; at(value: number): number; centers: number[]; band: number; lines: { series: number; path: string; points: LinePoint[] }[] };
export type Slice = { category: number; value: number; percent: number; start: number; end: number; path: string; mid: { x: number; y: number } };
export type DonutLayout = { cx: number; cy: number; r: number; inner: number; slices: Slice[] };

/** An average glyph width of the 12 px axis labels, in px. */
export const CHAR_WIDTH = 7;
const TICK_COUNT = 5;
const PAD = 8;
/** Room above vertical bars (and right of horizontal ones) for their data labels. */
const LABEL_ROOM = 18;
const AXIS_ROOM = 24;
const MAX_BAR = 48;

/**
 * About `count` evenly spaced round values (steps of 1, 2 or 5 × 10ⁿ) from at or below `min` to at
 * or above `max`; an empty range spans 0 and the value (0 and 1 when both are 0). `integer` (counts):
 * no step below 1.
 */
export function niceTicks(min: number, max: number, count: number, integer = false): number[] {
  let lo = Math.min(min, max);
  let hi = Math.max(min, max);
  if (lo === hi) {
    lo = Math.min(0, lo);
    hi = Math.max(0, hi);
    if (lo === hi) return [0, 1];
  }
  const rough = (hi - lo) / Math.max(1, count);
  let step = 10 ** Math.floor(Math.log10(rough));
  const err = rough / step;
  if (err >= 7.07) step *= 10;
  else if (err >= 3.16) step *= 5;
  else if (err >= 1.41) step *= 2;
  if (integer) step = Math.max(1, step);
  // Round to the step's decimals so 0.1 + 0.2 reads 0.3.
  const decimals = Math.max(0, -Math.floor(Math.log10(step)) + 1);
  const round = (v: number) => Number(v.toFixed(decimals));
  const first = Math.floor(lo / step + 1e-9);
  const last = Math.ceil(hi / step - 1e-9);
  const out: number[] = [];
  for (let i = first; i <= last; i++) out.push(round(i * step) + 0);
  return out;
}

/** `text` cut with "…" to fit `width` px at CHAR_WIDTH per character. */
export function fitLabel(text: string, width: number, charWidth = CHAR_WIDTH): string {
  const chars = [...text];
  const max = Math.floor(width / charWidth);
  if (chars.length <= max) return text;
  return max <= 1 ? '…' : `${chars.slice(0, max - 1).join('')}…`;
}

const categoriesOf = (series: readonly SeriesValues[]) => Math.max(0, ...series.map((s) => s.values.length));

/** The value range bars or lines need: each category's stack (or each value), and 0. */
function extent(series: readonly SeriesValues[], stacked: boolean): [number, number] {
  let lo = 0;
  let hi = 0;
  const n = categoriesOf(series);
  for (let c = 0; c < n; c++) {
    let up = 0;
    let down = 0;
    for (const s of series) {
      const v = s.values[c];
      if (v === null || v === undefined || !Number.isFinite(v)) continue;
      if (stacked) {
        if (v > 0) up += v;
        else down += v;
      } else {
        hi = Math.max(hi, v);
        lo = Math.min(lo, v);
      }
    }
    hi = Math.max(hi, up);
    lo = Math.min(lo, down);
  }
  return [lo, hi];
}

/** The widest tick label (with `format`) in px. */
const tickWidth = (ticks: number[], format: (v: number) => string) => Math.max(...ticks.map((t) => [...format(t)].length)) * CHAR_WIDTH;

/**
 * Bars of every series per category: `stacked` puts each series on the one below (positives up,
 * negatives down from 0), else side by side in the category's band. `horizontal` runs the
 * categories down the left side and the values along the bottom. `format` is how ticks read
 * (their width sets the margin); `labelWidth` the room horizontal category labels take; `integer`
 * keeps ticks whole (counts).
 */
export function layoutBars(
  series: readonly SeriesValues[],
  size: Size,
  horizontal: boolean,
  stacked: boolean,
  opts: { format?: (v: number) => string; labelWidth?: number; integer?: boolean } = {},
): BarLayout {
  const format = opts.format ?? String;
  const [lo, hi] = extent(series, stacked);
  const ticks = niceTicks(lo, hi, TICK_COUNT, opts.integer);
  const dLo = ticks[0]!;
  const dHi = ticks.at(-1)!;
  const n = categoriesOf(series);
  let plot: Plot;
  if (horizontal) {
    const left = Math.min(opts.labelWidth ?? Math.round(size.width * 0.3), 160);
    plot = { x: left + PAD, y: PAD, width: Math.max(1, size.width - left - 2 * PAD - LABEL_ROOM * 2), height: Math.max(1, size.height - PAD - AXIS_ROOM) };
  } else {
    const left = tickWidth(ticks, format) + PAD;
    plot = { x: left + PAD, y: LABEL_ROOM, width: Math.max(1, size.width - left - 2 * PAD), height: Math.max(1, size.height - LABEL_ROOM - AXIS_ROOM) };
  }
  const length = horizontal ? plot.width : plot.height;
  const span = dHi - dLo || 1;
  // Value → px along the value axis: up from the bottom (vertical), right from the left (horizontal).
  const at = horizontal ? (v: number) => plot.x + ((v - dLo) / span) * length : (v: number) => plot.y + plot.height - ((v - dLo) / span) * length;
  const across = horizontal ? plot.height : plot.width;
  const band = n > 0 ? across / n : across;
  const centers = Array.from({ length: n }, (_, c) => (horizontal ? plot.y : plot.x) + band * (c + 0.5));
  const groupWidth = Math.min(band * 0.7, stacked ? MAX_BAR : MAX_BAR * Math.max(1, series.length));
  const thick = stacked ? groupWidth : groupWidth / Math.max(1, series.length);

  const bars: Bar[] = [];
  for (let c = 0; c < n; c++) {
    let up = 0;
    let down = 0;
    series.forEach((s, i) => {
      const v = s.values[c];
      if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return;
      let from: number;
      let to: number;
      if (stacked) {
        from = v > 0 ? up : down;
        to = from + v;
        if (v > 0) up = to;
        else down = to;
      } else {
        from = 0;
        to = v;
      }
      const a = at(from);
      const b = at(to);
      const start = centers[c]! - groupWidth / 2 + (stacked ? 0 : i * thick);
      bars.push(
        horizontal
          ? { series: i, category: c, value: v, x: Math.min(a, b), y: start, width: Math.abs(b - a), height: thick }
          : { series: i, category: c, value: v, x: start, y: Math.min(a, b), width: thick, height: Math.abs(b - a) },
      );
    });
  }
  return { horizontal, plot, ticks, at, centers, band, bars };
}

/** A line per series through its values (a null breaks it), on the same axes as vertical bars. */
export function layoutLine(series: readonly SeriesValues[], size: Size, opts: { format?: (v: number) => string; integer?: boolean } = {}): LineLayout {
  const base = layoutBars(series, size, false, false, opts);
  const lines = series.map((s, i) => {
    const points: LinePoint[] = [];
    let path = '';
    let open = false;
    s.values.forEach((v, c) => {
      if (v === null || v === undefined || !Number.isFinite(v)) {
        open = false;
        return;
      }
      const p = { category: c, value: v, x: base.centers[c]!, y: base.at(v) };
      points.push(p);
      path += `${open ? 'L' : 'M'}${round(p.x)} ${round(p.y)}`;
      open = true;
    });
    return { series: i, path, points };
  });
  return { plot: base.plot, ticks: base.ticks, at: base.at, centers: base.centers, band: base.band, lines };
}

const round = (v: number) => Math.round(v * 100) / 100;
const point = (cx: number, cy: number, r: number, a: number) => `${round(cx + r * Math.cos(a))} ${round(cy + r * Math.sin(a))}`;

/** A ring segment from angle `a0` to `a1` (radians, clockwise from 12 o'clock); a whole ring is two halves. */
function arc(cx: number, cy: number, r: number, inner: number, a0: number, a1: number): string {
  if (a1 - a0 >= 2 * Math.PI - 1e-9) {
    const mid = a0 + Math.PI;
    return `${arc(cx, cy, r, inner, a0, mid)} ${arc(cx, cy, r, inner, mid, a0 + 2 * Math.PI)}`;
  }
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${point(cx, cy, r, a0)} A${r} ${r} 0 ${large} 1 ${point(cx, cy, r, a1)} L${point(cx, cy, inner, a1)} A${inner} ${inner} 0 ${large} 0 ${point(cx, cy, inner, a0)} Z`;
}

/** The first series' positive values as slices of a ring, from 12 o'clock clockwise. */
export function layoutDonut(series: readonly SeriesValues[], size: Size): DonutLayout {
  const cx = size.width / 2;
  const cy = size.height / 2;
  const r = Math.max(1, Math.min(size.width, size.height) / 2 - PAD);
  const inner = r * 0.6;
  const values = series[0]?.values ?? [];
  const total = values.reduce<number>((s, v) => s + (v !== null && Number.isFinite(v) && v > 0 ? v : 0), 0);
  const slices: Slice[] = [];
  if (total > 0) {
    let a = -Math.PI / 2;
    values.forEach((v, c) => {
      if (v === null || !Number.isFinite(v) || v <= 0) return;
      const sweep = (v / total) * 2 * Math.PI;
      const mid = a + sweep / 2;
      const mr = (r + inner) / 2;
      slices.push({
        category: c, value: v, percent: Math.round((v / total) * 1000) / 10,
        start: a, end: a + sweep, path: arc(cx, cy, r, inner, a, a + sweep),
        mid: { x: cx + mr * Math.cos(mid), y: cy + mr * Math.sin(mid) },
      });
      a += sweep;
    });
  }
  return { cx, cy, r, inner, slices };
}
