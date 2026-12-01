import { defaultChart, formatNumber, type ChartSettings as ChartConfig, type FullView, type GroupBy, type NumberRange, type OptionColor, type Schema } from '@ernation/shared';
import { Download, SlidersHorizontal } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { errorText, useT, type Locale, type Messages } from '../../i18n';
import { MenuItem, Popover } from '../../ui/Popover';
import { toast } from '../../ui/toast';
import type { CellCtx } from '../cells';
import type { DbState, DbStore } from '../db-store';
import { chartSeries, HIDDEN_KEY, type ChartData, type KeyLabels } from './chart-model';
import { ChartSettings } from './ChartSettings';
import { download, fileName, toPng, toSvg } from './export';
import { CHAR_WIDTH, fitLabel, layoutBars, layoutDonut, layoutLine, type Size } from './layout';
import './chart.css';

// The chart view (Plan 5 Task 7, parity "Grafik"): vertical and horizontal bars, a line, a donut or
// one number, drawn as our own SVG from the query's group counts and calculations (chart-model.ts;
// the server computes them on the reader's masked rows, F5). The SVG is one tab stop with an
// accessible summary; the arrow keys (or the pointer) move a tooltip with the value and its share;
// a visually hidden table holds every value for screen readers. "Grafik ayarları" (`edit`) sets the
// chart through the view's `update`; "Dışa aktar" saves it as PNG or SVG.

/** Series colours when the axis has none of its own: blue first (F30, theme.css `--chart-<c>`). */
export const PALETTE: readonly OptionColor[] = ['blue', 'orange', 'green', 'purple', 'pink', 'yellow', 'red', 'brown', 'gray', 'default'];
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
 * The labels of the group keys the schema and `people` do not name: the empty group, a masked
 * "hidden" person or page, status groups, checkboxes, dates by their grouping, number ranges,
 * people the reader may list, related pages by title, text as it is.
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
    const named = t === 'people' || t === 'created_by' || t === 'last_edited_by' || t === 'relation' || t === 'formula' || t === 'rollup';
    if (named && key === HIDDEN_KEY) return mc.hidden;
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

type Legend = { label: string; color: string }[];

/** Legend items laid out in rows within `width`. */
function legendRows(items: Legend, width: number): { x: number; y: number; label: string; full: string; color: string }[] {
  const out: { x: number; y: number; label: string; full: string; color: string }[] = [];
  let x = 0;
  let row = 0;
  for (const it of items) {
    const label = fitLabel(it.label, 180);
    const w = 16 + [...label].length * CHAR_WIDTH + 16;
    if (x > 0 && x + w > width) {
      x = 0;
      row++;
    }
    out.push({ x, y: row * LEGEND_ROW, label, full: it.label, color: it.color });
    x += w;
  }
  return out;
}

