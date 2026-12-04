// Untrusted property values (REST, MCP, the client before it sends) -> the stored shape of
// `pages.props[propId]`. `null` clears; select/multi_select also take `{ name, color? }` items,
// which name an existing option or become a new one.
import { parseInline } from '../blocks/validate';
import type { InlineContent } from '../blocks/types';
import { cleanLabel, MAX_TITLE, stripInvisible } from '../labels';
import { charCount, cleanName, clip, isObj } from './schema';
import {
  MAX_LIST,
  MAX_NAME_CHARS,
  MAX_OPTIONS,
  MAX_RELATION,
  MAX_TEXT_CHARS,
  OPTION_COLORS,
  READ_ONLY_TYPES,
  type DateValue,
  type FileValue,
  type Option,
  type PlaceValue,
  type PropertyDef,
} from './types';

export type ValueCtx = { newId(): string; isUser(id: string): boolean };
export type ValueResult =
  | { ok: true; value: unknown; newOptions?: Option[] }
  | { ok: false; code: 'invalid_property_value' | 'property_read_only' | 'invalid_status_option'; params?: Record<string, string> };

/** A file name in a files value. */
export const MAX_FILE_NAME_CHARS = 255;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** An uploaded file of this workspace: `/api/files/<page id>/<file id>`. */
const OWN_FILE = /^\/api\/files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Address schemes that run code or embed content when opened: never stored as a url value. */
const SCRIPT_URL = /^(?:javascript|data|vbscript):/i;
/** Whether `text` opens as a javascript:, data: or vbscript: address (spaces and invisible characters ignored, as browsers do). */
export const isScriptUrl = (text: string) => SCRIPT_URL.test(text.replace(/[\s\p{Cc}\p{Cf}]/gu, ''));
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

/** Days in month `m` (1–12) of year `y`. */
const daysIn = (y: number, m: number) => [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!;

/** Whether the calendar day (and time) exists. */
export function validCalendar(y: number, m: number, d: number, h = 0, mi = 0): boolean {
  return m >= 1 && m <= 12 && d >= 1 && d <= daysIn(y, m) && h >= 0 && h <= 23 && mi >= 0 && mi <= 59;
}

/** 'date' for `YYYY-MM-DD`, 'time' for `YYYY-MM-DDTHH:mm`, null for anything else. */
export function dateKind(s: unknown): 'date' | 'time' | null {
  if (typeof s !== 'string') return null;
  let m = DATE.exec(s);
  if (m) return validCalendar(+m[1]!, +m[2]!, +m[3]!) ? 'date' : null;
  m = DATE_TIME.exec(s);
  return m && validCalendar(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!) ? 'time' : null;
}

const zones = new Map<string, boolean>();
/** Whether `tz` is an IANA time zone this runtime knows. */
export function isTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return false;
  let ok = zones.get(tz);
  if (ok === undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      ok = true;
    } catch {
      ok = false;
    }
    if (zones.size < 1000) zones.set(tz, ok);
  }
  return ok;
}

/** A stored date value, or null. */
export function parseDateValue(v: unknown): DateValue | null {
  if (!isObj(v)) return null;
  const kind = dateKind(v.start);
  if (!kind) return null;
  const end = v.end ?? null;
  if (end !== null && (dateKind(end) !== kind || (end as string) < (v.start as string))) return null;
  const tz = v.tz ?? null;
  if (tz !== null && !isTimeZone(tz)) return null;
  // A day has no wall time, so it has no zone either.
  return { start: v.start as string, end: end as string | null, tz: kind === 'time' ? (tz as string | null) : null };
}

/** Characters of text a rich_text value holds. */
export function inlineChars(items: InlineContent[]): number {
  let n = 0;
  for (const i of items) {
    if (i.type === 'text') n += charCount(i.text);
    else if (i.type === 'link') for (const c of i.content) n += charCount(c.text);
    else if (i.type === 'mention') n += charCount(i.props.label);
    else n += charCount(i.props.latex);
  }
  return n;
}

const isText = (v: unknown, max = MAX_TEXT_CHARS): v is string => typeof v === 'string' && charCount(v) <= max;

