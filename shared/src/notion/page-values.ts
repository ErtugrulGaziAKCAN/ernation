// Property values as Notion's API reads them (a page object's `properties`, plus the property
// items of a long list) → ErNation's stored shapes: the read side Plan 8's import needs (F33).
// Plan 7's fromNotionValue is the write side: it refuses read-only types, caps rich text at 100
// objects and stores an offset as a UTC wall time. Here nothing is capped but ErNation's own text
// limit, select, status and multi_select read their option ids (the import maps them, F2), people
// and relations read their ids, and a time with an offset keeps its instant in the workspace's
// zone when the offset is that zone's, else in UTC, with the zone named (P5-R75).
import { inlineText, zonedValue } from '../database/display';
import { instantOf } from '../database/dates';
import { charCount, isObj } from '../database/schema';
import { MAX_TEXT_CHARS, type DateValue, type PlaceValue } from '../database/types';
import { dateKind, inlineChars, isTimeZone } from '../database/values';
import { MAX_TITLE } from '../labels';
import { uuidOf } from './ids';
import { keepRefs, readRichText, type RichTextRefs } from './read-rich-text';

/** The workspace's zone when the reader names none (the Worker's DEFAULT_TZ). */
export const WORKSPACE_TZ = 'Europe/Istanbul';

/**
 * A files value item as read: `hosted` marks a file Notion stores (its URL expires within the
 * hour; the import downloads it and swaps in its own address), an external file has none.
 */
export type ReadFile = { name: string; url: string; hosted?: true };

export type PageValueResult =
  | { ok: true; value: unknown }
  | { ok: false; code: 'invalid_property_value' | 'text_too_long' | 'property_read_only' | 'unsupported_property'; params?: Record<string, string | number> };

class Invalid extends Error {}
class TooLong extends Error {
  constructor(readonly max: number) {
    super('text_too_long');
  }
}
const bad = (): never => {
  throw new Invalid();
};

/** Computed types: ErNation derives them; the extract keeps Notion's values for verify. */
const COMPUTED = new Set(['formula', 'rollup']);

/** The values of a list property's items (`{ type, [type]: value }` each). */
function itemValues(items: object[], type: string): unknown[] {
  return items.map((i) => (isObj(i) && i[type] !== undefined ? i[type] : bad()));
}

/**
 * Epoch ms of a time written with an offset (`Z` or `±hh:mm`); null without one. instantOf reads a
 * zoneless time as UTC (P7, as Notion's filters do), but a stored value written without an offset
 * keeps its wall time, in its named zone or floating.
 */
const zonedInstant = (s: string) => (/(?:Z|[+-]\d{2}:\d{2})$/.test(s) ? instantOf(s) : null);

/** `YYYY-MM-DDTHH:mm` of a written time, without seconds or offset. */
const wallOf = (s: string) => /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})/.exec(s)?.[1] ?? null;

/** A Notion date as read → a stored date value. */
function readDate(v: unknown, tz: string): DateValue | null {
  if (v === null) return null;
  if (!isObj(v) || typeof v.start !== 'string') return bad();
  const start = v.start as string;
  const end = typeof v.end === 'string' ? v.end : null;
  if (dateKind(start) === 'date') {
    if (end !== null && dateKind(end) !== 'date') bad();
    return { start, end, tz: null };
  }
  const named = typeof v.time_zone === 'string' && isTimeZone(v.time_zone) ? v.time_zone : null;
  const ms = zonedInstant(start);
  if (ms === null) {
    // A time without an offset is read as written: in its named zone, else floating.
    const wall = wallOf(start) ?? bad();
    const endWall = end === null ? null : wallOf(end) ?? bad();
    if (dateKind(wall) !== 'time' || (endWall !== null && dateKind(endWall) !== 'time')) bad();
    return { start: wall, end: endWall, tz: named };
  }
  // The written wall time is the workspace zone's at that instant: the offset is the zone's.
  const zone = named ?? (zonedValue(ms, tz).start === wallOf(start) ? tz : 'UTC');
  const endMs = end === null ? null : zonedInstant(end) ?? bad();
  return { start: zonedValue(ms, zone).start, end: endMs === null ? null : zonedValue(endMs, zone).start, tz: zone };
}

function readFile(f: unknown): ReadFile {
  if (!isObj(f) || typeof f.name !== 'string') return bad();
  const type = f.type ?? (f.file !== undefined ? 'file' : 'external');
  const body = f[type as string];
  if (!isObj(body) || typeof body.url !== 'string') return bad();
  return type === 'file' ? { name: f.name, url: body.url, hosted: true } : type === 'external' ? { name: f.name, url: body.url } : bad();
}

const userId = (u: unknown): string => (isObj(u) && uuidOf(u.id)) || bad();
const nonEmpty = <T>(list: T[]): T[] | null => (list.length > 0 ? list : null);

function text(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string') return bad();
  if (charCount(v) > MAX_TEXT_CHARS) throw new TooLong(MAX_TEXT_CHARS);
  return v;
}

