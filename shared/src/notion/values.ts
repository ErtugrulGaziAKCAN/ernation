// Property values in Notion's shape (a page object's `properties`, Plan 7 Task 2) and Notion
// values back to Plan 4's normalizeValue input. Dates keep their instant: a wall time in its zone
// reads with that zone's offset; an offset written back is stored as the same instant, in the
// given `time_zone` or in UTC, with that zone named (P5-R75). Lists of people and relations show
// at most 25 items with `has_more`; a related page the reader cannot see is left out and never
// counted, and a masked value (`{"$hidden": n}`) reads as an absent one (P7-R12/F5). A rich text
// written back keeps the stored references the writer cannot see (P7-R52, mergeHiddenRefs).
import { inlineText, zonedValue } from '../database/display';
import { isObj } from '../database/schema';
import { READ_ONLY_TYPES, type Computed, type DateValue, type PropertyDef } from '../database/types';
import type { FType } from '../database/result-types';
import { dateKind, isTimeZone, parseDateValue } from '../database/values';
import { instantOf, pointInstant } from '../database/dates';
import { isHiddenValue, rollupKind } from '../query/filter';
import type { InlineContent, Link } from '../blocks/types';
import { filePageOfHref, ownPathOf, unseenHref, uuidOf, workspaceHost } from './ids';
import { notionType, typeFromNotion } from './properties';
import {
  fromRichText,
  INACCESSIBLE_PAGE,
  MAX_TEXT_OBJECT_CHARS,
  mergeHiddenRefs,
  notionDate,
  toRichText,
  type NotionCtx,
  type NotionDate,
  type NotionUser,
} from './rich-text';
import { bad, Invalid, OWN_FILE } from './util';

/** Items of a relation or people value a page object shows inline (Notion's 25; the rest through property items). */
export const MAX_INLINE_REFS = 25;
const HOUR = 3_600_000;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const inlineOf = (v: unknown): InlineContent[] =>
  typeof v === 'string' ? (v === '' ? [] : [{ type: 'text', text: v, styles: {} }]) : Array.isArray(v) ? (v as InlineContent[]) : [];

/** A person as a page object names them: `name` only when the reader may list them (P4-R65). */
export function notionUser(id: string, ctx: NotionCtx): NotionUser {
  const name = ctx.userName?.(id) ?? null;
  return name === null ? { object: 'user', id } : { object: 'user', id, name };
}

/**
 * An uploaded file's address for a reader: absolute, valid for an hour (Notion's `file` object): the
 * signed one when the context has it (P7-R76); null when the server may give none (`signedFile` null).
 */
export function notionFile(url: string, ctx: NotionCtx): { url: string; expiry_time: string } | null {
  const signed = ctx.signedFile?.(url);
  if (signed) return signed;
  if (signed === null) return null;
  return { url: ctx.origin.replace(/\/+$/, '') + url, expiry_time: new Date(ctx.now + HOUR).toISOString() };
}

/** The `file` field of a Notion file object, or (no address can be given, P7-R89) null with its per-field error (P7-R113). */
export function notionFileField(url: string, ctx: NotionCtx): { file: { url: string; expiry_time: string } } | { file: null; ernation_error: 'file_urls_unavailable' } {
  const file = notionFile(url, ctx);
  return file ? { file } : { file: null, ernation_error: 'file_urls_unavailable' };
}

const dateOf = (v: unknown): NotionDate | null => {
  const d = parseDateValue(v);
  return d && notionDate(d.start, d.end, d.tz);
};

/** The first MAX_INLINE_REFS items and whether more are left. */
function inlineList<T>(items: T[]): { list: T[]; has_more: boolean } {
  return { list: items.slice(0, MAX_INLINE_REFS), has_more: items.length > MAX_INLINE_REFS };
}

type FormulaKind = 'string' | 'number' | 'boolean' | 'date';
/** Notion's formula result type for an ErNation one (a type, or a result's tag): string for anything but a number, a boolean or a date. */
function formulaKind(t: FType | Computed['t']): FormulaKind {
  return t === 'number' ? 'number' : t === 'boolean' ? 'boolean' : t === 'date' ? 'date' : 'string';
}