function fileUrl(v: unknown): v is string {
  if (!isText(v)) return false;
  if (OWN_FILE.test(v)) return true;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

class Invalid extends Error {}
function bad(): never {
  throw new Invalid();
}

/** Resolves select items (option ids, or `{ name, color? }`) against the property's options. */
class OptionResolver {
  readonly created: Option[] = [];
  private readonly byName: Map<string, Option>;
  private readonly byId: Set<string>;

  constructor(private readonly opts: readonly Option[], private readonly ctx: ValueCtx) {
    this.byName = new Map(opts.map((o) => [o.name, o]));
    this.byId = new Set(opts.map((o) => o.id));
  }

  resolve(item: unknown): string {
    if (typeof item === 'string') return this.byId.has(item) ? item : bad();
    if (!isObj(item)) return bad();
    const name = cleanName(item.name) ?? bad();
    if (name.includes(',')) bad();
    const found = this.byName.get(name);
    if (found) return found.id;
    if (item.color !== undefined && !(OPTION_COLORS as readonly unknown[]).includes(item.color)) bad();
    if (this.opts.length + this.created.length >= MAX_OPTIONS) bad();
    const opt: Option = { id: this.ctx.newId(), name, color: (item.color as Option['color'] | undefined) ?? 'default' };
    this.created.push(opt);
    this.byName.set(name, opt);
    return opt.id;
  }
}

/** A list of distinct strings, each checked by `item`; at most `max` (and 1 with `limit: 1`). */
function idList(v: unknown, max: number, limit: 1 | null, item: (x: unknown) => string): string[] | null {
  if (!Array.isArray(v) || v.length > max) return bad();
  const out = [...new Set(v.map(item))];
  if (limit === 1 && out.length > 1) bad();
  return out.length > 0 ? out : null;
}

function place(v: unknown): PlaceValue | null {
  if (!isObj(v)) return bad();
  const name = v.name ?? '';
  const address = v.address ?? '';
  const lat = v.lat ?? null;
  const lng = v.lng ?? null;
  if (!isText(name) || !isText(address)) bad();
  const coord = (x: unknown, max: number) => x === null || (typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= max);
  if (!coord(lat, 90) || !coord(lng, 180)) bad();
  if (name === '' && address === '' && lat === null && lng === null) return null;
  return { name: name as string, address: address as string, lat: lat as number | null, lng: lng as number | null };
}

function files(v: unknown): FileValue[] | null {
  if (!Array.isArray(v) || v.length > MAX_LIST) return bad();
  const out = v.map((f): FileValue => {
    if (!isObj(f) || typeof f.name !== 'string' || !fileUrl(f.url)) return bad();
    const name = f.name.trim();
    if (name === '' || charCount(name) > MAX_FILE_NAME_CHARS) bad();
    return { name, url: f.url as string };
  });
  return out.length > 0 ? out : null;
}

function normalize(prop: PropertyDef, v: unknown, ctx: ValueCtx): { value: unknown; newOptions?: Option[] } {
  switch (prop.type) {
    case 'title':
      // As the page routes write `pages.title` (cleanLabel), plus NFC; '' is an untitled row.
      if (typeof v !== 'string') bad();
      if (stripInvisible(v as string).trim() === '') return { value: '' };
      return { value: cleanLabel((v as string).normalize('NFC'), MAX_TITLE) ?? bad() };
    case 'rich_text': {
      const items = parseInline(v) ?? bad();
      if (inlineChars(items) > MAX_TEXT_CHARS) bad();
      // Only empty runs is no text.
      return { value: items.some((i) => i.type !== 'text' || i.text !== '') ? items : null };
    }
    case 'number':
      return { value: typeof v === 'number' && Number.isFinite(v) ? v : bad() };
    case 'select': {
      const r = new OptionResolver(prop.config.options, ctx);
      const value = r.resolve(v);
      return r.created.length > 0 ? { value, newOptions: r.created } : { value };
    }
    case 'multi_select': {
      const r = new OptionResolver(prop.config.options, ctx);
      const value = idList(v, MAX_LIST, null, (x) => r.resolve(x));
      return r.created.length > 0 ? { value, newOptions: r.created } : { value };
    }
    case 'status':
      if (typeof v !== 'string') bad();
      if (!prop.config.options.some((o) => o.id === v)) throw new UnknownStatus(v as string);
      return { value: v };
    case 'date':
      return { value: parseDateValue(v) ?? bad() };
    case 'people':
      return { value: idList(v, MAX_LIST, prop.config.limit, (x) => (typeof x === 'string' && ctx.isUser(x) ? x : bad())) };
    case 'relation':
      return { value: idList(v, MAX_RELATION, prop.config.limit, (x) => (isUuid(x) ? x : bad())) };
    case 'files':
      return { value: files(v) };
    case 'checkbox':
      return { value: typeof v === 'boolean' ? v : bad() };
    case 'url':
    case 'email':
    case 'phone': {
      if (!isText(v)) bad();
      const text = (v as string).trim();
      if (prop.type === 'url' && isScriptUrl(text)) bad();
      return { value: text === '' ? null : text };
    }
    case 'place':
      return { value: place(v) };
    default:
      return bad(); // read-only types are refused before
  }
}

class UnknownStatus extends Error {
  constructor(readonly option: string) {
    super('invalid_status_option');
  }
}

/** Checks a value written to `prop` and returns its stored shape (null clears the value). */
/**
 * A database's description (P7-R78, Notion's rich-text description under the title): rich text as
 * a rich_text value holds it, with the same limit (MAX_TEXT_CHARS). None, `[]` and only empty runs
 * are no description (null); anything else that is not such rich text is refused.
 */
export function databaseDescription(input: unknown): { ok: true; value: InlineContent[] | null } | { ok: false } {
  if (input === null) return { ok: true, value: null };
  const items = parseInline(input);
  if (!items || inlineChars(items) > MAX_TEXT_CHARS) return { ok: false };
  return { ok: true, value: items.some((i) => i.type !== 'text' || i.text !== '') ? items : null };
}

export function normalizeValue(prop: PropertyDef, input: unknown, ctx: ValueCtx): ValueResult {
  if (READ_ONLY_TYPES.has(prop.type)) return { ok: false, code: 'property_read_only', params: { property: prop.name } };
  if (input === null || input === undefined) return { ok: true, value: null };
  try {
    return { ok: true, ...normalize(prop, input, ctx) };
  } catch (e) {
    if (e instanceof Invalid) return { ok: false, code: 'invalid_property_value', params: { property: prop.name } };
    if (e instanceof UnknownStatus) return { ok: false, code: 'invalid_status_option', params: { option: clip(e.option, MAX_NAME_CHARS) } };
    throw e;
  }
}
