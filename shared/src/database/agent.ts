// Values for AI agents (MCP, Task 8): names instead of ids. Options by name, people by email,
// relations as page links, rich text as ErNation inline markdown, uploaded files as full links,
// unique_id as Notion's `{ prefix, number }` (prefix null when the property has none).
import { inlineToMarkdown, markdownToInline } from '../blocks/markdown-inline';
import type { InlineContent } from '../blocks/types';
import { parseDatePoint, parseDateText, type ConvertCtx } from './convert';
import { zonedValue, type DisplayCtx } from './display';
import { foldCase, isObj } from './schema';
import { READ_ONLY_TYPES, type PropertyDef } from './types';
import { unseenHref } from '../notion/ids';
import { maskAgentInline } from '../notion/rich-text';
import { isTimeZone, isUuid, normalizeValue, parseDateValue, type ValueResult } from './values';

/**
 * `listable`: the people the reader may list (list-users' set). When given, only they read as
 * emails; anyone else reads as `{ id, name }` (P4-R65). Without it every known person reads as
 * an email.
 */
export type AgentCtx = DisplayCtx & {
  origin: string;
  listable?: ReadonlySet<string>;
  /**
   * Whether the reader sees page `id` (P7-R72): when given, a page mention or link of a rich text
   * value naming one they cannot see reads as an id-less placeholder (maskAgentInline), and a url
   * or file naming one is left out, as /v1 shows them. Hidden, template and missing pages alike.
   */
  visible?: (id: string) => boolean;
};

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const pageLink = (origin: string, id: string) => `${origin}/p/${id}`;
/** A person as an agent reads them: their email when the reader may list them, else `{ id, name }`. */
function person(ctx: AgentCtx, id: unknown): string | { id: string; name: string | null } | null {
  if (typeof id !== 'string') return null;
  const u = ctx.users.get(id);
  if (!ctx.listable) return u?.email ?? null;
  return ctx.listable.has(id) && u ? u.email : { id, name: u?.name ?? null };
}

function computedAgent(c: unknown, ctx: AgentCtx): unknown {
  if (!isObj(c)) return null;
  switch (c.t) {
    case 'number':
    case 'text':
    case 'boolean':
      return c.v;
    case 'date':
      return parseDateValue(c.v);
    case 'person':
      return person(ctx, c.v);
    case 'page':
      return typeof c.v === 'string' ? pageLink(ctx.origin, c.v) : null;
    case 'list':
      return Array.isArray(c.v) ? c.v.map((x) => computedAgent(x, ctx)) : [];
    case 'groups':
      return Array.isArray(c.v) ? c.v : [];
    case 'error':
      return { error: c.code };
    default:
      return null;
  }
}

/**
 * A value as an agent reads it. `value` is what displayText takes (the stored value, or the
 * page column / Computed for title, unique_id, timestamps, authors, formulas and rollups).
 */
export function toAgentValue(prop: PropertyDef, value: unknown, ctx: AgentCtx): unknown {
  const empty = value === null || value === undefined;
  switch (prop.type) {
    case 'title':
      return typeof value === 'string' ? value : '';
    case 'rich_text':
      if (!Array.isArray(value)) return '';
      return inlineToMarkdown(ctx.visible ? maskAgentInline(value as InlineContent[], ctx.visible, ctx.origin, ctx.locale) : (value as InlineContent[]));
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    case 'select':
    case 'status':
      return prop.config.options.find((o) => o.id === value)?.name ?? null;
    case 'multi_select':
      return strings(value).flatMap((id) => prop.config.options.filter((o) => o.id === id).map((o) => o.name));
    case 'date':
      return parseDateValue(value);
    case 'people':
      return strings(value).map((id) => person(ctx, id)).filter((e) => e !== null);
    case 'created_by':
    case 'last_edited_by':
      return person(ctx, value);
    case 'files':
      return Array.isArray(value)
        ? value
            .filter(isObj)
            .filter((f) => !(ctx.visible && typeof f.url === 'string' && unseenHref(f.url, ctx.origin, ctx.visible)))
            .map((f) => ({ name: f.name, url: typeof f.url === 'string' && f.url.startsWith('/') ? ctx.origin + f.url : f.url }))
        : [];
    case 'checkbox':
      return value === true;
    case 'url':
      return typeof value === 'string' && !(ctx.visible && unseenHref(value, ctx.origin, ctx.visible)) ? value : null;
    case 'email':
    case 'phone':
      return typeof value === 'string' ? value : null;
    case 'relation':
      return strings(value).map((id) => pageLink(ctx.origin, id));
    case 'place':
      return isObj(value) ? { name: value.name, address: value.address, lat: value.lat, lng: value.lng } : null;
    case 'unique_id':
      // Notion's API shape, with or without a prefix.
      return Number.isInteger(value) ? { prefix: prop.config.prefix, number: value } : null;
    case 'created_time':
    case 'last_edited_time':
      return typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : null;
    case 'formula':
    case 'rollup':
      return empty ? null : computedAgent(value, ctx);
  }
}

