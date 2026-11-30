// Values for AI agents (MCP, Task 8): names instead of ids. Options by name, people by email,
// relations as page links, rich text as ErNation inline markdown, uploaded files as full links.
import { inlineToMarkdown, markdownToInline } from '../blocks/markdown-inline';
import type { InlineContent } from '../blocks/types';
import type { ConvertCtx } from './convert';
import type { DisplayCtx } from './display';
import { isObj } from './schema';
import { READ_ONLY_TYPES, type PropertyDef } from './types';
import { isUuid, normalizeValue, parseDateValue, type ValueResult } from './values';

export type AgentCtx = DisplayCtx & { origin: string };

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const pageLink = (origin: string, id: string) => `${origin}/p/${id}`;
const userEmail = (ctx: DisplayCtx, id: unknown) => (typeof id === 'string' ? (ctx.users.get(id)?.email ?? null) : null);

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
      return userEmail(ctx, c.v);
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
      return Array.isArray(value) ? inlineToMarkdown(value as InlineContent[]) : '';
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
      return strings(value).map((id) => userEmail(ctx, id)).filter((e): e is string => e !== null);
    case 'created_by':
    case 'last_edited_by':
      return userEmail(ctx, value);
    case 'files':
      return Array.isArray(value)
        ? value.filter(isObj).map((f) => ({ name: f.name, url: typeof f.url === 'string' && f.url.startsWith('/') ? ctx.origin + f.url : f.url }))
        : [];
    case 'checkbox':
      return value === true;
    case 'url':
    case 'email':
    case 'phone':
      return typeof value === 'string' ? value : null;
    case 'relation':
      return strings(value).map((id) => pageLink(ctx.origin, id));
    case 'place':
      return isObj(value) ? { name: value.name, address: value.address, lat: value.lat, lng: value.lng } : null;
    case 'unique_id':
      return Number.isInteger(value) ? (prop.config.prefix ? `${prop.config.prefix}-${value}` : value) : null;
    case 'created_time':
    case 'last_edited_time':
      return typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : null;
    case 'formula':
    case 'rollup':
      return empty ? null : computedAgent(value, ctx);
  }
}

const UUID_IN = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?(?:[?#].*)?$/i;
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
        const s = typeof x === 'string' ? x.trim().toLowerCase() : '';
        const u = ctx.users.find((u) => u.id === s || u.email.toLowerCase() === s);
        if (!u) throw new Unknown();
        return u.id;
      });
    case 'relation':
      return asList(input).map((x) => {
        const s = isObj(x) ? x.id : x;
        const m = typeof s === 'string' ? UUID_IN.exec(s.trim()) : null;
        const id = m?.[1]?.toLowerCase();
        if (!id || !isUuid(id)) throw new Unknown();
        return id;
      });
    case 'date':
      return typeof input === 'string' ? { start: input.trim(), end: null, tz: null } : input;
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