/** A formula or rollup item as text (a list result joined by ", "): a page is its address, or the inaccessible label. */
function computedString(c: Computed, ctx: NotionCtx): string | null {
  switch (c.t) {
    case 'number':
      return String(c.v);
    case 'text':
      return c.v;
    case 'boolean':
      return c.v ? 'true' : 'false';
    case 'date':
      return dateOf(c.v)?.start ?? null;
    case 'person':
      return ctx.userName?.(c.v) ?? null;
    case 'page':
      return ctx.visible(c.v) ? `${ctx.origin.replace(/\/+$/, '')}/p/${c.v}` : INACCESSIBLE_PAGE[ctx.lang];
    case 'list': {
      const parts = c.v.map((x) => computedString(x, ctx)).filter((x): x is string => x !== null && x !== '');
      return parts.join(', ');
    }
    default:
      return null;
  }
}

function formulaValue(declared: FType | undefined, c: Computed | null, ctx: NotionCtx): Record<string, unknown> {
  const valid = c && c.t !== 'error' && c.t !== 'empty' ? c : null;
  // An error (restricted included) is null of the declared type (the type env's, else string).
  const kind = declared !== undefined ? formulaKind(declared) : valid ? formulaKind(valid.t) : 'string';
  if (!valid) return { type: kind, [kind]: null };
  switch (kind) {
    case 'number':
      return { type: 'number', number: valid.t === 'number' && Number.isFinite(valid.v) ? valid.v : null };
    case 'boolean':
      return { type: 'boolean', boolean: valid.t === 'boolean' ? valid.v : null };
    case 'date':
      return { type: 'date', date: valid.t === 'date' ? dateOf(valid.v) : null };
    default:
      return { type: 'string', string: computedString(valid, ctx) };
  }
}

/**
 * The property a rollup reads on the related rows (its relation in `ctx.schema`, the related
 * database's schema through `ctx.schemaOf`); null when masked or not at hand.
 */
function rollupTarget(prop: Extract<PropertyDef, { type: 'rollup' }>, ctx: NotionCtx): PropertyDef | null {
  const relation = ctx.schema?.properties.find((p) => p.id === prop.config.relation);
  const db = relation?.type === 'relation' ? (relation.config.target as string | null) : null;
  const target = prop.config.target as string | null;
  if (db === null || target === null) return null;
  return ctx.schemaOf?.(db)?.properties.find((p) => p.id === target) ?? null;
}

const optionByName = (prop: PropertyDef, name: string) => {
  const o = (prop.config as { options: { id: string; name: string; color: string }[] }).options.find((x) => x.name === name);
  return o ? { id: o.id, name: o.name, color: o.color } : null;
};

/**
 * One value of a rollup's related rows as Notion's array item, typed by the target property as
 * Notion types it (`{ type: 'title', title }`, `{ type: 'select', select }`, `{ type: 'unique_id',
 * unique_id }`…). The rollup's result holds one item per value (lists flattened), so a related
 * row's multi-select or people come as one item each. A place or files target (its names only)
 * reads as rich text; a value that does not fit its target falls back to its own kind.
 */
function typedItem(target: PropertyDef, c: Computed, ctx: NotionCtx): Record<string, unknown>[] | null {
  const k = notionType(target.type);
  const item = (v: unknown) => [{ type: k, [k]: v }];
  switch (target.type) {
    case 'title':
    case 'rich_text':
      return c.t === 'text' ? item(toRichText(c.s ?? inlineOf(c.v), ctx)) : null;
    case 'url':
      if (c.t !== 'text') return null;
      return unseenHref(c.v, ctx.origin, ctx.visible) ? [] : item(c.v);
    case 'email':
    case 'phone':
      return c.t === 'text' ? item(c.v) : null;
    case 'select':
    case 'status':
      return c.t === 'text' ? item(optionByName(target, c.v)) : null;
    case 'multi_select': {
      const o = c.t === 'text' ? optionByName(target, c.v) : null;
      return c.t === 'text' ? item(o ? [o] : []) : null;
    }
    case 'unique_id':
      return c.t === 'number' ? item({ prefix: target.config.prefix, number: c.v }) : null;
    case 'created_time':
    case 'last_edited_time': {
      const ms = c.t === 'date' ? pointInstant(c.v.start, c.v.tz) : null;
      return ms === null ? null : item(new Date(ms).toISOString());
    }
    case 'created_by':
    case 'last_edited_by':
      return c.t === 'person' ? item(notionUser(c.v, ctx)) : null;
    case 'formula':
      return item(formulaValue(undefined, c, ctx));
    default:
      return null; // number, checkbox, date, people, relation: their own kind is Notion's
  }
}

