import { defaultChart, formatNumber, type ChartSettings as ChartConfig, type FullView, type GroupBy, type NumberRange, type OptionColor, type Schema } from '@ernation/shared';
import { Download, SlidersHorizontal } from 'lucide-react';
import { memo, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { errorText, useT, type Locale, type Messages } from '../../i18n';
import { MenuItem, Popover } from '../../ui/Popover';
import { toast } from '../../ui/toast';
import type { CellCtx } from '../cells';
import type { DbState, DbStore } from '../db-store';
import { chartSeries, type ChartData, type KeyLabels } from './chart-model';
import { ChartSettings } from './ChartSettings';
import { download, fileName, toPng, toSvg } from './export';
import { CHAR_WIDTH, fitLabel, layoutBars, layoutDonut, layoutLine, type Size } from './layout';
import './chart.css';

// The chart view (Plan 5 Task 7, parity "Grafik"): vertical and horizontal bars, a line, a donut or
// one number, drawn as our own SVG from the query's group counts and calculations (chart-model.ts;
// the server computes them on the reader's masked rows, F5). The SVG is one tab stop with an
// accessible summary; the arrow keys (or the pointer) move a tooltip with the value and its share,
// read out politely only when the keyboard moved it; a visually hidden table holds every value for
// screen readers. The marks are built once per answer and size: hovering redraws only the overlay. "Grafik ayarları" (`edit`) sets the
// chart through the view's `update`; "Dışa aktar" saves it as PNG or SVG.

/** Series colours when the axis has none of its own: blue first (F30, theme.css `--chart-<c>`); grey is the empty group's. */
export const PALETTE: readonly OptionColor[] = ['blue', 'orange', 'green', 'purple', 'pink', 'yellow', 'red', 'brown'];
/**
 * Palette indexes for `n` slices of a ring: in order, wrapping past `k` colours, except that the
 * last slice never takes the colour of the first one it closes the ring against (re-review N1).
 */
export function ringColors(n: number, k: number): number[] {
  const idx = Array.from({ length: n }, (_, i) => i % k);
  if (n > 2 && k > 2 && idx[n - 1] === idx[0]) {
    const taken = new Set([idx[0], idx[n - 2]]);
    idx[n - 1] = [...Array(k).keys()].find((c) => !taken.has(c))!;
  }
  return idx;
}

/** One colour ("Renk" other than Otomatik): series and slices tell apart by shade, lines by dash (review M3). */
export const SHADES = [1, 0.7, 0.45, 0.25] as const;
export const DASHES = ['', '6 4', '2 3', '10 3 2 3'] as const;
const chartColor = (c: OptionColor) => `var(--chart-${c})`;
const HEIGHT = 320;
const NUMBER_HEIGHT = 160;
const TITLE_HEIGHT = 32;
const LEGEND_ROW = 22;
/** The fewest px between two category labels along the bottom. */
const LABEL_GAP = 56;
const DEFAULT_RANGE: NumberRange = { start: 0, end: 1000, step: 100 };
const RELATIVE_KEYS = new Set(['today', 'yesterday', 'tomorrow', 'past_7_days', 'past_30_days', 'next_7_days', 'next_30_days']);

const isRange = (by: GroupBy['by']): by is NumberRange => typeof by === 'object' && by !== null;

/**
 * The labels of the group keys the schema and `people` do not name: the empty group, status
 * groups, checkboxes, dates by their grouping, number ranges, people the reader may list, related
 * pages by title, text (a formula's "hidden" too) as it is.
 */
export function keyLabels(schema: Schema, m: Messages, locale: Locale, ctx: Pick<CellCtx, 'users' | 'titles'>): KeyLabels {
  const mc = m.database.chart;
  const day = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const month = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const num = new Intl.NumberFormat(locale, { maximumFractionDigits: 6 });
  return (key, axis) => {
    const prop = schema.properties.find((p) => p.id === axis.property);
    const name = prop?.name ?? '';
    if (key === '') return mc.empty(name);
    const t = prop?.type;
    if (t === 'status' && axis.by === 'group') return (m.database.status.groups as Record<string, string>)[key] ?? key;
    if (t === 'checkbox') return key === 'true' ? mc.checked : mc.unchecked;
    if (t === 'people' || t === 'created_by' || t === 'last_edited_by') return ctx.users.get(key)?.name || '?';
    if (t === 'relation') return ctx.titles.get(key) || m.untitled;
    if (t === 'formula' || t === 'rollup') {
      const title = ctx.titles.get(key) ?? ctx.users.get(key)?.name;
      if (title) return title;
    }
    if (RELATIVE_KEYS.has(key)) return mc.relative[key] ?? key;
    let d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
    if (d) {
      const text = day.format(Date.UTC(+d[1]!, +d[2]! - 1, +d[3]!));
      return axis.by === 'week' ? mc.weekOf(text) : text;
    }
    d = /^(\d{4})-(\d{2})$/.exec(key);
    if (d) return month.format(Date.UTC(+d[1]!, +d[2]! - 1, 1));
    const numeric = t === 'number' || t === 'unique_id' || ((t === 'formula' || t === 'rollup') && isRange(axis.by));
    if (numeric) {
      const r = isRange(axis.by) ? axis.by : DEFAULT_RANGE;
      if (key === 'below') return `< ${num.format(r.start)}`;
      if (key === 'above') return `≥ ${num.format(r.end)}`;
      const lo = Number(key);
      if (Number.isFinite(lo)) return `${num.format(lo)}–${num.format(Math.min(Number((lo + r.step).toPrecision(12)), r.end))}`;
    }
    return key;
  };
}

/** How a chart's values read: counts as whole numbers, a number property's values in its format. */
function valueFormat(chart: ChartConfig, schema: Schema, locale: Locale): (v: number) => string {
  const plain = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  if (chart.y.fn === 'count') return (v) => plain.format(v);
  const prop = schema.properties.find((p) => p.id === chart.y.property);
  if (prop?.type !== 'number') return (v) => plain.format(v);
  return (v) => formatNumber(v, { format: prop.config.format, decimals: prop.config.decimals ?? (Number.isInteger(v) ? 0 : 2) }, locale);
}

/** What the chart counts: "Say", or "Toplam: Sayı". */
export function yLabel(chart: ChartConfig, schema: Schema, m: Messages): string {
  if (chart.y.fn === 'count') return m.database.chart.count;
  const prop = schema.properties.find((p) => p.id === chart.y.property);
  return m.database.chart.yOf(m.database.rollup.functions[chart.y.fn], prop?.name ?? '');
}

/** The width of the element `ref` points at, following resizes. */
function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref]);
  return width;
}

