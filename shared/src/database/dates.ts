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
 * Wall time of a stored date point as the viewer sees it (as display.ts shows it): a day at
 * 00:00, a wall time with a zone as written, a UTC time (zone null) in the viewer's zone.
 */
export function shownWall(s: string, tz: string | null, viewTz: string): number | null {
  const m = DATE.exec(s);
  if (!m) return null;
  const wall = utcMs(+m[1]!, +m[2]!, +m[3]!, m[4] === undefined ? 0 : +m[4], m[5] === undefined ? 0 : +m[5]);
  return m[4] === undefined || tz !== null ? wall : wallOfInstant(wall, viewTz);
}

/** The shown wall times of a date value's start and end (end = start without one). */
export function shownSpan(v: DateValue, viewTz: string): { start: number; end: number } | null {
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
 * The calendar days a date value covers for a viewer in `viewTz` (the calendar, Plan 5 Task 13,
 * F26): a date-time with a zone is an instant, read on the viewer's calendar; a date, or a
 * date-time without a zone (`tz: null`, a wall time), keeps its own day for everyone. An end before
 * the start is the start's day; null when the start is malformed.
 */
export function calendarSpan(v: DateValue, viewTz: string): { start: number; end: number } | null {
  const point = (s: string): number | null => {
    const m = DATE.exec(s);
    if (!m) return null;
    const wall = utcMs(+m[1]!, +m[2]!, +m[3]!, m[4] === undefined ? 0 : +m[4], m[5] === undefined ? 0 : +m[5]);
    if (m[4] === undefined || v.tz === null) return dayOfWall(wall);
    return dayOfWall(wallOfInstant(instantOfWall(wall, v.tz), viewTz));
  };
  const start = point(v.start);
  if (start === null) return null;
  const end = v.end ? point(v.end) : start;
  return { start, end: end === null || end < start ? start : end };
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