/** A rollup list item as Notion's array item (a property value without id); `target` types it when known. */
function rollupItem(c: Computed, ctx: NotionCtx, target: PropertyDef | null): Record<string, unknown>[] {
  if (c.t === 'list') return c.v.flatMap((x) => rollupItem(x, ctx, target));
  const typed = target && typedItem(target, c, ctx);
  if (typed) return typed;
  switch (c.t) {
    case 'number':
      return Number.isFinite(c.v) ? [{ type: 'number', number: c.v }] : [];
    case 'text':
      return [{ type: 'rich_text', rich_text: toRichText(c.s ?? inlineOf(c.v), ctx) }];
    case 'boolean':
      return [{ type: 'checkbox', checkbox: c.v }];
    case 'date': {
      const d = dateOf(c.v);
      return d ? [{ type: 'date', date: d }] : [];
    }
    case 'person':
      return [{ type: 'people', people: [notionUser(c.v, ctx)] }];
    case 'page':
      return ctx.visible(c.v) ? [{ type: 'relation', relation: [{ id: c.v }] }] : [];
    default:
      return [];
  }
}

function rollupValue(prop: Extract<PropertyDef, { type: 'rollup' }>, c: Computed | null, ctx: NotionCtx): Record<string, unknown> {
  const fn = prop.config.function;
  const valid = c && c.t !== 'error' && c.t !== 'empty' ? c : null;
  switch (rollupKind(prop)) {
    case 'list':
      return { type: 'array', array: valid ? rollupItem(valid, ctx, rollupTarget(prop, ctx)) : [], function: fn };
    case 'date':
      return { type: 'date', date: valid?.t === 'date' ? dateOf(valid.v) : null, function: fn };
    case 'groups':
      // Per-group counts have no Notion shape.
      return { type: 'unsupported', unsupported: {}, function: fn };
    default:
      return { type: 'number', number: valid?.t === 'number' && Number.isFinite(valid.v) ? valid.v : null, function: fn };
  }
}

/**
 * A property value as a page object holds it: `{ id, type, [type]: value }` (relation and people
 * with `has_more`). `value` is the stored value, or for title, unique_id, the timestamps and their
 * authors the page column, and for formulas and rollups the computed result.
 */