/** A mark's paint: its colour, and in one colour its shade (fill) or dash (line), outlined so it keeps 3:1. */
type Paint = { color: string; shade: number; dash: string; mono: boolean };
const fillStyle = (p: Paint): CSSProperties => (p.mono ? { fillOpacity: p.shade, stroke: p.color } : {});

type LegendItem = { label: string; paint: Paint };

/** Legend items laid out in rows within `width`. */
function legendRows(items: LegendItem[], width: number): (LegendItem & { x: number; y: number; full: string })[] {
  const out: (LegendItem & { x: number; y: number; full: string })[] = [];
  let x = 0;
  let row = 0;
  for (const it of items) {
    const label = fitLabel(it.label, 180);
    const w = 24 + [...label].length * CHAR_WIDTH + 16;
    if (x > 0 && x + w > width) {
      x = 0;
      row++;
    }
    out.push({ ...it, x, y: row * LEGEND_ROW, label, full: it.label });
    x += w;
  }
  return out;
}

/** One category's tooltip: its label and each series' value with its share (in the app's language). */
export function tooltipLines(data: ChartData, at: number, format: (v: number) => string, m: Messages, locale: Locale, kind: ChartConfig['kind'], stacked: boolean): string[] {
  const pct = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const positive = (v: number | null) => (v !== null && v > 0 ? v : 0);
  const whole = stacked
    ? data.series.reduce((s, x) => s + positive(x.values[at] ?? null), 0)
    : (data.series[0]?.values ?? []).reduce<number>((s, v) => s + positive(v), 0);
  const lines: string[] = [];
  for (const s of kind === 'donut' ? data.series.slice(0, 1) : data.series) {
    const v = s.values[at];
    // A stack's series with nothing in this category is not listed.
    if (v === null || v === undefined || (stacked && v === 0)) continue;
    const value = whole > 0 && v >= 0 ? m.database.chart.percent(format(v), pct.format((v / whole) * 100)) : format(v);
    lines.push(s.label ? `${s.label}: ${value}` : value);
  }
  return lines;
}

