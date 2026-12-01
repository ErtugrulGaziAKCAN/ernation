// The calendar view's pure model (Plan 5 Task 13): the days of a month grid and of a week, the
// lanes event bars take in a row of days, and the date moves a drag or a key makes. Days are ISO
// `YYYY-MM-DD` strings; a value's days follow F26 (database/dates.ts `calendarSpan`).
import { addMonths, calendarSpan, dayKey, dayOf as dayNumber, isoDay, todayIn, weekStartOf, type WeekStart } from '../database/dates';
import type { DateValue, PropertyDef, Schema } from '../database/types';
import type { FullView } from './types';

export type { WeekStart };

/** Days of the window a month grid shows: six weeks. */
export const MONTH_GRID_DAYS = 42;

/** The 6 rows × 7 days of month `month` (1-12) of `year`, from the week holding its first day; the neighbouring months fill the edges. */
export function monthGrid(year: number, month: number, weekStart: WeekStart): string[][] {
  const first = weekStartOf(dayNumber(year, month, 1), weekStart);
  return Array.from({ length: 6 }, (_, w) => Array.from({ length: 7 }, (_, d) => dayKey(first + w * 7 + d)));
}

/** The 7 days of the week holding `anchor`. */
export function weekDays(anchor: string, weekStart: WeekStart): string[] {
  const day = isoDay(anchor);
  if (day === null) return [];
  const first = weekStartOf(day, weekStart);
  return Array.from({ length: 7 }, (_, i) => dayKey(first + i));
}

/** `day` moved by `n` days. */
export function addDays(day: string, n: number): string {
  const d = isoDay(day);
  return d === null ? day : dayKey(d + n);
}

/** `day` moved by `n` months, clamped to the end of the month (Jan 31 + 1 month = Feb 28/29). */
export function addMonthsTo(day: string, n: number): string {
  const d = isoDay(day);
  return d === null ? day : dayKey(addMonths(d, n));
}

/** Days from `a` to `b` (negative when `b` is earlier). */
export function daysBetween(a: string, b: string): number {
  const x = isoDay(a);
  const y = isoDay(b);
  return x === null || y === null ? 0 : y - x;
}

export type CalendarBar = { id: string; col: number; span: number; lane: number; cutStart: boolean; cutEnd: boolean };

/**
 * The bars of `rows` (each with its first and last day) in one row of shown days (`days`, in order;
 * a week, or its weekdays when weekends are hidden). Longer events first, then by start, then by
 * id; each takes the lowest lane free across its span. An event that finds no lane below
 * `maxLanes` counts in `more` for every shown day it covers. A bar is cut at the row's edges
 * (`cutStart`, `cutEnd`); an event only on days not shown has no bar.
 */
export function placeEvents(
  rows: readonly { id: string; start: string; end: string }[],
  days: readonly string[],
  maxLanes: number,
): { bars: CalendarBar[]; more: Record<string, number> } {
  const bars: CalendarBar[] = [];
  const more: Record<string, number> = {};
  if (days.length === 0) return { bars, more };
  const first = days[0]!;
  const last = days[days.length - 1]!;
  const length = (r: { start: string; end: string }) => daysBetween(r.start, r.end < r.start ? r.start : r.end);
  const sorted = rows
    .filter((r) => r.start <= last && (r.end < r.start ? r.start : r.end) >= first)
    .sort((a, b) => length(b) - length(a) || (a.start < b.start ? -1 : a.start > b.start ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  /** Per lane, the columns taken. */
  const lanes: boolean[][] = [];
  for (const r of sorted) {
    const end = r.end < r.start ? r.start : r.end;
    const col = days.findIndex((d) => d >= r.start);
    let to = -1;
    for (let i = days.length - 1; i >= 0; i--) {
      if (days[i]! <= end) {
        to = i;
        break;
      }
    }
    if (col < 0 || to < col) continue;
    let lane = 0;
    while (lane < lanes.length && lanes[lane]!.slice(col, to + 1).some(Boolean)) lane++;
    if (lane >= maxLanes) {
      for (let i = col; i <= to; i++) more[days[i]!] = (more[days[i]!] ?? 0) + 1;
      continue;
    }
    if (lane === lanes.length) lanes.push(Array.from({ length: days.length }, () => false));
    for (let i = col; i <= to; i++) lanes[lane]![i] = true;
    bars.push({ id: r.id, col, span: to - col + 1, lane, cutStart: r.start < days[col]!, cutEnd: end > days[to]! });
  }
  return { bars, more };
}

const DAY_PART = /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2})?$/;
/** A stored point's day and its time part (`T14:00`, or '' for a date). */
function split(s: string): [string, string] {
  const m = DAY_PART.exec(s);
  return m ? [m[1]!, m[2] ?? ''] : [s, ''];
}