export function toNotionValue(prop: PropertyDef, value: unknown, ctx: NotionCtx): Record<string, unknown> {
  const type = notionType(prop.type);
  const out = (v: unknown, extra: Record<string, unknown> = {}) => ({ id: prop.id, type, [type]: v, ...extra });
  const v = isHiddenValue(value) ? null : value;
  switch (prop.type) {
    case 'title':
    case 'rich_text':
      return out(toRichText(inlineOf(v), ctx));
    case 'number':
      return out(typeof v === 'number' && Number.isFinite(v) ? v : null);
    case 'select':
    case 'status': {
      const o = prop.config.options.find((x) => x.id === v);
      return out(o ? { id: o.id, name: o.name, color: o.color } : null);
    }
    case 'multi_select':
      return out(strings(v).flatMap((id) => prop.config.options.filter((o) => o.id === id).map((o) => ({ id: o.id, name: o.name, color: o.color }))));
    case 'date':
      return out(dateOf(v));
    case 'people': {
      const { list, has_more } = inlineList(strings(v));
      return out(list.map((id) => notionUser(id, ctx)), { has_more });
    }
    case 'relation': {
      const { list, has_more } = inlineList(strings(v).filter((id) => ctx.visible(id)));
      return out(list.map((id) => ({ id })), { has_more });
    }
    case 'files':
      // A file whose address names a page or row the reader cannot see is left out (never counted).
      return out(
        (Array.isArray(v) ? v : []).flatMap((f) => {
          if (!isObj(f) || typeof f.name !== 'string' || typeof f.url !== 'string' || unseenHref(f.url, ctx.origin, ctx.visible)) return [];
          return [OWN_FILE.test(f.url) ? { name: f.name, type: 'file', ...notionFileField(f.url, ctx) } : { name: f.name, type: 'external', external: { url: f.url } }];
        }),
      );
    case 'checkbox':
      return out(v === true);
    case 'url':
      // An address of a page or row the reader cannot see reads as no address, as it is refused on write.
      return out(typeof v === 'string' && v !== '' && !unseenHref(v, ctx.origin, ctx.visible) ? v : null);
    case 'email':
    case 'phone':
      return out(typeof v === 'string' && v !== '' ? v : null);
    case 'place':
      return out(isObj(v) ? { name: v.name ?? '', address: v.address ?? '', lat: v.lat ?? null, lon: v.lng ?? null } : null);
    case 'unique_id':
      return out({ prefix: prop.config.prefix, number: Number.isInteger(v) ? v : null });
    case 'created_time':
    case 'last_edited_time':
      return out(typeof v === 'number' && Number.isFinite(v) ? new Date(v).toISOString() : null);
    case 'created_by':
    case 'last_edited_by':
      return out(typeof v === 'string' && v !== '' ? { object: 'user', id: v } : null);
    case 'formula':
      return out(formulaValue(ctx.formulaTypes?.get(prop.id), isObj(v) ? (v as Computed) : null, ctx));
    case 'rollup':
      return out(rollupValue(prop, isObj(v) ? (v as Computed) : null, ctx));
  }
}

export type NotionValueResult =
  | { ok: true; value: unknown }
  | { ok: false; code: 'invalid_property_value' | 'property_read_only' | 'text_too_long' | 'hidden_reference_changed'; params?: Record<string, string | number> };

/**
 * What a write knows besides the input: the value it replaces (`stored`, null for none) and
 * whether the writer sees page `id` (`visible`), so a rich text keeps the references the writer
 * cannot see and adds none (P7-R52). A rich text write without them is refused (fail closed).
 * `origin`: this workspace's address, which `/p/` links are its pages, and so a link read back
 * absolute (`${origin}/p/…`, `${origin}/api/files/…`) is stored as its path again.
 */
export type NotionWriteCtx = { stored: unknown; visible(id: string): boolean; origin: string };

class TooLong extends Error {}
class HiddenChanged extends Error {}

/**
 * A Notion date point → a stored point: a day, or a time without a zone as its floating wall
 * minute; an instant (Z or an offset) as its wall minute in `zone`. Stored points hold minutes:
 * seconds are dropped.
 */
function point(s: unknown, zone: string): { value: string; zoned: boolean } {
  if (typeof s !== 'string') return bad();
  const local = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(s)?.[1] ?? s;
  if (dateKind(local)) return { value: local, zoned: false };
  const ms = instantOf(s);
  return ms === null ? bad() : { value: zonedValue(ms, zone).start, zoned: true };
}

function dateInput(v: unknown): DateValue | null {
  if (v === null) return null;
  if (!isObj(v)) return bad();
  const tz = v.time_zone ?? null;
  if (tz !== null && !isTimeZone(tz)) bad();
  const zone = (tz as string | null) ?? 'UTC';
  const start = point(v.start, zone);
  const end = v.end === undefined || v.end === null ? null : point(v.end, zone);
  const timed = start.value.includes('T');
  // A time written with an offset is an instant: it names its zone (UTC unless time_zone says otherwise, P5-R75).
  const value = { start: start.value, end: end?.value ?? null, tz: timed ? (tz !== null || start.zoned || end?.zoned ? zone : null) : null };
  return parseDateValue(value) ?? bad();
}

