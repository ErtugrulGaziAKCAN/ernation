// Converting a stored value when its property changes type (spec §4; the rules are ours, parity
// §5 lists Notion's as unverified). The DO calls this once per row with the same ctx, so options
// created for one row are reused by the next (ctx.optionsByName grows).
import { clip, foldCase, isObj, nameOf } from './schema';
import { displayText, utcMs, zonedValue, type DisplayCtx } from './display';
import { MAX_LIST, MAX_OPTIONS, MAX_TEXT_CHARS, READ_ONLY_TYPES, type DateValue, type Option, type OptionColor, type PropertyDef, type PropertyType } from './types';
import { dateKind, isScriptUrl, parseDateValue, validCalendar } from './values';

export type ConvertCtx = {
  newId(): string;
  /**
   * The accounts a conversion reads. Text → people matches names and emails among exactly these,
   * so for it the caller passes only the people the actor may list (P4-R64): anyone else must match
   * as an unknown name does, not at all. Other conversions read names and ids of every account.
   */
  users: ReadonlyArray<{ id: string; name: string; email: string }>;
  /** The target property's options by name; options this conversion creates are added. */
  optionsByName: Map<string, Option>;
  /** Page id → title (relation → text), only titles the writer can see. */
  titles: ReadonlyMap<string, string>;
  /**
   * The zone instants are kept in (P5-R75): a created or edited time turned into a date, a date
   * written with Z or an offset. The workspace's (WORKSPACE_TZ); UTC when not given.
   */
  tz?: string;
};
type Value = { value: unknown; newOptions?: Option[] };
/** A converted value, or the refusal for the title property (never retyped). */
export type Converted = ({ ok: true } & Value) | { ok: false; code: 'title_property_fixed' };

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
  return { locale: 'en', tz: ctx.tz ?? 'UTC', now: 0, users, titles: ctx.titles };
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

/**
 * An ISO date or date-time (seconds dropped), `D.M.YYYY` or `D/M/YYYY`; null for anything else. A
 * Z or ±hh:mm offset names an instant: its wall time in zone `tz` (`zoned`, P5-R75: the value then
 * carries `tz`, never a zone-less UTC time).
 */
export function parseDatePoint(t: string, tz = 'UTC'): { value: string; zoned: boolean } | null {
  if (dateKind(t) === 'date') return { value: t, zoned: false };
  let m = ISO_TIME.exec(t);
  if (m) {
    const [y, mo, d, h, mi] = [+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!];
    if (!validCalendar(y, mo, d, h, mi)) return null;
    const zone = m[7];
    if (!zone) return { value: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`, zoned: false };
    const sign = zone[0] === '-' ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    const offset = zone === 'Z' ? 0 : sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)));
    return { value: zonedValue(utcMs(y, mo, d, h, mi) - offset * 60_000, tz).start, zoned: true };
  }
  m = DMY.exec(t);
  if (m) {
    const [d, mo, y] = [+m[1]!, +m[3]!, +m[4]!];
    return validCalendar(y, mo, d) ? { value: `${pad(y, 4)}-${pad(mo)}-${pad(d)}`, zoned: false } : null;
  }
  return null;
}

/**
 * A date, a date-time or "start → end" as text → a date value; else null. A point with Z or an
 * offset is kept in zone `tz` and the value carries it (P5-R75); without one it is floating.
 */
export function parseDateText(text: string, tz = 'UTC'): DateValue | null {
  const [a, b, ...rest] = text.trim().split(/\s*→\s*/);
  if (rest.length > 0 || !a) return null;
  const s = parseDatePoint(a, tz);
  if (!s) return null;
  const start = s.value;
  if (b === undefined) return { start, end: null, tz: s.zoned ? zoneOf(tz) : null };
  const e = parseDatePoint(b, tz);
  const end = e?.value;
  const zone = s.zoned || e?.zoned ? zoneOf(tz) : null;
  return end && dateKind(end) === dateKind(start) && end >= start ? { start, end, tz: zone } : null;
}

/** The zone a zoned value carries: `tz` as zonedValue keeps it (UTC for a zone Intl does not know). */
const zoneOf = (tz: string) => zonedValue(0, tz).tz;

/** Distinct names in a comma-separated text, first seen first (names follow cleanName's rules, cut to 200). */
const splitNames = (text: string) => [...new Set(text.split(',').map(nameOf).filter((s) => s !== ''))];
/**
 * The whole text as one option name, as Notion converts text to select and status. An option name
 * has no comma (spec §4), so a comma becomes a full-width comma (U+FF0C) and the text still reads the same.
 */
const wholeName = (text: string) => {
  const name = nameOf(text.replace(/,/g, '\uFF0C'));
  return name === '' ? [] : [name];
};

/** The option names (with colours) a value carries over to a select, multi_select or status. */
function namedOptions(to: PropertyDef, from: PropertyDef, value: unknown, ctx: ConvertCtx): { name: string; color: OptionColor }[] {
  if (from.type === 'select' || from.type === 'status' || from.type === 'multi_select') {
    const ids = from.type === 'multi_select' ? (Array.isArray(value) ? value : []) : [value];
    return ids.flatMap((id) => from.config.options.filter((o) => o.id === id).map((o) => ({ name: o.name, color: o.color })));
  }
  const text = textOf(from, value, ctx);
  return (to.type === 'multi_select' ? splitNames(text) : wholeName(text)).map((name) => ({ name, color: 'default' as const }));
}

function toOptions(to: PropertyDef, from: PropertyDef, value: unknown, ctx: ConvertCtx): Value {
  let named = namedOptions(to, from, value, ctx);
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
    const names = splitNames(textOf(from, value, ctx)).map(foldCase);
    ids = [];
    for (const n of names) {
      const u = ctx.users.find((x) => foldCase(x.name) === n || foldCase(x.email) === n);
      if (u && !ids.includes(u.id)) ids.push(u.id);
    }
  }
  ids = ids.slice(0, to.config.limit ?? MAX_LIST);
  return ids.length > 0 ? ids : null;
}

const asComputed = (from: PropertyDef, value: unknown) => ((from.type === 'formula' || from.type === 'rollup') && isObj(value) ? value : null);

/**
 * The value `value` of `from` as a value of `to` (same id, new type). The title property is never
 * converted: `{ ok: false, code: 'title_property_fixed' }` (400). Values of computed and automatic
 * targets are dropped. New select/multi_select/status options come back in `newOptions` (a
 * status caller puts them in its to_do group).
 */
export function convertValue(from: PropertyDef, to: PropertyDef, value: unknown, ctx: ConvertCtx): Converted {
  if (from.type === 'title' || to.type === 'title') return { ok: false, code: 'title_property_fixed' };
  return { ok: true, ...convert(from, to, value, ctx) };
}

function convert(from: PropertyDef, to: PropertyDef, value: unknown, ctx: ConvertCtx): Value {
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
      return { value: text === '' || (to.type === 'url' && isScriptUrl(text)) ? null : text };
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
        return { value: zonedValue(value, ctx.tz ?? 'UTC') };
      }
      if (computed?.t === 'date') return { value: parseDateValue(computed.v) };
      return { value: parseDateText(textOf(from, value, ctx), ctx.tz) };
    case 'people':
      return { value: toPeople(to, from, value, ctx) };
    default:
      return { value: null }; // files, place: nothing else carries over
  }
}
