// Dates. A date value is a day (`YYYY-MM-DD`, no time and no zone) or a wall time
// (`YYYY-MM-DDTHH:mm`) in its zone, UTC when the zone is null. Calendar fields (year … minute,
// day of week, ISO week) are read as the cell shows them: a day as written, a wall time with a
// zone as written, a UTC time in the formula's zone (ctx.tz, through Intl). For timestamp() a day
// is its UTC midnight (as Task 2 orders dates); for hour and minute steps, and in a range that
// mixes a day with a time, it is its midnight in the formula's zone.
// month() is 1–12, day() 1 (Monday) – 7 (Sunday), date() the day of the month, week() the ISO
// week. Units: years, quarters, months, weeks, days, hours, minutes (a singular is accepted).
// formatDate takes day.js tokens and writes English names, as Notion's formula output does.
import type { Computed, DateValue } from '../../database';
import { partsIn, utcMinute, utcMs } from '../../database/display';
import { validCalendar } from '../../database/values';
import { pointMs, textOut } from '../eval';
import type { EvalCtx, Registry } from '../types';
import { ArgType, dateArg, define, EMPTY, num, text } from './util';

type Wall = { y: number; m: number; d: number; h: number; mi: number };

const DAY_MS = 86_400_000;
const UNIT_MS = { minutes: 60_000, hours: 3_600_000 } as const;
const UNITS = ['years', 'quarters', 'months', 'weeks', 'days', 'hours', 'minutes'] as const;
type Unit = (typeof UNITS)[number];

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
const dayText = (w: Wall) => `${pad(w.y, 4)}-${pad(w.m)}-${pad(w.d)}`;
const wallText = (w: Wall) => `${dayText(w)}T${pad(w.h)}:${pad(w.mi)}`;
const hasTime = (s: string) => s.includes('T');
const inRange = (w: Wall) => w.y >= 0 && w.y <= 9999;

/** The instant of a point for hour and minute steps: a day is its midnight in the formula's zone. */
const stepMs = (s: string, tz: string | null, ctx: EvalCtx) => (hasTime(s) ? pointMs(s, tz) : pointMs(`${s}T00:00`, ctx.tz));

function parseWall(s: string): Wall {
  const [date, time] = s.split('T') as [string, string | undefined];
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = time ? (time.split(':').map(Number) as [number, number]) : [0, 0];
  return { y, m, d, h, mi };
}

/** The calendar day and wall time a date point shows (see the file comment). */
function fieldsOf(s: string, tz: string | null, ctx: EvalCtx): Wall {
  if (!hasTime(s) || tz !== null) return parseWall(s);
  return partsIn(pointMs(s, null), ctx.tz);
}

/** Wall fields of instant `ms`: in zone `tz`, or UTC. */
function wallAt(ms: number, tz: string | null): Wall {
  if (tz !== null) return partsIn(ms, tz);
  const t = new Date(ms);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), h: t.getUTCHours(), mi: t.getUTCMinutes() };
}

const daysIn = (y: number, m: number) => new Date(utcMs(y, m + 1, 1) - DAY_MS).getUTCDate();

/** `w` moved by whole months (the day clamped to the month's end) and then by whole days. */
function shiftWall(w: Wall, months: number, days: number): Wall {
  const total = w.y * 12 + (w.m - 1) + months;
  const y = Math.floor(total / 12);
  const m = total - y * 12 + 1;
  const t = new Date(utcMs(y, m, Math.min(w.d, daysIn(y, m))) + days * DAY_MS);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), h: w.h, mi: w.mi };
}

function unitOf(v: Computed): Unit {
  const u = text(v);
  // No unit is longer than "quarters": a long text is refused without being read.
  if (u.length > 16) throw new ArgType('unit', 'text');
  const plural = (u.endsWith('s') ? u : `${u}s`) as Unit;
  if (!UNITS.includes(plural)) throw new ArgType('unit', JSON.stringify(u));
  return plural;
}