/** Notion's place (`{ name, address, lat, lon }`) → a PlaceValue; nothing in it → null. */
function readPlace(v: unknown): PlaceValue | null {
  if (v === null) return null;
  if (!isObj(v)) return bad();
  const coord = (x: unknown) => (x === undefined || x === null ? null : typeof x === 'number' && Number.isFinite(x) ? x : bad());
  const name = v.name === undefined || v.name === null ? '' : typeof v.name === 'string' ? v.name : bad();
  const address = v.address === undefined || v.address === null ? '' : typeof v.address === 'string' ? v.address : bad();
  if (charCount(name) > MAX_TEXT_CHARS || charCount(address) > MAX_TEXT_CHARS) throw new TooLong(MAX_TEXT_CHARS);
  const out = { name, address, lat: coord(v.lat), lng: coord(v.lon ?? v.lng) };
  return out.name === '' && out.address === '' && out.lat === null && out.lng === null ? null : out;
}

function read(type: string, v: unknown, items: object[] | undefined, tz: string, refs: RichTextRefs): unknown {
  switch (type) {
    case 'title':
    case 'rich_text': {
      const list = items ? itemValues(items, type) : v;
      if (!Array.isArray(list)) return bad();
      const inline = readRichText(list, refs);
      const max = type === 'title' ? MAX_TITLE : MAX_TEXT_CHARS;
      if (inlineChars(inline) > max) throw new TooLong(max);
      if (type === 'title') return inlineText(inline);
      return inline.some((i) => i.type !== 'text' || i.text !== '') ? inline : null;
    }
    case 'number':
      return v === null || (typeof v === 'number' && Number.isFinite(v)) ? v : bad();
    case 'checkbox':
      return typeof v === 'boolean' ? v : bad();
    case 'select':
    case 'status':
      if (v === null) return null;
      return isObj(v) && typeof v.id === 'string' && v.id !== '' ? v.id : bad();
    case 'multi_select':
      if (!Array.isArray(v)) return bad();
      return nonEmpty(v.map((o) => (isObj(o) && typeof o.id === 'string' && o.id !== '' ? o.id : bad())));
    case 'date':
      return readDate(v, tz);
    case 'people':
      return nonEmpty([...new Set((items ? itemValues(items, type) : Array.isArray(v) ? v : bad()).map(userId))]);
    case 'relation':
      return nonEmpty([...new Set((items ? itemValues(items, type) : Array.isArray(v) ? v : bad()).map(userId))]);
    case 'files':
      return Array.isArray(v) ? nonEmpty(v.map(readFile)) : bad();
    case 'url':
    case 'email':
    case 'phone_number':
      return text(v);
    case 'unique_id':
      if (v === null) return null;
      return isObj(v) && (v.number === null || Number.isInteger(v.number)) ? v.number : bad();
    case 'created_time':
    case 'last_edited_time': {
      const ms = instantOf(v);
      return ms === null ? bad() : ms;
    }
    case 'created_by':
    case 'last_edited_by':
      return userId(v);
    case 'place':
      return readPlace(v);
    default:
      return bad();
  }
}

/**
 * A property value of a page object as read (`{ id, type, [type]: value }`; with `item`, the
 * property's items, which replace a title, rich text, people or relation list of more than 25)
 * → its stored shape: title as text, rich text as inline content (no 100-object cap; mentions and
 * links through `opts.refs`, readRichText, default keepRefs), options by
 * Notion's option id, people and relations as ids, files as ReadFile, dates as stored date values,
 * unique_id as its number, timestamps as epoch ms and their authors as user ids, a place as a
 * PlaceValue. Formula and rollup
 * are `property_read_only` (ErNation computes them); a type ErNation has no value for is
 * `unsupported_property`; text over ErNation's limit (MAX_TEXT_CHARS, a title MAX_TITLE) is
 * `text_too_long`, never cut. `opts.tz`: the workspace zone (WORKSPACE_TZ).
 */
export function fromNotionPageValue(prop: object, item?: object[], opts: { tz?: string; refs?: RichTextRefs } = {}): PageValueResult {
  if (!isObj(prop) || typeof prop.type !== 'string') return { ok: false, code: 'invalid_property_value' };
  const type = prop.type;
  const name = typeof prop.id === 'string' ? prop.id : type;
  if (COMPUTED.has(type)) return { ok: false, code: 'property_read_only', params: { property: name } };
  if (!KNOWN.has(type)) return { ok: false, code: 'unsupported_property', params: { type } };
  try {
    const tz = opts.tz ?? WORKSPACE_TZ;
    return { ok: true, value: read(type, prop[type] ?? null, item, tz, opts.refs ?? keepRefs(tz)) };
  } catch (e) {
    if (e instanceof TooLong) return { ok: false, code: 'text_too_long', params: { property: name, max: e.max } };
    if (e instanceof Invalid) return { ok: false, code: 'invalid_property_value', params: { property: name } };
    throw e;
  }
}

const KNOWN: ReadonlySet<string> = new Set([
  'title', 'rich_text', 'number', 'checkbox', 'select', 'status', 'multi_select', 'date', 'people', 'relation', 'files', 'url',
  'email', 'phone_number', 'unique_id', 'created_time', 'last_edited_time', 'created_by', 'last_edited_by', 'place',
]);
