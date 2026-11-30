// Converting a stored value when its property changes type (spec §4; the rules are ours, parity
// §5 lists Notion's as unverified). The DO calls this once per row with the same ctx, so options
// created for one row are reused by the next (ctx.optionsByName grows).
import { clip, isObj } from './schema';
import { displayText, utcMinute, utcMs, type DisplayCtx } from './display';
import { MAX_LIST, MAX_NAME_CHARS, MAX_OPTIONS, MAX_TEXT_CHARS, READ_ONLY_TYPES, type DateValue, type Option, type OptionColor, type PropertyDef, type PropertyType } from './types';
import { dateKind, parseDateValue, validCalendar } from './values';

export type ConvertCtx = {
  newId(): string;
  users: ReadonlyArray<{ id: string; name: string; email: string }>;
  /** The target property's options by name; options this conversion creates are added. */
  optionsByName: Map<string, Option>;
  /** Page id → title (relation → text), only titles the writer can see. */
  titles: ReadonlyMap<string, string>;
};
export type Converted = { value: unknown; newOptions?: Option[] };

/** Types whose value nothing converts into: computed, automatic, or links (relation). */
const DROPPED: ReadonlySet<PropertyType> = new Set([...READ_ONLY_TYPES, 'relation']);
const TRUE_WORDS = new Set(['true', 'yes', 'evet', '1', '✓']);

const displayCtxs = new WeakMap<ConvertCtx['users'], DisplayCtx['users']>();
function englishCtx(ctx: ConvertCtx): DisplayCtx {
  let users = displayCtxs.get(ctx.users);
  if (!users) {
    users = new Map(ctx.users.map((u) => [u.id, { name: u.name, email: u.email }]));
    displayCtxs.set(ctx.users, users);
  }
  return { locale: 'en', tz: 'UTC', now: 0, users, titles: ctx.titles };
}

/** The value as English text; a date as its stored `start` or `start → end`. */
function textOf(from: PropertyDef, value: unknown, ctx: ConvertCtx): string {
  if (from.type === 'date') {
    const d = parseDateValue(value);
    return d ? (d.end ? `${d.start} → ${d.end}` : d.start) : '';
  }
  return displayText(from, value, englishCtx(ctx)).trim();
}

/** "42", "3.5", "1,234.5" (en) or "1.234,5" (tr) → a number; anything else → null. */
export function parseNumberText(text: string): number | null {
  const t = text.trim();
  let s: string;
  if (/^[-+]?\d+(\.\d+)?$/.test(t)) s = t;
  else if (/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) s = t.replace(/,/g, '');
  else if (/^[-+]?\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) s = t.replace(/\./g, '').replace(',', '.');
  else if (/^[-+]?\d+,\d+$/.test(t)) s = t.replace(',', '.');
  else return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const DMY = /^(\d{1,2})([./])(\d{1,2})\2(\d{4})$/;
const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** An ISO date or date-time (an offset is turned into UTC), `D.M.YYYY` or `D/M/YYYY`. */
function parseDatePoint(t: string): string | null {
  if (dateKind(t) === 'date') return t;
  let m = ISO_TIME.exec(t);
  if (m) {
    const [y, mo, d, h, mi] = [+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!];
    if (!validCalendar(y, mo, d, h, mi)) return null;
    const zone = m[7];
    if (!zone || zone === 'Z') return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
    const sign = zone[0] === '-' ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    const offset = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)));
    return utcMinute(utcMs(y, mo, d, h, mi) - offset * 60_000);
  }
  m = DMY.exec(t);
  if (m) {
    const [d, mo, y] = [+m[1]!, +m[3]!, +m[4]!];
    return validCalendar(y, mo, d) ? `${pad(y, 4)}-${pad(mo)}-${pad(d)}` : null;
  }
  return null;
}

/** A date, a date-time or "start → end" as text → a date value (UTC wall time); else null. */
export function parseDateText(text: string): DateValue | null {
  const [a, b, ...rest] = text.trim().split(/\s*→\s*/);
  if (rest.length > 0 || !a) return null;
  const start = parseDatePoint(a);
  if (!start) return null;
  if (b === undefined) return { start, end: null, tz: null };
  const end = parseDatePoint(b);
  return end && dateKind(end) === dateKind(start) && end >= start ? { start, end, tz: null } : null;
}

const lower = (s: string) => s.toLocaleLowerCase('tr');
const splitNames = (text: string) => [...new Set(text.split(',').map((s) => clip(s.trim(), MAX_NAME_CHARS)).filter((s) => s !== ''))];