/** One category's tooltip: its label and each series' value with its share. */
function tooltipLines(data: ChartData, at: number, format: (v: number) => string, m: Messages, kind: ChartConfig['kind'], stacked: boolean): string[] {
  const pct = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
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

/** The SVG of a chart (not the number kind): axes, marks, labels, legend and title. */
function ChartSvg(props: { data: ChartData; chart: ChartConfig; view: FullView; width: number; format: (v: number) => string; summary: string; svgRef: React.RefObject<SVGSVGElement | null> }) {
  const m = useT();
  const { data, chart, width, format } = props;
  const [active, setActive] = useState<number | null>(null);
  const stacked = !!props.view.sub_group_by && chart.kind !== 'donut';
  const n = data.categories.length;
  const mono = chart.colors !== 'auto' ? chartColor(chart.colors) : null;
  const byCategory = chart.kind !== 'line' && !stacked && data.categories.some((c) => c.color !== null);
  const seriesColor = (j: number) => mono ?? chartColor(data.series[j]?.color ?? PALETTE[j % PALETTE.length]!);
  const markColor = (i: number, j: number) => {
    if (mono) return mono;
    if (chart.kind === 'donut') return chartColor(data.categories[i]?.color ?? PALETTE[i % PALETTE.length]!);
    if (byCategory) return chartColor(data.categories[i]?.color ?? PALETTE[0]!);
    return seriesColor(j);
  };
  const legend: Legend = !chart.legend
    ? []
    : chart.kind === 'donut'
      ? data.categories.map((c, i) => {
          const v = data.series[0]?.values[i];
          return { label: chart.data_labels && v !== null && v !== undefined ? `${c.label} · ${format(v)}` : c.label, color: markColor(i, 0) };
        })
      : data.series.length > 1 || stacked
        ? data.series.map((s, j) => ({ label: s.label, color: seriesColor(j) }))
        : [];
  const legendItems = legendRows(legend, Math.max(100, width - 16));
  const legendHeight = legendItems.length ? (legendItems.at(-1)!.y + LEGEND_ROW + 8) : 0;
  const titleHeight = chart.title ? TITLE_HEIGHT : 0;
  const horizontal = chart.kind === 'bar_h';
  const plotHeight = horizontal ? Math.max(200, n * 28 + 40) : HEIGHT;
  const height = titleHeight + plotHeight + legendHeight;
  const size: Size = { width: Math.max(160, width), height: plotHeight };
  const longest = Math.max(0, ...data.categories.map((c) => [...c.label].length));
  const labelWidth = Math.min(160, Math.max(48, longest * CHAR_WIDTH + 8), Math.round(size.width * 0.3));

  const marks: ReactNode[] = [];
  const axes: ReactNode[] = [];
  const labels: ReactNode[] = [];
  let bandOf: ((x: number, y: number) => number | null) | null = null;
  let tipAt: (i: number) => { x: number; y: number } = () => ({ x: size.width / 2, y: 0 });

  if (chart.kind === 'donut') {
    const d = layoutDonut(data.series, size);
    for (const s of d.slices) {
      const c = data.categories[s.category]!;
      marks.push(
        <path
          key={c.key}
          d={s.path}
          fill={markColor(s.category, 0)}
          className={`chart-mark${active === s.category ? ' active' : ''}`}
          data-testid="chart-slice"
          data-category={c.key}
          data-value={s.value}
          onMouseEnter={() => setActive(s.category)}
        >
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
    tipAt = (i) => {
      const s = d.slices.find((x) => x.category === i);
      return s ? s.mid : { x: d.cx, y: d.cy };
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
        marks.push(<path key={`l${s.key}`} d={l.path} fill="none" stroke={seriesColor(l.series)} className="chart-line" data-testid="chart-line" />);
        for (const p of l.points) {
          marks.push(
            <circle key={`p${s.key}:${p.category}`} cx={p.x} cy={p.y} r={active === p.category ? 5 : 3.5} fill={seriesColor(l.series)} data-testid="chart-point" data-category={data.categories[p.category]!.key} data-value={p.value} />,
          );
          if (chart.data_labels) {
            labels.push(
              <text key={`v${s.key}:${p.category}`} x={p.x} y={p.y - 9} textAnchor="middle" className="chart-label chart-value">
                {format(p.value)}
              </text>,
            );
          }
        }
      }
    } else {
      const bg = geo as ReturnType<typeof layoutBars>;
      for (const b of bg.bars) {
        const c = data.categories[b.category]!;
        const s = data.series[b.series]!;
        marks.push(
          <rect
            key={`b${s.key}:${c.key}`}
            x={b.x}
            y={b.y}
            width={Math.max(0, b.width)}
            height={Math.max(0, b.height)}
            rx={2}
            fill={markColor(b.category, b.series)}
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
    bandOf = (x, y) => {
      const along = horizontal ? y - plot.y : x - plot.x;
      const i = Math.floor(along / band);
      return i >= 0 && i < n ? i : null;
    };
    // Below the hovered row (horizontal), or inside the top of the hovered column.
    tipAt = (i) => (horizontal ? { x: plot.x + plot.width / 2, y: centers[i]! + band / 2 } : { x: centers[i]!, y: plot.y });
    if (active !== null && active < n) {
      marks.unshift(
        horizontal ? (
          <rect key="hover" data-export="skip" className="chart-hover" x={plot.x} width={plot.width} y={centers[active]! - band / 2} height={band} />
        ) : (
          <rect key="hover" data-export="skip" className="chart-hover" y={plot.y} height={plot.height} x={centers[active]! - band / 2} width={band} />
        ),
      );
    }
  }

  const onKey = (e: KeyboardEvent<SVGSVGElement>) => {
    if (n === 0) return;
    const cur = active ?? -1;
    let next: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = Math.min(n - 1, cur + 1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = Math.max(0, cur - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Escape') return setActive(null);
    if (next === null) return;
    e.preventDefault();
    setActive(next);
  };
  const tip = active !== null && active < n ? { at: tipAt(active), title: data.categories[active]!.label, lines: tooltipLines(data, active, format, m, chart.kind, stacked) } : null;

  return (
    <div className="chart-canvas">
      <svg
        ref={props.svgRef}
        className="chart-svg"
        role="img"
        aria-label={props.summary}
        tabIndex={0}
        width={size.width}
        height={height}
        viewBox={`0 0 ${size.width} ${height}`}
        data-testid="chart-svg"
        data-kind={chart.kind}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
        onMouseMove={(e) => {
          if (!bandOf) return;
          const r = e.currentTarget.getBoundingClientRect();
          setActive(bandOf(e.clientX - r.left, e.clientY - r.top - titleHeight));
        }}
        onMouseLeave={() => setActive(null)}
      >
        {chart.title && (
          <text x={8} y={22} className="chart-title" data-testid="chart-title">
            <title>{chart.title}</title>
            {fitLabel(chart.title, size.width - 16, 9)}
          </text>
        )}
        <g transform={`translate(0 ${titleHeight})`}>
          {axes}
          {marks}
          {labels}
        </g>
        {legendItems.length > 0 && (
          <g transform={`translate(8 ${titleHeight + plotHeight + 4})`} data-testid="chart-legend">
            {legendItems.map((it, i) => (
              <g key={i} transform={`translate(${it.x} ${it.y})`}>
                <rect width={10} height={10} y={4} rx={2} fill={it.color} />
                <text x={16} y={9} dominantBaseline="middle" className="chart-label">
                  <title>{it.full}</title>
                  {it.label}
                </text>
              </g>
            ))}
          </g>
        )}
      </svg>
      {tip && (
        <div className="chart-tooltip" role="status" data-testid="chart-tooltip" style={{ left: tip.at.x, top: tip.at.y + titleHeight }}>
          <div className="chart-tooltip-title">{tip.title}</div>
          {tip.lines.map((l, i) => (
            <div key={i}>{l}</div>
          ))}
        </div>
      )}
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
  const chart = view.chart ?? defaultChart();
  const host = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const width = useWidth(host);
  const [settings, setSettings] = useState<HTMLElement | null>(null);
  const [exporting, setExporting] = useState<HTMLElement | null>(null);
  const tableId = useId();
  const labels = useMemo(() => keyLabels(schema, m, ctx.locale, ctx), [schema, m, ctx]);
  const shown = useMemo(() => ({ ...view, chart }), [view, chart]);
  const data = useMemo(
    () => chartSeries({ groups: state.groups, sub_groups: state.subGroups, groups_truncated: state.groupsTruncated ? true : undefined, calculations: state.calculations, people: state.people }, shown, schema, labels),
    [state.groups, state.subGroups, state.groupsTruncated, state.calculations, state.people, shown, schema, labels],
  );
  const format = useMemo(() => valueFormat(chart, schema, ctx.locale), [chart, schema, ctx.locale]);
  const what = yLabel(chart, schema, m);
  const name = view.name || m.database.views.types.chart;
  const ready = state.status === 'ready';
  const noAxis = chart.kind !== 'number' && !view.group_by;
  const hasData = chart.kind === 'number' ? data.total !== null : data.categories.length > 0 && data.series.some((s) => s.values.some((v) => v !== null && v !== 0));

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
          <ChartSvg data={data} chart={chart} view={view} width={width} format={format} summary={summary} svgRef={svgRef} />
          {data.truncated && (
            <p className="db-empty-note chart-note" role="status" data-testid="chart-truncated">
              {mc.truncated}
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
