// The verify report's common form (Plan 8 Task 11, F2/F12/F31): a Notion value and the value
// ErNation holds are both brought into one canonical shape and compared there. Rich text compares by
// its text and marks, multi-select as a set, dates as instants (a day as its date), people and
// relations as id sets (Notion's people through the people map), option ids through the option map
// (F2), numbers to 12 significant digits, lists of a rollup as multisets. Nothing here keeps a value
// past the comparison: the report holds ids only.
import { cleanName, instantOfWall, readRichText, stripInvisible, type Computed, type DateValue, type InlineContent, type RichTextRefs } from '@ernation/shared';
import { mapOptionId } from '../transform/options';
import { rawInline, rawTitle, type RawRefs } from './raw';

/** A canonical value: JSON-like, `{ d: [start, end] }` for a date, null for empty. */
export type Canon = null | boolean | number | string | { d: [number | string, number | string | null] } | { err: string } | Canon[] | { [k: string]: Canon };

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const WALL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/;
const OFFSET = /(?:Z|[+-]\d{2}:\d{2})$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A number to 12 significant digits (floating-point noise between two engines is no difference). */
export const canonNumber = (n: number): number => (Number.isFinite(n) ? Number(n.toPrecision(12)) : n);

/** One date point: a day as written, a time as its instant (ms) in its zone (UTC when floating). */
function point(s: string, tz: string | null): number | string | null {
  if (DAY.test(s)) return s;
  if (OFFSET.test(s)) {
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  const m = WALL.exec(s);
  if (!m) return null;
  const wall = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!);
  return instantOfWall(wall, tz ?? 'UTC');
}

/** A date as ErNation stores it (`{ start, end, tz }`) or as Notion sends it (`{ start, end, time_zone }`). */
export function canonDate(v: unknown): Canon {
  if (!isObj(v) || typeof v.start !== 'string') return null;
  const tz = typeof v.tz === 'string' ? v.tz : typeof v.time_zone === 'string' ? v.time_zone : null;
  const s = point(v.start, tz);
  if (s === null) return null;
  const e = typeof v.end === 'string' ? point(v.end, tz) : null;
  return { d: [s, e === s ? null : e] };
}

/** Mark names of a run, sorted: the styles plus a link's address or a mention's target. */
function marksOf(styles: unknown, extra: string[] = []): string {
  const out = [...extra];
  if (isObj(styles)) for (const [k, v] of Object.entries(styles)) if (v !== false && v !== undefined && v !== null && v !== 'default') out.push(v === true ? k : `${k}=${String(v)}`);
  return out.sort().join(',');
}

/**
 * Rich text as runs of `[text, marks]`, adjacent runs with the same marks merged: two writers that
 * split the same styled text differently compare equal. Empty text is null.
 */
export function canonInline(inline: readonly InlineContent[] | unknown): Canon {
  if (!Array.isArray(inline)) return null;
  const runs: [string, string][] = [];
  const push = (text: string, marks: string) => {
    if (text === '') return;
    const last = runs[runs.length - 1];
    if (last && last[1] === marks) last[0] += text;
    else runs.push([text, marks]);
  };
  for (const raw of inline as Record<string, unknown>[]) {
    if (!isObj(raw)) continue;
    if (raw.type === 'text') push(String(raw.text ?? ''), marksOf(raw.styles));
    else if (raw.type === 'link' && Array.isArray(raw.content)) {
      for (const c of raw.content as Record<string, unknown>[]) push(String(c.text ?? ''), marksOf(c.styles, [`link=${String(raw.href ?? '')}`]));
    } else if (raw.type === 'mention' && isObj(raw.props)) {
      const p = raw.props;
      push(String(p.label || p.date || ''), marksOf(raw.styles, [`mention=${String(p.kind)}:${String(p.id || p.date || '')}`]));
    } else if (raw.type === 'inlineEquation' && isObj(raw.props)) push(String(raw.props.latex ?? ''), 'equation');
  }
  return runs.length === 0 ? null : runs;
}

/** The plain text of canonical rich text. */
export const canonText = (c: Canon): string => (Array.isArray(c) ? (c as [string, string][]).map((r) => r[0]).join('') : typeof c === 'string' ? c : '');

/** A list as a multiset: sorted by each member's JSON. */
export function asSet(list: Canon[]): Canon {
  const kept = list.filter((x) => x !== null);
  if (kept.length === 0) return null;
  return [...kept].sort((a, b) => {
    const x = JSON.stringify(a);
    const y = JSON.stringify(b);
    return x < y ? -1 : x > y ? 1 : 0;
  });
}

/** How Notion ids become ErNation's: people through the people map; options through the option map. */
export type NormalizeCtx = {
  people: ReadonlyMap<string, string>;
  /** Rich text references as the import read them (the transform's richTextRefs). */
  refs: RichTextRefs;
  /** Notion option id → ErNation option id (default: mapOptionId, F2). */
  option?: (id: string) => string;
  /** The raw reader's references (P8-R99): rich text read from Notion's JSON, not through readRichText. */
  raw?: RawRefs;
};