type Scene = {
  width: number;
  height: number;
  titleHeight: number;
  /** Axes, marks, labels, legend and title: built once per answer, settings and width. */
  content: ReactNode;
  /** The category under a point of the plot, or null. */
  bandOf: ((x: number, y: number) => number | null) | null;
  /** Where the tooltip of category i points. */
  tipAt(i: number): { x: number; y: number };
  /** What marks the hovered category: a band behind the bars, a ring around a slice, a dot on a line. */
  overlay(i: number): ReactNode;
  /** The overlay goes behind the marks (a band) or over them (a ring, dots). */
  behind: boolean;
};

/** The chart's whole drawing for `data` at `width` (no hover state: that is the overlay's). */
function buildScene(data: ChartData, chart: ChartConfig, stacked: boolean, width: number, format: (v: number) => string): Scene {
  const n = data.categories.length;
  const mono = chart.colors !== 'auto' ? chartColor(chart.colors) : null;
  const byCategory = chart.kind !== 'line' && !stacked && data.categories.some((c) => c.color !== null);
  const paint = (color: string, k: number, many: boolean): Paint =>
    mono && many ? { color: mono, shade: SHADES[k % SHADES.length]!, dash: DASHES[k % DASHES.length]!, mono: true } : { color, shade: 1, dash: '', mono: false };
  const manySeries = data.series.length > 1;
  const ring = ringColors(data.categories.length, PALETTE.length);
  // One colour: a donut's shades never repeat next to each other around the ring either.
  const ringShades = ringColors(data.categories.length, SHADES.length);
  const seriesPaint = (j: number) => paint(mono ?? chartColor(data.series[j]?.color ?? PALETTE[j % PALETTE.length]!), j, manySeries);
  const markPaint = (i: number, j: number): Paint => {
    if (chart.kind === 'donut') return paint(mono ?? chartColor(data.categories[i]?.color ?? PALETTE[ring[i] ?? 0]!), ringShades[i] ?? 0, true);
    if (mono) return seriesPaint(j);
    if (byCategory) return paint(chartColor(data.categories[i]?.color ?? PALETTE[0]!), 0, false);
    return seriesPaint(j);
  };
  const legend: LegendItem[] = !chart.legend
    ? []
    : chart.kind === 'donut'
      ? data.categories.map((c, i) => {
          const v = data.series[0]?.values[i];
          return { label: chart.data_labels && v !== null && v !== undefined ? `${c.label} · ${format(v)}` : c.label, paint: markPaint(i, 0) };
        })
      : manySeries || stacked
        ? data.series.map((s, j) => ({ label: s.label, paint: seriesPaint(j) }))
        : [];
  const legendItems = legendRows(legend, Math.max(100, width - 16));
  const legendHeight = legendItems.length ? legendItems.at(-1)!.y + LEGEND_ROW + 8 : 0;
  const titleHeight = chart.title ? TITLE_HEIGHT : 0;
  const horizontal = chart.kind === 'bar_h';
  const plotHeight = horizontal ? Math.max(200, n * 28 + 40) : HEIGHT;
  const size: Size = { width: Math.max(160, width), height: plotHeight };
  const height = titleHeight + plotHeight + legendHeight;
  const longest = Math.max(0, ...data.categories.map((c) => [...c.label].length));
  const labelWidth = Math.min(160, Math.max(48, longest * CHAR_WIDTH + 8), Math.round(size.width * 0.3));

  const marks: ReactNode[] = [];
  const axes: ReactNode[] = [];
  const labels: ReactNode[] = [];
  let bandOf: Scene['bandOf'] = null;
  let tipAt: Scene['tipAt'] = () => ({ x: size.width / 2, y: 0 });
  let overlay: Scene['overlay'] = () => null;

  if (chart.kind === 'donut') {
    const d = layoutDonut(data.series, size);
    for (const s of d.slices) {
      const c = data.categories[s.category]!;
      const p = markPaint(s.category, 0);
      marks.push(
        <path key={c.key} d={s.path} fill={p.color} style={fillStyle(p)} className="chart-mark" data-testid="chart-slice" data-category={c.key} data-value={s.value}>
          <title>{c.label}</title>
        </path>,
      );
    }
    const total = (data.series[0]?.values ?? []).reduce<number>((a, v) => a + (v !== null && v > 0 ? v : 0), 0);
    labels.push(
      <text key="total" x={d.cx} y={d.cy} className="chart-total" textAnchor="middle" dominantBaseline="middle">
        {format(total)}
      </text>,
    );
    const at = new Map(d.slices.map((x) => [x.category, x]));
    bandOf = (x, y) => {
      const dx = x - d.cx;
      const dy = y - d.cy;
      const r = Math.hypot(dx, dy);
      if (r < d.inner || r > d.r) return null;
      // The angle from 12 o'clock, clockwise, as the slices are laid out.
      let a = Math.atan2(dy, dx);
      if (a < -Math.PI / 2) a += 2 * Math.PI;
      return d.slices.find((x) => a >= x.start && a < x.end)?.category ?? null;
    };
    tipAt = (i) => at.get(i)?.mid ?? { x: d.cx, y: d.cy };
    overlay = (i) => {
      const s = at.get(i);
      return s ? <path d={s.path} className="chart-active-ring" /> : null;
    };
  } else {
    const opts = { format, labelWidth, integer: chart.y.fn === 'count' };
    const geo = chart.kind === 'line' ? layoutLine(data.series, size, opts) : layoutBars(data.series, size, horizontal, stacked, opts);
    const { plot, ticks, at, centers, band } = geo;
    // Grid lines and tick labels along the value axis; the zero line is the axis.
    for (const t of ticks) {
      const p = at(t);
      axes.push(
        horizontal ? (
          <line key={`g${t}`} x1={p} x2={p} y1={plot.y} y2={plot.y + plot.height} className={t === 0 ? 'chart-axis' : 'chart-grid'} />
        ) : (
          <line key={`g${t}`} x1={plot.x} x2={plot.x + plot.width} y1={p} y2={p} className={t === 0 ? 'chart-axis' : 'chart-grid'} />
        ),
      );
      labels.push(
        horizontal ? (
          <text key={`t${t}`} x={p} y={plot.y + plot.height + 16} textAnchor="middle" className="chart-label">
            {format(t)}
          </text>
        ) : (
          <text key={`t${t}`} x={plot.x - 8} y={p} textAnchor="end" dominantBaseline="middle" className="chart-label">
            {format(t)}
          </text>
        ),
      );
    }
    // Category labels: every one that has room (a crowded axis skips some; each keeps its <title>).
    const every = horizontal ? Math.max(1, Math.ceil(16 / band)) : Math.max(1, Math.ceil(LABEL_GAP / band));
    data.categories.forEach((c, i) => {
      if (i % every !== 0) return;
      const room = horizontal ? labelWidth - 8 : band * every - 4;
      labels.push(
        horizontal ? (
          <text key={`c${c.key}`} x={plot.x - 8} y={centers[i]} textAnchor="end" dominantBaseline="middle" className="chart-label" data-testid="chart-category">
            <title>{c.label}</title>
            {fitLabel(c.label, room)}
          </text>
        ) : (
          <text key={`c${c.key}`} x={centers[i]} y={plot.y + plot.height + 16} textAnchor="middle" className="chart-label" data-testid="chart-category">
            <title>{c.label}</title>
            {fitLabel(c.label, room)}
          </text>
        ),
      );
    });
    if (chart.kind === 'line') {
      const lg = geo as ReturnType<typeof layoutLine>;
      for (const l of lg.lines) {
        const s = data.series[l.series]!;
        const p = seriesPaint(l.series);
        marks.push(<path key={`l${s.key}`} d={l.path} fill="none" stroke={p.color} strokeDasharray={p.dash || undefined} className="chart-line" data-testid="chart-line" />);
        for (const pt of l.points) {
          marks.push(<circle key={`p${s.key}:${pt.category}`} cx={pt.x} cy={pt.y} r={3.5} fill={p.color} data-testid="chart-point" data-category={data.categories[pt.category]!.key} data-value={pt.value} />);
          if (chart.data_labels) {
            labels.push(
              <text key={`v${s.key}:${pt.category}`} x={pt.x} y={pt.y - 9} textAnchor="middle" className="chart-label chart-value">
                {format(pt.value)}
              </text>,
            );
          }
        }
      }
      overlay = (i) =>
        lg.lines.flatMap((l) => {
          const pt = l.points.find((x) => x.category === i);
          return pt ? [<circle key={l.series} cx={pt.x} cy={pt.y} r={5.5} fill={seriesPaint(l.series).color} className="chart-active-dot" />] : [];
        });
    } else {
      const bg = geo as ReturnType<typeof layoutBars>;
      for (const b of bg.bars) {
        const c = data.categories[b.category]!;
        const s = data.series[b.series]!;
        const p = markPaint(b.category, b.series);
        marks.push(
          <rect
            key={`b${s.key}:${c.key}`}
            x={b.x}
            y={b.y}
            width={Math.max(0, b.width)}
            height={Math.max(0, b.height)}
            rx={2}
            fill={p.color}
            style={fillStyle(p)}
            className="chart-mark"
            data-testid="chart-bar"
            data-category={c.key}
            data-series={s.key}
            data-value={b.value}
          />,
        );
      }
      if (chart.data_labels) {
        // Side by side: each bar's value; stacked: the stack's total, past its end.
        const totals = new Map<string, { value: number; bar: (typeof bg.bars)[number] }>();
        for (const b of bg.bars) {
          const k = stacked ? `${b.category}` : `${b.category}:${b.series}`;
          const have = totals.get(k);
          const value = (have?.value ?? 0) + b.value;
          const far = !have || (horizontal ? b.x + b.width > have.bar.x + have.bar.width : b.y < have.bar.y) ? b : have.bar;
          totals.set(k, { value, bar: far });
        }
        for (const [k, { value, bar }] of totals) {
          labels.push(
            horizontal ? (
              <text key={`v${k}`} x={bar.x + bar.width + 6} y={bar.y + bar.height / 2} dominantBaseline="middle" className="chart-label chart-value">
                {format(value)}
              </text>
            ) : (
              <text key={`v${k}`} x={bar.x + bar.width / 2} y={bar.y - 6} textAnchor="middle" className="chart-label chart-value">
                {format(value)}
              </text>
            ),
          );
        }
      }
    }
    if (chart.kind !== 'line') {
      overlay = (i) =>
        horizontal ? (
          <rect className="chart-hover" x={plot.x} width={plot.width} y={centers[i]! - band / 2} height={band} />
        ) : (
          <rect className="chart-hover" y={plot.y} height={plot.height} x={centers[i]! - band / 2} width={band} />
        );
    } else {
      const dots = overlay;
      overlay = (i) => (
        <>
          <line className="chart-hover-line" x1={centers[i]} x2={centers[i]} y1={plot.y} y2={plot.y + plot.height} />
          {dots(i)}
        </>
      );
    }
    bandOf = (x, y) => {
      const along = horizontal ? y - plot.y : x - plot.x;
      const i = Math.floor(along / band);
      return i >= 0 && i < n ? i : null;
    };
    // Below the hovered row (horizontal), or inside the top of the hovered column.
    tipAt = (i) => (horizontal ? { x: plot.x + plot.width / 2, y: centers[i]! + band / 2 } : { x: centers[i]!, y: plot.y });
  }

  const content = (
    <>
      {chart.title && (
        <text x={8} y={22} className="chart-title" data-testid="chart-title">
          <title>{chart.title}</title>
          {fitLabel(chart.title, size.width - 16, 9)}
        </text>
      )}
      <g transform={`translate(0 ${titleHeight})`}>
        {axes}
        <g data-layer="marks">{marks}</g>
        {labels}
      </g>
      {legendItems.length > 0 && (
        <g transform={`translate(8 ${titleHeight + plotHeight + 4})`} data-testid="chart-legend">
          {legendItems.map((it, i) => (
            <g key={i} transform={`translate(${it.x} ${it.y})`}>
              {chart.kind === 'line' ? (
                <line x1={0} x2={16} y1={9} y2={9} stroke={it.paint.color} strokeDasharray={it.paint.dash || undefined} className="chart-line" />
              ) : (
                <rect width={12} height={12} y={3} rx={2} fill={it.paint.color} style={fillStyle(it.paint)} className="chart-swatch" />
              )}
              <text x={22} y={9} dominantBaseline="middle" className="chart-label">
                <title>{it.full}</title>
                {it.label}
              </text>
            </g>
          ))}
        </g>
      )}
    </>
  );
  return { width: size.width, height, titleHeight, content, bandOf, tipAt, overlay, behind: chart.kind === 'bar_v' || chart.kind === 'bar_h' };
}