/** A link to a page or file of this workspace, however spelled (reads give it absolute) → its path, as the editor stores it. */
function ownPath(i: InlineContent, origin: string): InlineContent {
  const path = i.type === 'link' ? ownPathOf(i.href, origin) : null;
  return path === null ? i : ({ ...(i as Link), href: path } satisfies Link);
}

/** A write's context, checked: the writer's view and a real workspace origin; refused (fail closed) without them. */
function writerView(ctx: Partial<NotionWriteCtx>): { visible(id: string): boolean; origin: string } | null {
  return typeof ctx.visible === 'function' && typeof ctx.origin === 'string' && workspaceHost(ctx.origin) !== null ? { visible: ctx.visible, origin: ctx.origin } : null;
}

/**
 * An address a url or files value stores: one of a page or file of this workspace (however
 * spelled) must name a page the writer sees, as rich text must (P7-R52). Unseen and unknown pages
 * are refused alike, with rich text's code, `hidden_reference_changed` (P7-R87: one code for hidden
 * references on /v1); without the writer's view the value is refused as malformed (fail closed).
 */
function seenAddress(href: string, ctx: Partial<NotionWriteCtx>): void {
  const view = writerView(ctx) ?? bad();
  if (unseenHref(href, view.origin, view.visible)) throw new HiddenChanged();
}

/** A title's rich text as text: placeholders and references read as their text. */
function titleInput(v: unknown): InlineContent[] {
  const r = fromRichText(v);
  if (!r.ok) {
    if (r.code === 'text_too_long') throw new TooLong();
    return bad();
  }
  return r.inline.map((i) => (i.type === 'hidden' ? i.text : i));
}

/** Rich text over the stored value: hidden references merged back (P7-R52), own links made paths again. */
function richTextInput(v: unknown, ctx: NotionWriteCtx, stored: unknown): InlineContent[] {
  const r = fromRichText(v);
  if (!r.ok) {
    if (r.code === 'text_too_long') throw new TooLong();
    return bad();
  }
  // Fail closed: without the writer's view (a real origin included) nothing stored is known.
  const view = writerView(ctx);
  if (view === null || ctx.stored === undefined) throw new HiddenChanged();
  const merged = mergeHiddenRefs(stored, r.inline, view);
  if (!merged.ok) throw new HiddenChanged();
  return merged.inline.map((i) => ownPath(i, view.origin));
}

/** `[{ id }]` (or bare ids) → lower-case dashed ids. */
const refs = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => uuidOf(isObj(x) ? x.id : x) ?? bad()) : bad());

/** A select item: an option by id (it must exist) or by name (normalizeValue finds or creates it). */
function optionRef(prop: PropertyDef & { config: { options: { id: string }[] } }, v: unknown): unknown {
  if (!isObj(v)) return bad();
  if (typeof v.id === 'string' && v.id !== '') return prop.config.options.some((o) => o.id === v.id) ? v.id : bad();
  if (typeof v.name !== 'string') return bad();
  return v.color === undefined ? { name: v.name } : { name: v.name, color: v.color };
}

function fileInput(f: unknown, ctx: Partial<NotionWriteCtx>): unknown {
  if (!isObj(f) || typeof f.name !== 'string') return bad();
  const type = f.type ?? (['external', 'file_upload', 'file'] as const).find((k) => f[k] !== undefined);
  switch (type) {
    case 'external': {
      if (!isObj(f.external) || typeof f.external.url !== 'string') return bad();
      seenAddress(f.external.url, ctx);
      // An uploaded file of this workspace given by its address is stored by its path.
      const own = filePageOfHref(f.external.url, ctx.origin!) !== null ? ownPathOf(f.external.url, ctx.origin!) : null;
      return { name: f.name, url: own ?? f.external.url };
    }
    case 'file_upload':
      // Resolved to its stored file by the upload route (Task 7) before normalizeValue.
      return isObj(f.file_upload) && typeof f.file_upload.id === 'string' ? { name: f.name, file_upload: f.file_upload.id } : bad();
    case 'file': {
      // A file read back as written: an uploaded file of this workspace (of a page the writer sees), by its path.
      if (!isObj(f.file) || typeof f.file.url !== 'string') return bad();
      seenAddress(f.file.url, ctx);
      const path = filePageOfHref(f.file.url, ctx.origin!) === null ? null : ownPathOf(f.file.url, ctx.origin!);
      return path !== null && OWN_FILE.test(path) ? { name: f.name, url: path } : bad();
    }
    default:
      return bad();
  }
}