/** The option names (with colours) a value carries over to a select, multi_select or status. */
function namedOptions(from: PropertyDef, value: unknown, ctx: ConvertCtx): { name: string; color: OptionColor }[] {
  if (from.type === 'select' || from.type === 'status' || from.type === 'multi_select') {
    const ids = from.type === 'multi_select' ? (Array.isArray(value) ? value : []) : [value];
    return ids.flatMap((id) => from.config.options.filter((o) => o.id === id).map((o) => ({ name: o.name, color: o.color })));
  }
  return splitNames(textOf(from, value, ctx)).map((name) => ({ name, color: 'default' as const }));
}

function toOptions(to: PropertyDef, from: PropertyDef, value: unknown, ctx: ConvertCtx): Converted {
  let named = namedOptions(from, value, ctx);
  named = to.type === 'multi_select' ? named.slice(0, MAX_LIST) : named.slice(0, 1);
  const created: Option[] = [];
  const ids: string[] = [];
  for (const { name, color } of named) {
    let opt = ctx.optionsByName.get(name);
    if (!opt) {
      if (ctx.optionsByName.size >= MAX_OPTIONS) continue;
      opt = { id: ctx.newId(), name, color };
      ctx.optionsByName.set(name, opt);
      created.push(opt);
    }
    if (!ids.includes(opt.id)) ids.push(opt.id);
  }
  const v = ids.length === 0 ? null : to.type === 'multi_select' ? ids : ids[0];
  return created.length > 0 ? { value: v, newOptions: created } : { value: v };
}

function toPeople(to: PropertyDef & { type: 'people' }, from: PropertyDef, value: unknown, ctx: ConvertCtx): unknown {
  let ids: string[];
  if (from.type === 'created_by' || from.type === 'last_edited_by') {
    ids = ctx.users.some((u) => u.id === value) ? [value as string] : [];
  } else {
    const names = splitNames(textOf(from, value, ctx)).map(lower);
    ids = [];
    for (const n of names) {
      const u = ctx.users.find((x) => lower(x.name) === n || lower(x.email) === n);
      if (u && !ids.includes(u.id)) ids.push(u.id);
    }
  }
  ids = ids.slice(0, to.config.limit ?? MAX_LIST);
  return ids.length > 0 ? ids : null;
}

const asComputed = (from: PropertyDef, value: unknown) => ((from.type === 'formula' || from.type === 'rollup') && isObj(value) ? value : null);

/**
 * The value `value` of `from` as a value of `to` (same id, new type). The title property is never
 * converted (the caller refuses it with title_property_fixed); values of computed and automatic
 * targets are dropped. New select/multi_select/status options come back in `newOptions` (a
 * status caller puts them in its to_do group).
 */
export function convertValue(from: PropertyDef, to: PropertyDef, value: unknown, ctx: ConvertCtx): Converted {
  if (from.type === 'title' || to.type === 'title') throw new Error('title_property_fixed');
  if (DROPPED.has(to.type) || value === null || value === undefined) return { value: null };
  if (from.type === to.type) return { value };
  const computed = asComputed(from, value);
  switch (to.type) {
    case 'rich_text': {
      const text = clip(textOf(from, value, ctx), MAX_TEXT_CHARS);
      return { value: text === '' ? null : [{ type: 'text', text, styles: {} }] };
    }
    case 'url':
    case 'email':
    case 'phone': {
      const text = clip(textOf(from, value, ctx), MAX_TEXT_CHARS);
      return { value: text === '' ? null : text };
    }
    case 'number':
      if (computed?.t === 'number') return { value: computed.v };
      return { value: parseNumberText(textOf(from, value, ctx)) };
    case 'checkbox':
      if (from.type === 'number') return { value: typeof value === 'number' && value !== 0 };
      if (computed?.t === 'boolean') return { value: computed.v };
      return { value: TRUE_WORDS.has(textOf(from, value, ctx).toLowerCase()) };
    case 'select':
    case 'multi_select':
    case 'status':
      return toOptions(to, from, value, ctx);
    case 'date':
      if ((from.type === 'created_time' || from.type === 'last_edited_time') && typeof value === 'number' && Number.isFinite(value)) {
        return { value: { start: utcMinute(value), end: null, tz: null } };
      }
      if (computed?.t === 'date') return { value: parseDateValue(computed.v) };
      return { value: parseDateText(textOf(from, value, ctx)) };
    case 'people':
      return { value: toPeople(to, from, value, ctx) };
    default:
      return { value: null }; // files, place: nothing else carries over
  }
}
