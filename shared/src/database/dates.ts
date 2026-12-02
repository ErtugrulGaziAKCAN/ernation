// Calendar arithmetic for filters, sorts, groups and rollups, in the viewer's time zone. A "day"
// is a whole number of days since 1970-01-01 of a calendar date; a "wall" time is the epoch ms of
// a calendar date and clock time read as if it were UTC. Zones go through Intl (no library).
import type { DateValue } from './types';
import { partsIn, utcMs } from './display';

const DAY_MS = 86_400_000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/;

export type WeekStart = 'monday' | 'sunday';

/** The day number of a calendar date. */
export const dayOf = (y: number, m: number, d: number) => Math.round(utcMs(y, m, d) / DAY_MS);

/** The calendar date of a day number. */
export function ymdOf(day: number): { y: number; m: number; d: number } {
  const t = new Date(day * DAY_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
/** `YYYY-MM-DD`. */
export function dayKey(day: number): string {
  const { y, m, d } = ymdOf(day);
  return `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
}
/** `YYYY-MM`. */
export function monthKey(day: number): string {
  const { y, m } = ymdOf(day);
  return `${pad(y, 4)}-${pad(m)}`;
}

/** Wall time of instant `ms` in zone `tz`. */
export function wallOfInstant(ms: number, tz: string): number {
  const p = partsIn(ms, tz);
  return utcMs(p.y, p.m, p.d, p.h, p.mi);
}

/** Today's day number in zone `tz`. */
export const todayIn = (now: number, tz: string) => Math.floor(wallOfInstant(now, tz) / DAY_MS);

/**
 * Wall time of a stored date point as everyone sees it (P5-R75, "as written"): a day at 00:00, a
 * date-time at the wall time written, in its own zone or floating (zone null); never converted to
 * the viewer's zone. Only instants (created and edited times, `instantDay`) are the viewer's.
 */
export function shownWall(s: string, _tz?: string | null, _viewTz?: string): number | null {
  const m = DATE.exec(s);
  if (!m) return null;
  return utcMs(+m[1]!, +m[2]!, +m[3]!, m[4] === undefined ? 0 : +m[4], m[5] === undefined ? 0 : +m[5]);
}

/** The shown wall times of a date value's start and end (end = start without one). */
export function shownSpan(v: DateValue, viewTz?: string): { start: number; end: number } | null {
  const start = shownWall(v.start, v.tz, viewTz);
  if (start === null) return null;
  const end = v.end ? shownWall(v.end, v.tz, viewTz) : start;
  return { start, end: end === null || end < start ? start : end };
}

export const dayOfWall = (wall: number) => Math.floor(wall / DAY_MS);

/** The instant of wall time `wall` in zone `tz` (two passes over the zone's offset, which a DST change may move). */
export function instantOfWall(wall: number, tz: string): number {
  let ms = wall - (wallOfInstant(wall, tz) - wall);
  ms = wall - (wallOfInstant(ms, tz) - ms);
  return ms;
}

/**
 * The calendar days a date value covers (the calendar, Plan 5 Task 13; P5-R75): the days written,
 * as the table and the filters read them (`shownSpan`), with or without a zone, for every viewer.
 * An end before the start is the start's day; null when the start is malformed.
 */
export function calendarSpan(v: DateValue, _viewTz?: string): { start: number; end: number } | null {
  const span = shownSpan(v);
  return span && { start: dayOfWall(span.start), end: dayOfWall(span.end) };
}

/** The viewer's calendar day of instant `ms` (a created or edited time). */
export const instantDay = (ms: number, viewTz: string) => dayOfWall(wallOfInstant(ms, viewTz));

/** Day `day` moved by `n` months, clamped to the end of the month (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(day: number, n: number): number {
  const { y, m, d } = ymdOf(day);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = (((total % 12) + 12) % 12) + 1;
  return dayOf(ny, nm, Math.min(d, daysInMonth(ny, nm)));
}

function daysInMonth(y: number, m: number): number {
  return m === 12 ? 31 : dayOf(y, m + 1, 1) - dayOf(y, m, 1);
}

/** The first day of the week holding `day`. */
export function weekStartOf(day: number, start: WeekStart): number {
  const dow = new Date(day * DAY_MS).getUTCDay(); // 0 = Sunday
  return day - (start === 'sunday' ? dow : (dow + 6) % 7);
}

/** The first and last day of the month or year holding `day`. */
export function monthSpan(day: number): [number, number] {
  const { y, m } = ymdOf(day);
  return [dayOf(y, m, 1), dayOf(y, m, daysInMonth(y, m))];
}
export function yearSpan(day: number): [number, number] {
  const { y } = ymdOf(day);
  return [dayOf(y, 1, 1), dayOf(y, 12, 31)];
}

export const RELATIVE_DAYS = ['today', 'tomorrow', 'yesterday', 'one_week_ago', 'one_week_from_now', 'one_month_ago', 'one_month_from_now'] as const;
export type RelativeDay = (typeof RELATIVE_DAYS)[number];

/** The day a relative name points at from `today`. */
export function relativeDay(name: RelativeDay, today: number): number {
  switch (name) {
    case 'today': return today;
    case 'tomorrow': return today + 1;
    case 'yesterday': return today - 1;
    case 'one_week_ago': return today - 7;
    case 'one_week_from_now': return today + 7;
    case 'one_month_ago': return addMonths(today, -1);
    case 'one_month_from_now': return addMonths(today, 1);
  }
}

// Instants (P7-R10/F3): a date-time with a zone names one moment, which filters compare in epoch
// ms; a day (or a floating `YYYY-MM-DDTHH:mm`) keeps the day semantics above. As in Notion, a time
// with seconds but no zone is UTC, and any number of fraction digits is read to the millisecond.
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:\d{2})?$/;

/**
 * Epoch ms of `YYYY-MM-DDTHH:mm[:ss[.fff…]](Z|±hh:mm)`, or of `YYYY-MM-DDTHH:mm:ss[.fff…]` read as
 * UTC; null for anything else (a day, a floating `YYYY-MM-DDTHH:mm`, a date that does not exist).
 */
export function instantOf(s: unknown): number | null {
  if (typeof s !== 'string') return null;
  const m = INSTANT.exec(s);
  if (!m || (m[8] === undefined && m[6] === undefined)) return null;
  const y = +m[1]!, mo = +m[2]!, d = +m[3]!, h = +m[4]!, mi = +m[5]!;
  const sec = m[6] === undefined ? 0 : +m[6];
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo) || h > 23 || mi > 59 || sec > 59) return null;
  const zone = m[8] ?? 'Z';
  let offset = 0;
  if (zone !== 'Z') {
    const oh = +zone.slice(1, 3), om = +zone.slice(4, 6);
    if (oh > 23 || om > 59) return null;
    offset = (zone[0] === '-' ? -1 : 1) * (oh * 60 + om);
  }
  const ms = m[7] === undefined ? 0 : +m[7].slice(0, 3).padEnd(3, '0');
  return utcMs(y, mo, d, h, mi) + sec * 1000 + ms - offset * 60_000;
}

/** The instant of a stored date point: a `YYYY-MM-DDTHH:mm` wall time in `tz` (UTC when null); null for a day. */
export function pointInstant(s: string, tz: string | null): number | null {
  if (!s.includes('T')) return null;
  const wall = shownWall(s);
  return wall === null ? null : instantOfWall(wall, tz ?? 'UTC');
}

/**
 * A stored date point as an ISO 8601 string (Notion's date `start`/`end`): a day as written, a
 * wall time in `tz` (UTC when null) with that zone's offset at that moment, `…T00:30:00.000+03:00`.
 */
export function isoPoint(s: string, tz: string | null): string {
  const wall = s.includes('T') ? shownWall(s) : null;
  if (wall === null) return s;
  const offset = Math.round((wall - instantOfWall(wall, tz ?? 'UTC')) / 60_000);
  const abs = Math.abs(offset);
  return `${s}:00.000${offset < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** The day of an ISO `YYYY-MM-DD` (or `YYYY-MM-DDTHH:mm`, whose time is ignored); null when it is not a real date. */
export function isoDay(s: unknown): number | null {
  if (typeof s !== 'string') return null;
  const m = DATE.exec(s);
  if (!m) return null;
  const y = +m[1]!, mo = +m[2]!, d = +m[3]!;
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return null;
  if (m[4] !== undefined && (+m[4] > 23 || +m[5]! > 59)) return null;
  return dayOf(y, mo, d);
}