/** One point moved by `n` units, kept in its own representation. Null when it leaves years 0–9999. */
function addPoint(s: string, tz: string | null, n: number, unit: Unit, ctx: EvalCtx): { s: string; tz: string | null } | null {
  if (unit === 'hours' || unit === 'minutes') {
    // A fixed duration; a day becomes its midnight in the formula's zone.
    const zone = hasTime(s) ? tz : ctx.tz;
    const w = wallAt(stepMs(s, tz, ctx) + n * UNIT_MS[unit], zone);
    return inRange(w) ? { s: wallText(w), tz: zone } : null;
  }
  if (!hasTime(s) || tz !== null) {
    const w = shiftBy(parseWall(s), n, unit);
    if (!inRange(w)) return null;
    return { s: hasTime(s) ? wallText(w) : dayText(w), tz };
  }
  // A UTC time moves on the calendar of the formula's zone, so "1 day later" keeps its wall time.
  const w = shiftBy(partsIn(pointMs(s, null), ctx.tz), n, unit);
  if (!inRange(w)) return null;
  const out = wallAt(pointMs(wallText(w), ctx.tz), null);
  return inRange(out) ? { s: wallText(out), tz: null } : null;
}

/**
 * `w` moved by `n` calendar units, with fractions handled as day.js's add() does: days and weeks
 * round the day count (Math.round(n × 7) for weeks); months and years set the month or year to
 * the integer part (toward zero) of the current one plus `n`; a quarter is three months.
 */
function shiftBy(w: Wall, n: number, unit: Exclude<Unit, 'hours' | 'minutes'>): Wall {
  if (unit === 'days' || unit === 'weeks') return shiftWall(w, 0, Math.round(unit === 'days' ? n : n * 7));
  if (unit === 'years') return shiftWall(w, (Math.trunc(w.y + n) - w.y) * 12, 0);
  const months = unit === 'quarters' ? n * 3 : n;
  return shiftWall(w, Math.trunc(w.m - 1 + months) - (w.m - 1), 0);
}

function addDate(v: DateValue, n: number, unit: Unit, ctx: EvalCtx): Computed {
  const start = addPoint(v.start, v.tz, n, unit, ctx);
  const end = v.end ? addPoint(v.end, v.tz, n, unit, ctx) : null;
  if (!start || (v.end && !end)) return EMPTY;
  return { t: 'date', v: { start: start.s, end: end?.s ?? null, tz: start.tz } };
}

/** Whole months from `b` to `a`, counted like day.js (a month is complete once its day and time are reached). */
function monthsBetween(a: Wall, b: Wall): number {
  const key = (w: Wall) => utcMs(w.y, w.m, w.d, w.h, w.mi);
  let k = (a.y - b.y) * 12 + (a.m - b.m);
  const target = key(a);
  if (k > 0) while (k > 0 && key(shiftWall(b, k, 0)) > target) k--;
  else if (k < 0) while (k < 0 && key(shiftWall(b, k, 0)) < target) k++;
  else return 0;
  return k;
}

function between(a: DateValue, b: DateValue, unit: Unit, ctx: EvalCtx): number {
  if (unit === 'hours' || unit === 'minutes') return Math.trunc((stepMs(a.start, a.tz, ctx) - stepMs(b.start, b.tz, ctx)) / UNIT_MS[unit]);
  const wa = fieldsOf(a.start, a.tz, ctx);
  const wb = fieldsOf(b.start, b.tz, ctx);
  if (unit === 'days' || unit === 'weeks') {
    const days = (utcMs(wa.y, wa.m, wa.d, wa.h, wa.mi) - utcMs(wb.y, wb.m, wb.d, wb.h, wb.mi)) / DAY_MS;
    return Math.trunc(unit === 'days' ? days : days / 7);
  }
  const months = monthsBetween(wa, wb);
  return Math.trunc(unit === 'months' ? months : unit === 'quarters' ? months / 3 : months / 12);
}

/** The ISO 8601 week of a calendar day. */
function isoWeek(w: Wall): number {
  const t = utcMs(w.y, w.m, w.d);
  const dow = (new Date(t).getUTCDay() + 6) % 7; // Monday 0
  const thursday = new Date(t + (3 - dow) * DAY_MS);
  return 1 + Math.floor((thursday.getTime() - utcMs(thursday.getUTCFullYear(), 1, 1)) / (7 * DAY_MS));
}

