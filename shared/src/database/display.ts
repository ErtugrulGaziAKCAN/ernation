// Values as text: table cells, conversion to text, exports. Numbers and dates go through Intl
// (formatters are cached: building one costs more than formatting with it).
import type { InlineContent } from '../blocks/types';
import { isObj } from './schema';
import {
  NOTION_CURRENCIES,
  type Computed,
  type DateConfig,
  type DateValue,
  type NumberConfig,
  type Option,
  type PropertyDef,
} from './types';
import { parseDateValue } from './values';

export type Locale = 'tr' | 'en';
export type DisplayCtx = {
  locale: Locale;
  /** The viewer's IANA time zone. */
  tz: string;
  /** Epoch ms: "today" for relative dates. */
  now: number;
  users: ReadonlyMap<string, { name: string; email: string }>;
  /** Page id → title, only of pages the viewer can see. */
  titles: ReadonlyMap<string, string>;
};

const intlLocale = (l: Locale) => (l === 'tr' ? 'tr-TR' : 'en-US');
// ICU puts narrow and no-break spaces into some formats ("2:05 PM"); cells use plain spaces.
const plainSpaces = (s: string) => s.replace(/[  ]/g, ' ');

const numberFormats = new Map<string, Intl.NumberFormat>();
function numberFormat(locale: Locale, opts: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = `${locale}|${JSON.stringify(opts)}`;
  let f = numberFormats.get(key);
  if (!f) {
    f = new Intl.NumberFormat(intlLocale(locale), opts);
    if (numberFormats.size < 500) numberFormats.set(key, f);
  }
  return f;
}

/** A number in a number property's format ('number', 'number_with_commas', 'percent' or a currency). */
export function formatNumber(n: number, cfg: Pick<NumberConfig, 'format' | 'decimals'>, locale: Locale): string {
  const d = cfg.decimals;
  const digits = d === null ? { minimumFractionDigits: 0, maximumFractionDigits: 20 } : { minimumFractionDigits: d, maximumFractionDigits: d };
  let opts: Intl.NumberFormatOptions;
  if (cfg.format === 'number' || cfg.format === 'number_with_commas') {
    opts = { useGrouping: cfg.format === 'number_with_commas', ...digits };
  } else if (cfg.format === 'percent') {
    opts = { style: 'percent', ...digits };
  } else {
    const currency = (NOTION_CURRENCIES as Record<string, string>)[cfg.format] ?? cfg.format;
    // Without set decimals a currency shows its own minor unit (₺10,00, ¥1,500).
    opts = { style: 'currency', currency, ...(d === null ? {} : digits) };
  }
  try {
    return plainSpaces(numberFormat(locale, opts).format(n));
  } catch {
    return plainSpaces(numberFormat(locale, { useGrouping: false, maximumFractionDigits: 20 }).format(n));
  }
}

type Parts = { y: number; m: number; d: number; h?: number; mi?: number };

const partFormats = new Map<string, Intl.DateTimeFormat>();
/** The calendar day and wall time of instant `ms` in zone `tz` (UTC when the zone is unknown). */
export function partsIn(ms: number, tz: string): Required<Parts> {
  let f = partFormats.get(tz);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
    } catch {
      return partsIn(ms, 'UTC');
    }
    if (partFormats.size < 200) partFormats.set(tz, f);
  }
  const out: Record<string, number> = {};
  for (const p of f.formatToParts(ms)) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return { y: out.year!, m: out.month!, d: out.day!, h: out.hour! % 24, mi: out.minute! };
}