const optionOf = (ctx: NormalizeCtx, id: string) => (ctx.option ?? mapOptionId)(id);
const personOf = (ctx: NormalizeCtx, id: string) => ctx.people.get(id) ?? `notion:${id}`;
const idOf = (v: unknown): string | null => (isObj(v) && typeof v.id === 'string' ? v.id : null);
const nonEmpty = (s: unknown): Canon => (typeof s === 'string' && s !== '' ? s : null);

/**
 * A stored (writable) property value of a Notion page object (`{ type, [type]: value }`; `items`: its
 * property items, which replace a list Notion cut at 25) in canonical form. Types without a stored
 * value (formula, rollup, the page columns) are not read here.
 */
export function notionValue(type: string, raw: Record<string, unknown>, items: object[] | undefined, ctx: NormalizeCtx): Canon {
  const v = raw[type];
  const list = (): unknown[] => (items ? items.map((i) => (i as Record<string, unknown>)[type]) : Array.isArray(v) ? v : []);
  switch (type) {
    case 'title':
    case 'rich_text': {
      const rt = items ? items.map((i) => (i as Record<string, unknown>)[type]) : v;
      if (ctx.raw) return type === 'title' ? rawTitle(rt, ctx.raw) : rawInline(rt, ctx.raw);
      const inline = readRichText(rt, ctx.refs);
      // ErNation keeps a title without control and format characters (cleanLabel): the same text.
      return type === 'title' ? nonEmpty(stripInvisible(canonText(canonInline(inline))).trim()) : canonInline(inline);
    }
    case 'number':
      return typeof v === 'number' ? canonNumber(v) : null;
    case 'checkbox':
      return v === true;
    case 'select':
    case 'status': {
      const id = idOf(v);
      return id ? optionOf(ctx, id) : null;
    }
    case 'multi_select':
      return asSet((Array.isArray(v) ? v : []).map((o) => idOf(o)).filter((x): x is string => x !== null).map((id) => optionOf(ctx, id)));
    case 'date':
      return canonDate(v);
    case 'people':
      return asSet([...new Set(list().map(idOf).filter((x): x is string => x !== null))].map((id) => personOf(ctx, id)));
    case 'relation':
      return asSet([...new Set(list().map(idOf).filter((x): x is string => x !== null))]);
    case 'files':
      // The address changes with the upload: the names (and how many) are the file list.
      return asSet((Array.isArray(v) ? v : []).map((f) => (isObj(f) ? (typeof f.name === 'string' && f.name.trim() !== '' ? f.name.trim() : 'dosya') : null)));
    case 'url':
    case 'email':
    case 'phone_number':
      return nonEmpty(v);
    case 'place': {
      if (!isObj(v)) return null;
      const out = { name: String(v.name ?? ''), address: String(v.address ?? ''), lat: typeof v.lat === 'number' ? canonNumber(v.lat) : null, lng: typeof v.lon === 'number' ? canonNumber(v.lon) : typeof v.lng === 'number' ? canonNumber(v.lng) : null };
      return out.name === '' && out.address === '' && out.lat === null && out.lng === null ? null : out;
    }
    default:
      return null;
  }
}