const weekday = (w: Wall) => ((new Date(utcMs(w.y, w.m, w.d)).getUTCDay() + 6) % 7) + 1;

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function ordinal(n: number): string {
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${suffix}`;
}

const TOKENS = /\[([^\]]*)]|YYYY|YY|Q|MMMM|MMM|MM|M|Do|DD|D|dddd|ddd|HH|H|hh|h|mm|A|a/g;

/** day.js formatting with the tokens listed in the file comment, plus YY, hh, h, a and [literal]. */
export function formatWall(w: Wall, format: string): string {
  const h12 = w.h % 12 || 12;
  return format.replace(TOKENS, (tok, literal: string | undefined) => {
    if (literal !== undefined) return literal;
    switch (tok) {
      case 'YYYY': return pad(w.y, 4);
      case 'YY': return pad(w.y % 100);
      case 'Q': return String(Math.ceil(w.m / 3));
      case 'MMMM': return MONTHS[w.m - 1]!;
      case 'MMM': return MONTHS[w.m - 1]!.slice(0, 3);
      case 'MM': return pad(w.m);
      case 'M': return String(w.m);
      case 'Do': return ordinal(w.d);
      case 'DD': return pad(w.d);
      case 'D': return String(w.d);
      case 'dddd': return DAYS[weekday(w) - 1]!;
      case 'ddd': return DAYS[weekday(w) - 1]!.slice(0, 3);
      case 'HH': return pad(w.h);
      case 'H': return String(w.h);
      case 'hh': return pad(h12);
      case 'h': return String(h12);
      case 'mm': return pad(w.mi);
      case 'A': return w.h < 12 ? 'AM' : 'PM';
      default: return w.h < 12 ? 'am' : 'pm'; // a
    }
  });
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-](\d{2}):?(\d{2}))?)?$/;

/** ISO 8601 text: a day, a wall time in the formula's zone, or (with Z or an offset) an instant. */
function parseDate(s: string, ctx: EvalCtx): Computed {
  const m = ISO.exec(s.trim());
  if (!m) return EMPTY;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map((x) => Number(x ?? 0)) as [number, number, number, number, number];
  if (!validCalendar(y, mo, d, h, mi) || Number(m[6] ?? 0) > 59) return EMPTY;
  const w: Wall = { y, m: mo, d, h, mi };
  if (m[4] === undefined) return { t: 'date', v: { start: dayText(w), end: null, tz: null } };
  const offset = m[7];
  if (offset === undefined) return { t: 'date', v: { start: wallText(w), end: null, tz: ctx.tz } };
  let ms = utcMs(y, mo, d, h, mi);
  if (offset !== 'Z') {
    // Real offsets run from -12:00 to +14:00; ±14:00 is the bound either way, minutes under 60.
    const minutes = Number(m[8]) * 60 + Number(m[9]);
    if (Number(m[9]) > 59 || minutes > 14 * 60) return EMPTY;
    ms -= (offset[0] === '-' ? -1 : 1) * minutes * 60_000;
  }
  const out = wallAt(ms, null);
  return inRange(out) ? { t: 'date', v: { start: wallText(out), end: null, tz: null } } : EMPTY;
}

/** One range from the start of `a` to the end (or start) of `b`, in order. */
function range(a: DateValue, b: DateValue, ctx: EvalCtx): Computed {
  const bEnd = b.end ?? b.start;
  let start = { s: a.start, tz: a.tz };
  let end = { s: bEnd, tz: b.tz };
  if (hasTime(start.s) !== hasTime(end.s) || (hasTime(start.s) && start.tz !== end.tz)) {
    // Different kinds or zones: both as UTC times (a day at its midnight in the formula's zone).
    const utc = (p: { s: string; tz: string | null }) => ({
      s: wallText(wallAt(stepMs(p.s, p.tz, ctx), null)),
      tz: null,
    });
    start = utc(start);
    end = utc(end);
  }
  if (pointMs(end.s, end.tz) < pointMs(start.s, start.tz)) [start, end] = [end, start];
  return { t: 'date', v: { start: start.s, end: end.s, tz: start.tz } };
}

export function registerDate(r: Registry): void {
  define(r, 'now', { params: [], volatile: true, returns: 'date', run: (_a, ctx) => ({ t: 'date', v: { start: utcMinute(ctx.now), end: null, tz: null } }) });
  define(r, 'today', {
    params: [],
    volatile: true,
    returns: 'date',
    run: (_a, ctx) => ({ t: 'date', v: { start: dayText(partsIn(ctx.now, ctx.tz)), end: null, tz: null } }),
  });
  define(r, 'parseDate', {
    params: ['text'],
    returns: 'date',
    run: ([s], ctx) => {
      const t = text(s!);
      // No ISO 8601 date this reads is longer than 64 characters: a long text is empty unread.
      return t.length > 64 ? EMPTY : parseDate(t, ctx);
    },
  });
  define(r, 'timestamp', {
    params: ['date'],
    returns: 'number',
    run: ([v]) => {
      const d = dateArg(v!);
      return d ? { t: 'number', v: pointMs(d.start, d.tz) } : EMPTY;
    },
  });
  define(r, 'fromTimestamp', {
    params: ['number'],
    returns: 'date',
    run: ([v]) => {
      const ms = num(v!);
      if (!Number.isFinite(ms)) return EMPTY;
      const w = wallAt(ms, null);
      return inRange(w) ? { t: 'date', v: { start: wallText(w), end: null, tz: null } } : EMPTY;
    },
  });

  const field = (name: string, f: (w: Wall) => number) =>
    define(r, name, {
      params: ['date'],
      returns: 'number',
      run: ([v], ctx) => {
        const d = dateArg(v!);
        return d ? { t: 'number', v: f(fieldsOf(d.start, d.tz, ctx)) } : EMPTY;
      },
    });
  field('minute', (w) => w.mi);
  field('hour', (w) => w.h);
  field('day', weekday);
  field('date', (w) => w.d);
  field('week', isoWeek);
  field('month', (w) => w.m);
  field('year', (w) => w.y);

  const add = (name: string, sign: 1 | -1) =>
    define(r, name, {
      params: ['date', 'number', 'text'],
      returns: 'date',
      run: ([v, n, u], ctx) => {
        const unit = unitOf(u!);
        const d = dateArg(v!);
        return d ? addDate(d, sign * num(n!), unit, ctx) : EMPTY;
      },
    });
  add('dateAdd', 1);
  add('dateSubtract', -1);
  define(r, 'dateBetween', {
    params: ['date', 'date', 'text'],
    returns: 'number',
    run: ([a, b, u], ctx) => {
      const unit = unitOf(u!);
      const da = dateArg(a!);
      const db = dateArg(b!);
      return da && db ? { t: 'number', v: between(da, db, unit, ctx) } : EMPTY;
    },
  });
  define(r, 'dateRange', {
    params: ['date', 'date'],
    returns: 'date',
    run: ([a, b], ctx) => {
      const da = dateArg(a!);
      const db = dateArg(b!);
      return da && db ? range(da, db, ctx) : EMPTY;
    },
  });
  define(r, 'dateStart', {
    params: ['date'],
    returns: 'date',
    run: ([v]) => {
      const d = dateArg(v!);
      return d ? { t: 'date', v: { start: d.start, end: null, tz: d.tz } } : EMPTY;
    },
  });
  define(r, 'dateEnd', {
    params: ['date'],
    returns: 'date',
    run: ([v]) => {
      const d = dateArg(v!);
      return d ? { t: 'date', v: { start: d.end ?? d.start, end: null, tz: d.tz } } : EMPTY;
    },
  });
  define(r, 'formatDate', {
    params: ['date', 'text'],
    returns: 'text',
    run: ([v, f], ctx) => {
      const d = dateArg(v!);
      if (!d) return EMPTY;
      // A token writes at most 2.25 times its length ("MMMM" → "September"), so the text is
      // at most 225,000 characters before textOut charges it and enforces the limit.
      const format = text(f!);
      return { t: 'text', v: textOut(ctx.budget, formatWall(fieldsOf(d.start, d.tz, ctx), format)) };
    },
  });
}