/** Epoch ms of a UTC calendar day and time (years below 100 included). */
export function utcMs(y: number, m: number, d: number, h = 0, mi = 0): number {
  const t = new Date(Date.UTC(2000, m - 1, d, h, mi));
  t.setUTCFullYear(y);
  return t.getTime();
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** `YYYY-MM-DDTHH:mm` of instant `ms` in UTC. */
export function utcMinute(ms: number): string {
  const t = new Date(ms);
  return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}T${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`;
}

/**
 * The day and time a stored date shows (P5-R75, "as written"): the wall time written, in its own
 * zone or floating (zone null), never converted to the viewer's zone.
 */
function shownParts(s: string, _tz: string | null, _viewTz: string): Parts {
  const [date, time] = s.split('T') as [string, string | undefined];
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  if (time === undefined) return { y, m, d };
  const [h, mi] = time.split(':').map(Number) as [number, number];
  return { y, m, d, h, mi };
}

/**
 * An instant as a date value that keeps it (P5-R75): its wall minute in zone `tz`, with that zone.
 * Every producer that records an instant (created and edited times read as dates, now(), an
 * offset an agent or an import wrote) stores one of these, never a zone-less UTC minute.
 */
export function zonedValue(ms: number, tz: string): DateValue {
  const p = partsIn(ms, tz);
  return { start: `${pad(p.y, 4)}-${pad(p.m)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`, end: null, tz: isKnownZone(tz) ? tz : 'UTC' };
}

/** A zone Intl knows (partsIn falls back to UTC for any other): partsIn keeps the formats of the zones it could build. */
function isKnownZone(tz: string): boolean {
  if (tz === 'UTC' || partFormats.has(tz)) return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const dateFormats = new Map<string, Intl.DateTimeFormat>();
function dateFormat(locale: Locale, key: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const k = `${locale}|${key}`;
  let f = dateFormats.get(k);
  if (!f) {
    f = new Intl.DateTimeFormat(intlLocale(locale), { ...opts, timeZone: 'UTC' });
    dateFormats.set(k, f);
  }
  return f;
}

const relative = new Map<string, Intl.RelativeTimeFormat>();
function relativeFormat(locale: Locale, numeric: 'auto' | 'always'): Intl.RelativeTimeFormat {
  const k = `${locale}|${numeric}`;
  let f = relative.get(k);
  if (!f) {
    f = new Intl.RelativeTimeFormat(intlLocale(locale), { numeric });
    relative.set(k, f);
  }
  return f;
}

const capitalize = (s: string, locale: Locale) => s.charAt(0).toLocaleUpperCase(intlLocale(locale)) + s.slice(1);

function dayText(p: Parts, format: DateConfig['date_format'], ctx: { locale: Locale; tz: string; now: number }): string {
  const ms = utcMs(p.y, p.m, p.d);
  switch (format) {
    case 'short':
      return dateFormat(ctx.locale, 'short', { year: 'numeric', month: 'short', day: 'numeric' }).format(ms);
    case 'mdy':
      return `${pad(p.m)}/${pad(p.d)}/${pad(p.y, 4)}`;
    case 'dmy':
      return `${pad(p.d)}/${pad(p.m)}/${pad(p.y, 4)}`;
    case 'ymd':
      return `${pad(p.y, 4)}/${pad(p.m)}/${pad(p.d)}`;
    case 'relative': {
      // Calendar days between today in the viewer's zone and the shown day.
      const t = partsIn(ctx.now, ctx.tz);
      const days = Math.round((ms - utcMs(t.y, t.m, t.d)) / 86_400_000);
      if (Math.abs(days) <= 1) return capitalize(relativeFormat(ctx.locale, 'auto').format(days, 'day'), ctx.locale);
      if (Math.abs(days) < 7) return capitalize(relativeFormat(ctx.locale, 'always').format(days, 'day'), ctx.locale);
      return dayText(p, 'full', ctx);
    }
    default:
      return dateFormat(ctx.locale, 'full', { year: 'numeric', month: 'long', day: 'numeric' }).format(ms);
  }
}

function timeText(h: number, mi: number, format: DateConfig['time_format'], locale: Locale): string {
  if (format === '24') return `${pad(h)}:${pad(mi)}`;
  return plainSpaces(dateFormat(locale, 'h12', { hour: 'numeric', minute: '2-digit', hour12: true }).format(utcMs(2000, 1, 1, h, mi)));
}

function pointText(s: string, tz: string | null, cfg: DateConfig, ctx: { locale: Locale; tz: string; now: number }): string {
  const p = shownParts(s, tz, ctx.tz);
  const day = dayText(p, cfg.date_format, ctx);
  return p.h === undefined ? day : `${day} ${timeText(p.h, p.mi!, cfg.time_format, ctx.locale)}`;
}

/** A date value in a date property's format; a range shows "start → end". */
export function formatDateValue(v: DateValue, cfg: DateConfig, ctx: { locale: Locale; tz: string; now: number }): string {
  const tz = v.tz ?? null;
  const start = pointText(v.start, tz, cfg, ctx);
  return v.end ? `${start} → ${pointText(v.end, tz, cfg, ctx)}` : start;
}

const FULL_24: DateConfig = { date_format: 'full', time_format: '24' };
const yesNo = (b: boolean, locale: Locale) => (locale === 'tr' ? (b ? 'Evet' : 'Hayır') : b ? 'Yes' : 'No');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const joined = (parts: string[]) => parts.filter((s) => s !== '').join(', ');

/** The plain text of rich text: runs, link text, mention labels, equation sources. */
export function inlineText(v: unknown): string {
  if (!Array.isArray(v)) return '';
  let out = '';
  for (const raw of v as InlineContent[]) {
    if (!isObj(raw)) continue;
    if (raw.type === 'text' && typeof raw.text === 'string') out += raw.text;
    else if (raw.type === 'link' && Array.isArray(raw.content)) out += inlineText(raw.content);
    else if (raw.type === 'mention' && isObj(raw.props) && typeof raw.props.label === 'string') out += raw.props.label;
    else if (raw.type === 'inlineEquation' && isObj(raw.props) && typeof raw.props.latex === 'string') out += raw.props.latex;
  }
  return out;
}

const optionName = (opts: readonly Option[], id: unknown) => opts.find((o) => o.id === id)?.name ?? '';
const userName = (ctx: DisplayCtx, id: unknown) => {
  const u = typeof id === 'string' ? ctx.users.get(id) : undefined;
  return u ? u.name || u.email : '';
};

/** A formula or rollup result as text. */
export function computedText(c: unknown, ctx: DisplayCtx): string {
  if (!isObj(c)) return '';
  const v = c.v;
  switch (c.t) {
    case 'number':
      return typeof v === 'number' ? formatNumber(v, { format: 'number', decimals: null }, ctx.locale) : '';
    case 'text':
      return typeof v === 'string' ? v : '';
    case 'boolean':
      return typeof v === 'boolean' ? yesNo(v, ctx.locale) : '';
    case 'date': {
      const d = parseDateValue(v);
      return d ? formatDateValue(d, FULL_24, ctx) : '';
    }
    case 'person':
      return userName(ctx, v);
    case 'page':
      return typeof v === 'string' ? (ctx.titles.get(v) ?? '') : '';
    case 'list':
      return Array.isArray(v) ? joined(v.map((x) => computedText(x, ctx))) : '';
    case 'groups':
      return Array.isArray(v) ? joined(v.map((g) => (isObj(g) && typeof g.key === 'string' && typeof g.n === 'number' ? `${g.key}: ${g.n}` : ''))) : '';
    default:
      return ''; // empty, error
  }
}

/**
 * A value as text. `value` is the stored value (`pages.props`); for the other types the page
 * column or computed result: title the title, unique_id the number, created_time and
 * last_edited_time epoch ms, created_by and last_edited_by a user id, formula and rollup a Computed.
 */
export function displayText(prop: PropertyDef, value: unknown, ctx: DisplayCtx): string {
  if (value === null || value === undefined) return '';
  switch (prop.type) {
    case 'title':
    case 'url':
    case 'email':
    case 'phone':
      return typeof value === 'string' ? value : '';
    case 'rich_text':
      return inlineText(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? formatNumber(value, prop.config, ctx.locale) : '';
    case 'select':
    case 'status':
      return optionName(prop.config.options, value);
    case 'multi_select':
      return joined(strings(value).map((id) => optionName(prop.config.options, id)));
    case 'date': {
      const d = parseDateValue(value);
      return d ? formatDateValue(d, prop.config, ctx) : '';
    }
    case 'people':
      return joined(strings(value).map((id) => userName(ctx, id)));
    case 'created_by':
    case 'last_edited_by':
      return userName(ctx, value);
    case 'files':
      return Array.isArray(value) ? joined(value.map((f) => (isObj(f) && typeof f.name === 'string' ? f.name : ''))) : '';
    case 'checkbox':
      return typeof value === 'boolean' ? yesNo(value, ctx.locale) : '';
    case 'relation':
      return joined(strings(value).map((id) => ctx.titles.get(id) ?? ''));
    case 'place':
      return isObj(value) ? (typeof value.name === 'string' && value.name ? value.name : typeof value.address === 'string' ? value.address : '') : '';
    case 'unique_id':
      return Number.isInteger(value) ? (prop.config.prefix ? `${prop.config.prefix}-${value}` : String(value)) : '';
    case 'created_time':
    case 'last_edited_time':
      // An instant: the viewer's own wall time.
      return typeof value === 'number' && Number.isFinite(value) ? formatDateValue(zonedValue(value, ctx.tz), prop.config, ctx) : '';
    case 'formula':
    case 'rollup':
      return computedText(value, ctx);
  }
}