/** The drawing, kept as it is while only the hover changes (review M5). */
const Drawing = memo(function Drawing({ content }: { content: ReactNode }) {
  return <>{content}</>;
});

/** The SVG of a chart (not the number kind): the drawing, the hover overlay and the tooltip. */
function ChartSvg(props: { data: ChartData; chart: ChartConfig; view: FullView; width: number; format: (v: number) => string; summary: string; locale: Locale; svgRef: React.RefObject<SVGSVGElement | null> }) {
  const m = useT();
  const { data, chart, width, format } = props;
  const [active, setActive] = useState<{ at: number; key: boolean } | null>(null);
  const stacked = !!props.view.sub_group_by && chart.kind !== 'donut';
  const n = data.categories.length;
  const scene = useMemo(() => buildScene(data, chart, stacked, width, format), [data, chart, stacked, width, format]);

  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (n === 0) return;
    const cur = active?.at ?? -1;
    let next: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = Math.min(n - 1, cur + 1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = Math.max(0, cur - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Escape') return setActive(null);
    if (next === null) return;
    e.preventDefault();
    setActive({ at: next, key: true });
  };
  const shown = active !== null && active.at < n ? active : null;
  const overlayLayer = shown && (
    <g transform={`translate(0 ${scene.titleHeight})`} data-export="skip" className="chart-overlay">
      {scene.overlay(shown.at)}
    </g>
  );
  const tip = shown ? { at: scene.tipAt(shown.at), title: data.categories[shown.at]!.label, lines: tooltipLines(data, shown.at, format, m, props.locale, chart.kind, stacked) } : null;

  return (
    <div className="chart-canvas">
      <svg
        ref={props.svgRef}
        className="chart-svg"
        role="img"
        aria-label={props.summary}
        tabIndex={0}
        width={scene.width}
        height={scene.height}
        viewBox={`0 0 ${scene.width} ${scene.height}`}
        data-testid="chart-svg"
        data-kind={chart.kind}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
        onMouseMove={(e) => {
          if (!scene.bandOf) return;
          const r = e.currentTarget.getBoundingClientRect();
          const at = scene.bandOf(e.clientX - r.left, e.clientY - r.top - scene.titleHeight);
          setActive((cur) => (at === null ? null : cur && cur.at === at && !cur.key ? cur : { at, key: false }));
        }}
        onMouseLeave={() => setActive(null)}
      >
        {shown && scene.behind && overlayLayer}
        <Drawing content={scene.content} />
        {shown && !scene.behind && overlayLayer}
      </svg>
      {tip && (
        <div className="chart-tooltip" aria-hidden="true" data-testid="chart-tooltip" style={{ left: tip.at.x, top: tip.at.y + scene.titleHeight }}>
          <div className="chart-tooltip-title">{tip.title}</div>
          {tip.lines.map((l, i) => (
            <div key={i}>{l}</div>
          ))}
        </div>
      )}
      {/* Read out only what the keyboard moved to, politely (review M6). */}
      <div className="chart-live" aria-live="polite" data-testid="chart-live">
        {tip && shown?.key ? [tip.title, ...tip.lines].join(', ') : ''}
      </div>
    </div>
  );
}

/** The number kind: the whole set's value, as an SVG (so it exports like the others). */
function NumberSvg(props: { value: string; label: string; title: string | null; width: number; summary: string; svgRef: React.RefObject<SVGSVGElement | null> }) {
  const titleHeight = props.title ? TITLE_HEIGHT : 0;
  const width = Math.max(160, props.width);
  const height = NUMBER_HEIGHT + titleHeight;
  return (
    <div className="chart-canvas">
      <svg ref={props.svgRef} className="chart-svg" role="img" aria-label={props.summary} tabIndex={0} width={width} height={height} viewBox={`0 0 ${width} ${height}`} data-testid="chart-svg" data-kind="number">
        {props.title && (
          <text x={8} y={22} className="chart-title" data-testid="chart-title">
            <title>{props.title}</title>
            {fitLabel(props.title, width - 16, 9)}
          </text>
        )}
        <text x={width / 2} y={titleHeight + 70} textAnchor="middle" dominantBaseline="middle" className="chart-number" data-testid="chart-number">
          {props.value}
        </text>
        <text x={width / 2} y={titleHeight + 118} textAnchor="middle" className="chart-label">
          {props.label}
        </text>
      </svg>
    </div>
  );
}

/** A database view of type chart: its bar (settings, export), its states and the chart. */
export function ChartView(props: { store: DbStore; state: DbState; schema: Schema; canEdit: boolean; ctx: CellCtx }) {
  const m = useT();
  const mc = m.database.chart;
  const { state, schema, ctx } = props;
  const view = state.view!;
  const chart = useMemo(() => view.chart ?? defaultChart(), [view.chart]);
  const host = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const width = useWidth(host);
  const [settings, setSettings] = useState<HTMLElement | null>(null);
  const [exporting, setExporting] = useState<HTMLElement | null>(null);
  const tableId = useId();
  const locale = ctx.locale;
  const { users, titles } = ctx;
  const labels = useMemo(() => keyLabels(schema, m, locale, { users, titles }), [schema, m, locale, users, titles]);
  const shown = useMemo(() => ({ ...view, chart }), [view, chart]);
  const data = useMemo(
    () =>
      chartSeries(
        {
          groups: state.groups,
          sub_groups: state.subGroups,
          groups_truncated: state.groupsTruncated ? true : undefined,
          sub_groups_truncated: state.subGroupsTruncated ? true : undefined,
          calculations: state.calculations,
          people: state.people,
        },
        shown,
        schema,
        labels,
      ),
    [state.groups, state.subGroups, state.groupsTruncated, state.subGroupsTruncated, state.calculations, state.people, shown, schema, labels],
  );
  const format = useMemo(() => valueFormat(chart, schema, locale), [chart, schema, locale]);
  const what = yLabel(chart, schema, m);
  const name = view.name || m.database.views.types.chart;
  const ready = state.status === 'ready';
  const noAxis = chart.kind !== 'number' && !view.group_by;
  // Groups whose values are all 0 still draw (zero-height bars, review M11).
  const hasData = chart.kind === 'number' ? data.total !== null : data.categories.length > 0;

  const items = data.categories.slice(0, 10).map((c, i) => {
    const total = data.series.reduce<number | null>((s, x) => (x.values[i] === null || x.values[i] === undefined ? s : (s ?? 0) + x.values[i]!), null);
    return `${c.label}: ${total === null ? '—' : format(total)}`;
  });
  const summary =
    chart.kind === 'number'
      ? mc.summary(name, what, data.total === null ? mc.noData : format(data.total))
      : mc.summary(name, what, [...items, ...(data.categories.length > 10 ? [mc.more(data.categories.length - 10)] : [])].join(', '));

  const save = async (kind: 'png' | 'svg') => {
    setExporting(null);
    const svg = svgRef.current;
    if (!svg) return;
    try {
      download(kind === 'svg' ? toSvg(svg) : await toPng(svg, 2), fileName(name, kind));
    } catch (e) {
      toast(errorText(e));
    }
  };

  return (
    <div className="chart-view" data-testid="chart-view" ref={host}>
      <div className="chart-bar">
        {props.canEdit && (
          <button type="button" className="secondary-button db-small-button" data-testid="chart-settings-open" aria-haspopup="dialog" aria-expanded={!!settings} onClick={(e) => setSettings(settings ? null : e.currentTarget)}>
            <SlidersHorizontal size={14} aria-hidden />
            {mc.settings}
          </button>
        )}
        {!noAxis && hasData && (
          <button type="button" className="secondary-button db-small-button" data-testid="chart-export" aria-haspopup="menu" aria-expanded={!!exporting} onClick={(e) => setExporting(exporting ? null : e.currentTarget)}>
            <Download size={14} aria-hidden />
            {mc.export}
          </button>
        )}
      </div>
      {!ready ? null : noAxis ? (
        <p className="db-empty-note chart-note" data-testid="chart-no-axis">
          {mc.noAxis}
        </p>
      ) : !hasData ? (
        <p className="db-empty-note chart-note" data-testid="chart-empty">
          {mc.noData}
        </p>
      ) : chart.kind === 'number' ? (
        <NumberSvg value={format(data.total!)} label={what} title={chart.title} width={width} summary={summary} svgRef={svgRef} />
      ) : (
        <>
          <ChartSvg data={data} chart={chart} view={view} width={width} format={format} summary={summary} locale={locale} svgRef={svgRef} />
          {data.truncated && (
            <p className="db-empty-note chart-note" role="status" data-testid="chart-truncated">
              {mc.truncated}
            </p>
          )}
          {data.stacksTruncated && (
            <p className="db-empty-note chart-note" role="status" data-testid="chart-stacks-truncated">
              {mc.stacksTruncated}
            </p>
          )}
          <div className="chart-data">
            <table aria-labelledby={tableId}>
              <caption id={tableId}>{name}</caption>
              <thead>
                <tr>
                  <th scope="col">{mc.xAxis}</th>
                  {data.series.map((s, j) => (
                    <th key={s.key || j} scope="col">
                      {s.label || what}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.categories.map((c, i) => (
                  <tr key={c.key}>
                    <th scope="row">{c.label}</th>
                    {data.series.map((s, j) => (
                      <td key={s.key || j}>{s.values[i] === null || s.values[i] === undefined ? '—' : format(s.values[i]!)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {exporting && (
        <Popover anchor={exporting} onClose={() => setExporting(null)} role="menu" label={mc.export} placement="bottom-end" width={220}>
          <MenuItem label={mc.png} onSelect={() => void save('png')} />
          <MenuItem label={mc.svg} onSelect={() => void save('svg')} />
        </Popover>
      )}
      {settings && props.canEdit && (
        <ChartSettings
          anchor={settings}
          view={view}
          schema={schema}
          dbId={props.store.dbId}
          onClose={() => setSettings(null)}
          onPatch={(patch) => void props.store.updateViews([{ op: 'update', id: view.id, patch }]).catch((e: unknown) => toast(errorText(e)))}
        />
      )}
    </div>
  );
}