/** The same property's value as ErNation stores it (`pages.props[id]`, the title from the title column). */
export function ernationValue(type: string, v: unknown): Canon {
  if (v === undefined || v === null) return type === 'checkbox' ? false : null;
  switch (type) {
    case 'title':
      return nonEmpty(stripInvisible(typeof v === 'string' ? v : canonText(canonInline(v))).trim());
    case 'rich_text':
      return canonInline(v);
    case 'number':
      return typeof v === 'number' ? canonNumber(v) : null;
    case 'checkbox':
      return v === true;
    case 'select':
    case 'status':
      return nonEmpty(v);
    case 'multi_select':
    case 'people':
    case 'relation':
      return asSet((Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string'));
    case 'date':
      return canonDate(v);
    case 'files':
      return asSet((Array.isArray(v) ? v : []).map((f) => (isObj(f) && typeof f.name === 'string' ? f.name.trim() || 'dosya' : null)));
    case 'url':
    case 'email':
    case 'phone_number':
    case 'phone':
      return nonEmpty(v);
    case 'place': {
      if (!isObj(v)) return null;
      const out = { name: String(v.name ?? ''), address: String(v.address ?? ''), lat: typeof v.lat === 'number' ? canonNumber(v.lat) : null, lng: typeof v.lng === 'number' ? canonNumber(v.lng) : null };
      return out.name === '' && out.address === '' && out.lat === null && out.lng === null ? null : out;
    }
    default:
      return null;
  }
}

/** One member of a Notion rollup's array (a property value of the related page). */
function notionArrayItem(item: unknown, ctx: NormalizeCtx): Canon[] {
  if (!isObj(item) || typeof item.type !== 'string') return [];
  const type = item.type;
  const v = item[type];
  switch (type) {
    case 'title':
    case 'rich_text':
      return [nonEmpty(canonText(canonInline(readRichText(v, ctx.refs))))];
    case 'number':
      return [typeof v === 'number' ? canonNumber(v) : null];
    case 'checkbox':
      return [v === true];
    case 'date':
    case 'created_time':
    case 'last_edited_time':
      return [typeof v === 'string' ? canonDate({ start: v }) : canonDate(v)];
    case 'select':
    case 'status':
      return [isObj(v) ? nonEmpty(cleanName(v.name) ?? '') : null];
    case 'multi_select':
      return (Array.isArray(v) ? v : []).map((o) => (isObj(o) ? nonEmpty(cleanName(o.name) ?? '') : null));
    case 'people':
      return (Array.isArray(v) ? v : []).map((u) => (idOf(u) ? `u:${personOf(ctx, idOf(u)!)}` : null));
    case 'created_by':
    case 'last_edited_by':
      return [idOf(v) ? `u:${personOf(ctx, idOf(v)!)}` : null];
    case 'relation':
      return (Array.isArray(v) ? v : []).map((r) => (idOf(r) ? `p:${idOf(r)}` : null));
    case 'url':
    case 'email':
    case 'phone_number':
      return [nonEmpty(v)];
    case 'formula':
      return [notionComputed({ type: 'formula', formula: v }, ctx).value];
    case 'unique_id':
      return [isObj(v) && typeof v.number === 'number' ? (typeof v.prefix === 'string' && v.prefix !== '' ? `${v.prefix}-${v.number}` : canonNumber(v.number)) : null];
    default:
      return [null];
  }
}

/**
 * A formula's or rollup's value as Notion sent it (`{ type: 'formula' | 'rollup', … }`) in canonical
 * form; `comparable: false` when Notion gave none it can be compared by (`incomplete`, `unsupported`).
 */
export function notionComputed(raw: Record<string, unknown>, ctx: NormalizeCtx): { value: Canon; comparable: boolean } {
  const body = raw[raw.type as string];
  if (!isObj(body)) return { value: null, comparable: true };
  const t = body.type;
  switch (t) {
    case 'string':
      return { value: nonEmpty(body.string), comparable: true };
    case 'number':
      return { value: typeof body.number === 'number' ? canonNumber(body.number) : null, comparable: true };
    case 'boolean':
      return { value: typeof body.boolean === 'boolean' ? body.boolean : null, comparable: true };
    case 'date':
      return { value: canonDate(body.date), comparable: true };
    case 'array':
      return { value: asSet((Array.isArray(body.array) ? body.array : []).flatMap((i) => notionArrayItem(i, ctx))), comparable: true };
    default:
      return { value: null, comparable: false };
  }
}

/** A computed value as ErNation stores it (`pages.computed[id]`, shared `Computed`). */
export function ernationComputed(c: Computed | undefined | null): { value: Canon; comparable: boolean } {
  if (!c) return { value: null, comparable: true };
  switch (c.t) {
    case 'number':
      return { value: canonNumber(c.v), comparable: true };
    case 'text':
      return { value: nonEmpty(c.v), comparable: true };
    case 'boolean':
      return { value: c.v, comparable: true };
    case 'date':
      return { value: canonDate(c.v as DateValue), comparable: true };
    case 'person':
      return { value: `u:${c.v}`, comparable: true };
    case 'page':
      return { value: `p:${c.v}`, comparable: true };
    case 'list':
      return { value: asSet(c.v.map((x) => ernationComputed(x).value)), comparable: true };
    case 'empty':
      return { value: null, comparable: true };
    case 'error':
      return { value: { err: c.code }, comparable: true };
    default:
      return { value: null, comparable: false };
  }
}

/**
 * Whether two canonical values are equal; dates within `dateTolMs` of each other count as equal (the
 * time-dependent pass uses 10 minutes). Lists compare in order (they are sets already where it matters).
 */
export function sameCanon(a: Canon, b: Canon, dateTolMs = 0): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => sameCanon(x, b[i]!, dateTolMs));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ao = a as Record<string, Canon>;
    const bo = b as Record<string, Canon>;
    if ('d' in ao && 'd' in bo) {
      const [as, ae] = ao.d as [number | string, number | string | null];
      const [bs, be] = bo.d as [number | string, number | string | null];
      const near = (x: number | string | null, y: number | string | null) => x === y || (typeof x === 'number' && typeof y === 'number' && Math.abs(x - y) <= dateTolMs);
      return near(as, bs) && near(ae, be);
    }
    const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
    for (const k of keys) if (!sameCanon(ao[k] ?? null, bo[k] ?? null, dateTolMs)) return false;
    return true;
  }
  return false;
}