/** `v` moved by `days` days: start and end together, each keeping its time; the zone stays. */
export function shiftDate(v: DateValue, days: number): DateValue {
  const move = (s: string) => {
    const [d, t] = split(s);
    return addDays(d, days) + t;
  };
  return { start: move(v.start), end: v.end ? move(v.end) : null, tz: v.tz };
}

/**
 * `v` with its start or end edge on `day`, each point keeping its time of day: a single day becomes
 * a range; an edge dragged past the other one stops on the other one's day (a one-day range), and
 * a start that would then come after the end takes the end's time.
 */
export function resizeDate(v: DateValue, edge: 'start' | 'end', day: string): DateValue {
  const [startDay, startTime] = split(v.start);
  const [endDay, endTime] = split(v.end ?? v.start);
  if (edge === 'end') {
    const d = day < startDay ? startDay : day;
    let end = d + endTime;
    if (end < v.start) end = d + startTime;
    return { start: v.start, end, tz: v.tz };
  }
  const d = day > endDay ? endDay : day;
  const end = v.end ?? v.start;
  let start = d + startTime;
  if (start > end) start = d + endTime;
  return { start, end, tz: v.tz };
}

/**
 * The calendar days `v` covers (P5-R75, "as written"): the days written, with or without a zone,
 * for every viewer, as the table and the filters read them. `{ start: '', end: '' }` for a
 * malformed value. (`tz` is the viewer's zone; a stored date never converts to it.)
 */
export function dayOf(v: DateValue, tz: string): { start: string; end: string } {
  const span = calendarSpan(v, tz);
  return span ? { start: dayKey(span.start), end: dayKey(span.end) } : { start: '', end: '' };
}

/** Today's ISO day in zone `tz`. */
export const todayKey = (now: number, tz: string) => dayKey(todayIn(now, tz));

/**
 * The days a calendar shows around `anchor` (one `range` query, Plan 5 Task 13): the six weeks of
 * the month grid of `anchor`'s month, or the seven days of its week.
 */
export function calendarWindow(mode: 'month' | 'week', anchor: string, weekStart: WeekStart): { from: string; to: string } {
  if (mode === 'week') {
    const days = weekDays(anchor, weekStart);
    return { from: days[0]!, to: days[6]! };
  }
  const [y, m] = anchor.split('-').map(Number) as [number, number];
  const grid = monthGrid(y, m, weekStart);
  return { from: grid[0]![0]!, to: grid[5]![6]! };
}

/** The time of day `v` starts at ('HH:mm'), as written (P5-R75); null for a date. */
export function timeOf(v: DateValue, _tz?: string): string | null {
  const m = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})$/.exec(v.start);
  return m ? `${m[1]}:${m[2]}` : null;
}

/**
 * The property a calendar colours its events by: the first select or status among the view's shown
 * properties (in the view's order), or none (grey). Its window reads only this and the date property
 * (Task 13 review M14).
 */
export function calendarColorProperty(schema: Schema, view: Pick<FullView, 'order' | 'hidden'>): PropertyDef | undefined {
  const byId = new Map(schema.properties.map((p) => [p.id, p]));
  const ordered = [...view.order.flatMap((id) => byId.get(id) ?? []), ...schema.properties.filter((p) => !view.order.includes(p.id))];
  return ordered.find((p) => (p.type === 'select' || p.type === 'status') && !view.hidden.includes(p.id));
}
