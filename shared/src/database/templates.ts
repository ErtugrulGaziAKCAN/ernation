// Database templates (Plan 6 Task 8, parity §2.15): a template is a row page of its database whose
// values may hold tokens that take their value when the template is used. A people cell may name
// TEMPLATE_ME ("Ben": the person who uses the template); a date cell's `start` (and `end`) may be
// TEMPLATE_TODAY ("Bugün": that person's day) or TEMPLATE_NOW ("Şimdi": that minute, with their zone).
// Tokens are stored only in templates: `normalizeTemplateValue` takes them, `normalizeValue`
// (every row write) never does, and `resolveTemplateValues` turns them into ordinary values.
import { dayKey, todayIn, wallOfInstant } from './dates';
import { utcMinute } from './display';
import { isObj } from './schema';
import { READ_ONLY_TYPES } from './types';
import type { PropertyDef, Schema } from './types';
import { normalizeValue, type ValueCtx, type ValueResult } from './values';

/** A people value's token: the person who uses the template. */
export const TEMPLATE_ME = '@me';
/** A date value's `start`/`end` token: the day the template is used, in the user's zone. */
export const TEMPLATE_TODAY = '@today';
/** A date value's `start`/`end` token: the minute the template is used, with the user's zone. */
export const TEMPLATE_NOW = '@now';
/** Templates a database holds at most (O). */
export const TEMPLATE_MAX = 100;
/** Pages a template's sub-page tree holds at most (O; F12). */
export const TEMPLATE_MAX_SUBPAGES = 50;

const DATE_TOKENS: ReadonlySet<unknown> = new Set([TEMPLATE_TODAY, TEMPLATE_NOW]);
const TOKENS: ReadonlySet<unknown> = new Set([TEMPLATE_ME, TEMPLATE_TODAY, TEMPLATE_NOW]);

/** Whether `input` names a token anywhere a value could (a token string, a list holding one, a date's start or end). */
function namesToken(input: unknown): boolean {
  if (TOKENS.has(input)) return true;
  if (Array.isArray(input)) return input.some((x) => TOKENS.has(x));
  return isObj(input) && (TOKENS.has(input.start) || TOKENS.has(input.end));
}

const invalid = (prop: PropertyDef): ValueResult => ({ ok: false, code: 'invalid_property_value', params: { property: prop.name } });

/**
 * A value written to a template's property: `normalizeValue`, and besides it TEMPLATE_ME in a
 * people list and TEMPLATE_TODAY / TEMPLATE_NOW as a date's `start` (its `end` null or the same
 * token). A token anywhere else → invalid_property_value.
 */
export function normalizeTemplateValue(prop: PropertyDef, input: unknown, ctx: ValueCtx): ValueResult {
  if (!namesToken(input)) return normalizeValue(prop, input, ctx);
  if (prop.type === 'people' && Array.isArray(input)) {
    // A one-person cell keeps the last one written, as normalizeValue does.
    const list = prop.config.limit === 1 ? input.slice(-1) : input;
    const others = list.filter((x) => x !== TEMPLATE_ME);
    if (others.some((x) => TOKENS.has(x))) return invalid(prop);
    const rest = others.length ? normalizeValue(prop, others, ctx) : ({ ok: true, value: null } as const);
    if (!rest.ok) return rest;
    const kept = Array.isArray(rest.value) ? (rest.value as string[]) : [];
    return { ok: true, value: list.includes(TEMPLATE_ME) ? [TEMPLATE_ME, ...kept] : kept.length ? kept : null };
  }
  if (prop.type === 'date' && isObj(input) && DATE_TOKENS.has(input.start)) {
    const end = input.end ?? null;
    if (end !== null && end !== input.start) return invalid(prop);
    return { ok: true, value: { start: input.start, end, tz: null } };
  }
  return invalid(prop);
}

/** `YYYY-MM-DDTHH:mm` of instant `now` on the wall clock of `tz`. */
const minuteIn = (now: number, tz: string) => utcMinute(wallOfInstant(now, tz));

/**
 * A template's values as a row made from it starts with (`values` is the template's stored
 * `props`): TEMPLATE_ME becomes `ctx.me` (once), TEMPLATE_TODAY the day of `ctx.now` in `ctx.tz`,
 * TEMPLATE_NOW its minute there with `tz`. Every other value is kept as it is.
 */
export function resolveTemplateValues(schema: Schema, values: Record<string, unknown>, ctx: { me: string; now: number; tz: string }): Record<string, unknown> {
  const out: Record<string, unknown> = { ...values };
  for (const p of schema.properties) {
    const v = values[p.id];
    if (p.type === 'people' && Array.isArray(v) && v.includes(TEMPLATE_ME)) {
      out[p.id] = [...new Set(v.map((x) => (x === TEMPLATE_ME ? ctx.me : x)))];
    } else if (p.type === 'date' && isObj(v) && DATE_TOKENS.has(v.start)) {
      const now = v.start === TEMPLATE_NOW;
      const at = now ? minuteIn(ctx.now, ctx.tz) : dayKey(todayIn(ctx.now, ctx.tz));
      out[p.id] = { start: at, end: v.end === v.start ? at : null, tz: now ? ctx.tz : null };
    }
  }
  return out;
}

/** Whether a stored template value holds a token (the template page shows it as "Ben", "Bugün" or "Şimdi"). */
export function isTemplateToken(v: unknown): boolean {
  return TOKENS.has(v);
}


const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A used template's values (tokens resolved) as a row may hold them under the current schema
 * (P6-R65 I2): each stored property's value goes through `normalizeValue` for the property as it is
 * now, and one that fails is left out, so a template made stale by a type change or a restore never
 * writes a wrong-typed value or an unknown option into a row (the template keeps what it holds).
 * A multi-select keeps the options that still exist. People keep any well-formed id (a preset is
 * kept as a duplicate keeps it); relations are cut to visible rows by the writer. Keys of no
 * stored property (deleted ones, computed and automatic types, the title) are left out.
 */
export function usableTemplateValues(schema: Schema, values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const ctx: ValueCtx = { newId: () => '', isUser: (id) => UUID.test(id) };
  for (const p of schema.properties) {
    if (p.type === 'title' || READ_ONLY_TYPES.has(p.type) || !Object.hasOwn(values, p.id)) continue;
    let v = values[p.id];
    if (p.type === 'multi_select' && Array.isArray(v)) {
      const known = new Set(p.config.options.map((o) => o.id));
      v = v.filter((id) => typeof id === 'string' && known.has(id));
      if ((v as unknown[]).length === 0) continue;
    }
    // A stored option is its id: never a new option here (an id the schema lacks fails).
    if (typeof v === 'object' && v !== null && !Array.isArray(v) && (p.type === 'select' || p.type === 'multi_select')) continue;
    const r = normalizeValue(p, v, ctx);
    if (r.ok && r.value !== null && r.value !== undefined && !r.newOptions) out[p.id] = r.value;
  }
  return out;
}