function valueInput(prop: PropertyDef, v: unknown, ctx: Partial<NotionWriteCtx>): unknown {
  switch (prop.type) {
    case 'title':
      // A title is plain text: it never holds a reference (a mention is kept as its text).
      return inlineText(titleInput(v));
    case 'rich_text':
      return richTextInput(v, ctx as NotionWriteCtx, ctx.stored ?? null);
    case 'number':
      return v === null || (typeof v === 'number' && Number.isFinite(v)) ? v : bad();
    case 'select':
      return v === null ? null : optionRef(prop, v);
    case 'multi_select':
      return Array.isArray(v) ? v.map((x) => optionRef(prop, x)) : bad();
    case 'status': {
      if (v === null) return null;
      if (!isObj(v)) return bad();
      const o = prop.config.options.find((x) => (typeof v.id === 'string' && v.id !== '' ? x.id === v.id : x.name === v.name));
      return o ? o.id : bad();
    }
    case 'date':
      return dateInput(v);
    case 'people':
    case 'relation':
      return v === null ? null : refs(v);
    case 'files':
      return Array.isArray(v) ? v.map((f) => fileInput(f, ctx)) : bad();
    case 'checkbox':
      return typeof v === 'boolean' ? v : bad();
    case 'url':
      if (typeof v === 'string' && v.trim() !== '') seenAddress(v, ctx);
      return v === null || typeof v === 'string' ? v : bad();
    case 'email':
    case 'phone':
      return v === null || typeof v === 'string' ? v : bad();
    case 'place':
      if (v === null) return null;
      if (!isObj(v)) return bad();
      return { name: v.name ?? '', address: v.address ?? '', lat: v.lat ?? null, lng: v.lon ?? null };
    default:
      return bad();
  }
}

/**
 * A Notion property value (`{ <type>: value }`, as a page create or update sends it) → the input
 * normalizeValue takes: options by name or id, dates as stored points, people and relations as
 * ids, files as `{ name, url }` or `{ name, file_upload }`, title as text, rich text with the
 * stored hidden references merged back (`ctx`). Computed and page-column types are
 * `property_read_only`; a text object over 2,000 characters is `text_too_long`; a hidden
 * reference removed, moved or altered is `hidden_reference_changed` (409, P7-R52).
 */
export function fromNotionValue(prop: PropertyDef, input: unknown, ctx: Partial<NotionWriteCtx> = {}): NotionValueResult {
  if (READ_ONLY_TYPES.has(prop.type)) return { ok: false, code: 'property_read_only', params: { property: prop.name } };
  try {
    if (!isObj(input)) return bad();
    const key = notionType(prop.type);
    const raw = input[key] !== undefined ? input[key] : prop.type === 'phone' ? input.phone : undefined;
    if (raw === undefined || (typeof input.type === 'string' && typeFromNotion(input.type) !== prop.type)) return bad();
    return { ok: true, value: valueInput(prop, raw, ctx) };
  } catch (e) {
    if (e instanceof TooLong) return { ok: false, code: 'text_too_long', params: { max: MAX_TEXT_OBJECT_CHARS } };
    if (e instanceof HiddenChanged) return { ok: false, code: 'hidden_reference_changed', params: { property: prop.name } };
    if (e instanceof Invalid) return { ok: false, code: 'invalid_property_value', params: { property: prop.name } };
    throw e;
  }
}