// A page id at the end of an id or link: dashed, or Notion's 32 hex digits (`…/Baslik-<32 hex>`).
const ID_AT_END = /(?:^|[^0-9a-f])([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})\/?(?:[?#].*)?$/i;

/** The page id an agent's id or link names, dashed and lower-case; null when none. */
export function pageIdOf(s: string): string | null {
  const hex = ID_AT_END.exec(s.trim())?.[1]?.replace(/-/g, '').toLowerCase();
  if (!hex || hex.length !== 32) return null;
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  return isUuid(id) ? id : null;
}

/**
 * An agent's date point, seconds dropped. A point with Z or an offset is an instant (P5-R75): it
 * is kept as its wall time in the value's own `tz` when the agent gave one, else in the
 * workspace's (`tz`), and the value carries that zone; never a zone-less UTC time.
 */
function agentDate(v: Record<string, unknown>, tz: string): Record<string, unknown> {
  const out = { ...v };
  // A zone this runtime does not know: left as written, so normalizeValue refuses it as before
  // (an offset is never stored as a silent UTC time, P5-R79).
  if (v.tz !== undefined && v.tz !== null && !isTimeZone(v.tz)) return out;
  const zone = typeof v.tz === 'string' && v.tz !== '' ? v.tz : tz;
  let zoned = false;
  for (const k of ['start', 'end'] as const) {
    if (typeof v[k] !== 'string') continue;
    const p = parseDatePoint((v[k] as string).trim(), zone);
    if (!p) continue; // left as written: normalizeValue refuses it
    out[k] = p.value;
    zoned ||= p.zoned;
  }
  if (zoned) out.tz = zonedValue(0, zone).tz;
  return out;
}
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : [v]);

class Unknown extends Error {}

/** An agent's input in the stored input shape normalizeValue takes. */
function storedShape(prop: PropertyDef, input: unknown, ctx: ConvertCtx & { origin?: string }): unknown {
  switch (prop.type) {
    case 'rich_text':
      return typeof input === 'string' ? markdownToInline(input) : input;
    case 'select':
      return typeof input === 'string' ? { name: input } : input;
    case 'multi_select':
      return asList(input).map((x) => (typeof x === 'string' ? { name: x } : x));
    case 'status': {
      if (typeof input !== 'string') return input;
      const name = input.trim();
      return prop.config.options.find((o) => o.name === name)?.id ?? input;
    }
    case 'people':
      return asList(input).map((x) => {
        // An email, an id, or `{ id, name }` as a person the reader may not list reads (P4-R65).
        const raw = isObj(x) ? x.id : x;
        const s = typeof raw === 'string' ? foldCase(raw.trim()) : '';
        const u = s === '' ? undefined : ctx.users.find((u) => u.id === s || foldCase(u.email) === s);
        if (!u) throw new Unknown();
        return u.id;
      });
    case 'relation':
      return asList(input).map((x) => {
        const s = isObj(x) ? x.id : x;
        const id = typeof s === 'string' ? pageIdOf(s) : null;
        if (!id) throw new Unknown();
        return id;
      });
    case 'date':
      if (typeof input === 'string') return parseDateText(input, ctx.tz) ?? input;
      return isObj(input) ? agentDate(input, ctx.tz ?? 'UTC') : input;
    case 'files': {
      const own = ctx.origin ? `${ctx.origin}/api/files/` : null;
      return Array.isArray(input)
        ? input.map((f) => (isObj(f) && own && typeof f.url === 'string' && f.url.startsWith(own) ? { ...f, url: f.url.slice(ctx.origin!.length) } : f))
        : input;
    }
    default:
      return input;
  }
}

/**
 * An agent's value → the stored value, checked as normalizeValue checks it. `ctx.origin`, when
 * given, turns links to this workspace's uploaded files back into their paths.
 */
export function fromAgentValue(prop: PropertyDef, input: unknown, ctx: ConvertCtx & { origin?: string }): ValueResult {
  const users = new Set(ctx.users.map((u) => u.id));
  const vctx = { newId: () => ctx.newId(), isUser: (id: string) => users.has(id) };
  if (READ_ONLY_TYPES.has(prop.type) || input === null || input === undefined) return normalizeValue(prop, input, vctx);
  let stored: unknown;
  try {
    stored = storedShape(prop, input, ctx);
  } catch (e) {
    if (e instanceof Unknown) return { ok: false, code: 'invalid_property_value', params: { property: prop.name } };
    throw e;
  }
  return normalizeValue(prop, stored, vctx);
}
