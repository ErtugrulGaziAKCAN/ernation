// Database views (F20) → Plan 5 FullViews. Views come from the REST views endpoint when preflight
// found it, else from the MCP inventory's view definitions; both are read into one view shape
// (NotionView below), then filters and sorts go through Plan 7's mappers and the whole view
// through Plan 5's normalizeView. Option ids in filters and group settings are mapped (F2).
//
// Neither source is verified against the live API yet (F20): NotionView is the shape this file
// expects the extract to cache, and fromMcpView reads the inventory's form of it. Task 7/12
// confirm both on the first extract.
import { createHash } from 'node:crypto';
import {
  cleanName,
  createTypeEnv,
  defaultView,
  fromNotionFilter,
  fromNotionSorts,
  normalizeView,
  STATUS_GROUP_NAMES,
  STATUS_GROUPS,
  VIEW_TYPES,
  type FType,
  type FullView,
  type GroupSettings,
  type PropertyDef,
  type Schema,
  type StatusGroupId,
} from '@ernation/shared';
import type { ReportKey } from '../report-keys';
import type { TransformCtx } from './context';

type GroupSpec = {
  property_id: string;
  /** Status only: by option (default) or by its three groups. */
  type?: 'option' | 'group';
  sort?: 'manual' | 'ascending' | 'descending';
  hide_empty?: boolean;
  /** In the view's column order: a group's value (an option id or name, a status group, a checkbox "true"/"false"; null = empty) and whether it is hidden. */
  groups?: { value: string | null; hidden?: boolean }[];
};

/** A view as the transforms read it (REST field names). Property and option references may be ids or names. */
export type NotionView = {
  object?: 'view';
  id: string;
  name: string;
  type: string;
  filter?: unknown;
  sorts?: unknown[];
  configuration?: {
    /** Every column in order. */
    properties?: { property_id: string; visible?: boolean; width?: number }[];
    group_by?: GroupSpec | null;
    sub_group_by?: GroupSpec | null;
    calendar_by?: { property_id: string } | null;
  };
};

/** Views ErNation lacks (phase 2): kept as a table with the same filter and sorts. */
const AS_TABLE: Record<string, ReportKey> = { timeline: 'view:timeline', map: 'view:map', feed: 'view:feed', dashboard: 'view:dashboard' };

const OPTION_TYPES: ReadonlySet<string> = new Set(['select', 'multi_select', 'status']);
/** Properties whose values and group keys are people (Notion user ids before the people map). */
const PERSON_TYPES: ReadonlySet<string> = new Set(['people', 'created_by', 'last_edited_by']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Stands in for a people filter's "me" through fromNotionFilter (ids only); never a real user id. */
const ME_STAND_IN = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

/** A mapped filter with the stand-in id put back as "me". */
function withMe(f: unknown): unknown {
  if (Array.isArray(f)) return f.map(withMe);
  if (!isObj(f)) return f === ME_STAND_IN ? 'me' : f;
  return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, withMe(v)]));
}

const SORTS: readonly string[] = ['manual', 'ascending', 'descending'];

/**
 * A grouping as the REST views endpoint really gives it (`{ type: <property type>, property_id,
 * group_by: 'option' | 'group', sort: { type }, hide_empty_groups }`) or in the shape above → the
 * shape above; null when it names no property.
 */
function readGroup(g: unknown): GroupSpec | null {
  if (!isObj(g) || typeof g.property_id !== 'string') return null;
  const by = g.group_by === 'option' || g.group_by === 'group' ? g.group_by : g.type === 'option' || g.type === 'group' ? g.type : undefined;
  const sort = typeof g.sort === 'string' ? g.sort : isObj(g.sort) ? g.sort.type : undefined;
  const hide = typeof g.hide_empty === 'boolean' ? g.hide_empty : typeof g.hide_empty_groups === 'boolean' ? g.hide_empty_groups : undefined;
  return {
    property_id: g.property_id,
    ...(by ? { type: by } : {}),
    ...(typeof sort === 'string' && SORTS.includes(sort) ? { sort: sort as GroupSpec['sort'] } : {}),
    ...(hide !== undefined ? { hide_empty: hide } : {}),
    ...(Array.isArray(g.groups) ? { groups: g.groups as GroupSpec['groups'] } : {}),
  };
}

function mcpGroup(v: unknown): GroupSpec | null {
  if (!isObj(v) || typeof v.property !== 'string') return null;
  return {
    property_id: v.property,
    ...(v.groupBy === 'group' || v.groupBy === 'option' ? { type: v.groupBy } : {}),
    ...(v.sort === 'manual' || v.sort === 'ascending' || v.sort === 'descending' ? { sort: v.sort } : {}),
    ...(typeof v.hideEmpty === 'boolean' ? { hide_empty: v.hideEmpty } : {}),
    ...(Array.isArray(v.groups) ? { groups: v.groups.filter(isObj).map((g) => ({ value: str(g.value), hidden: g.hidden === true })) } : {}),
  };
}

/**
 * A view definition from the MCP inventory (F20: `{ url: "view://<id>", name, type, filter, sorts,
 * displayProperties, hiddenProperties, widths, groupBy, subGroupBy, calendarBy }`, properties and
 * options by name) → the view shape the REST path reads; null when it names no id or type.
 */
export function fromMcpView(def: unknown): NotionView | null {
  if (!isObj(def)) return null;
  const id = str(def.id) ?? /^view:\/\/(.+)$/.exec(str(def.url) ?? '')?.[1] ?? null;
  const type = str(def.type);
  if (id === null || type === null) return null;
  const widths = isObj(def.widths) ? def.widths : {};
  const column = (visible: boolean) => (name: unknown) =>
    typeof name === 'string' ? [{ property_id: name, visible, ...(typeof widths[name] === 'number' ? { width: widths[name] as number } : {}) }] : [];
  const list = (v: unknown) => (Array.isArray(v) ? v : []);
  const properties = [...list(def.displayProperties).flatMap(column(true)), ...list(def.hiddenProperties).flatMap(column(false))];
  const calendar = str(def.calendarBy);
  return {
    object: 'view',
    id,
    name: str(def.name) ?? '',
    type,
    filter: def.filter ?? null,
    sorts: list(def.sorts),
    configuration: {
      ...(properties.length > 0 ? { properties } : {}),
      group_by: mcpGroup(def.groupBy),
      sub_group_by: mcpGroup(def.subGroupBy),
      ...(calendar !== null ? { calendar_by: { property_id: calendar } } : {}),
    },
  };
}

/** Resolves property and option references (ids or Notion names) against the ErNation schema. */
class Refs {
  private readonly byId: Map<string, PropertyDef>;
  /** By the id URL-decoded: REST views name properties decoded (`=XF:`), the schema keeps them encoded (`%3DXF%3A`). */
  private readonly byDecodedId: Map<string, PropertyDef>;
  /** Notion users the views named (filters, group keys). */
  readonly seenPeople = new Set<string>();
  /** Notion users named since the last clear that the people map does not have. */
  readonly unmapped = new Set<string>();
  constructor(
    private readonly schema: Schema,
    private readonly ctx: Pick<TransformCtx, 'options' | 'people'>,
  ) {
    this.byId = new Map(schema.properties.map((p) => [p.id, p]));
    this.byDecodedId = new Map(schema.properties.map((p) => [safeDecode(p.id), p]));
  }

  prop(ref: unknown): PropertyDef | null {
    if (typeof ref !== 'string') return null;
    const name = cleanName(ref);
    return this.byId.get(ref) ?? this.byDecodedId.get(safeDecode(ref)) ?? this.schema.properties.find((p) => p.name === name) ?? null;
  }

  /** An option of `prop` by Notion's id, ErNation's id or its (cleaned) name. */
  option(prop: PropertyDef, ref: string): { id: string; name: string } | null {
    if (prop.type !== 'select' && prop.type !== 'multi_select' && prop.type !== 'status') return null;
    const mapped = this.ctx.options.get(ref) ?? ref;
    const name = cleanName(ref);
    return prop.config.options.find((o) => o.id === mapped) ?? prop.config.options.find((o) => o.name === name) ?? null;
  }

  /** A filter with property references as ids and option values as option names (what fromNotionFilter reads). */
  filter(f: unknown): unknown {
    if (!isObj(f)) return f;
    for (const key of ['and', 'or']) if (Array.isArray(f[key])) return { [key]: (f[key] as unknown[]).map((x) => this.filter(x)) };
    if (!('property' in f)) return f;
    const prop = this.prop(f.property);
    if (!prop) return f;
    const out: Record<string, unknown> = { ...f, property: prop.id };
    const value = OPTION_TYPES.has(prop.type)
      ? (v: string) => this.option(prop, v)?.name ?? v
      : PERSON_TYPES.has(prop.type)
        ? (v: string) => this.person(v)
        : null;
    if (value) {
      for (const [k, body] of Object.entries(f)) {
        if (k === 'property' || !isObj(body)) continue;
        out[k] = Object.fromEntries(Object.entries(body).map(([cond, v]) => [cond, typeof v === 'string' ? value(v) : v]));
      }
    }
    return out;
  }

  /** A Notion user's ErNation id (as a people value holds it); an unmapped one as written (and noted). `user://<id>` is the MCP form. */
  person(ref: string): string {
    // Notion's "me" (the viewer) is ErNation's too: it names nobody to map. fromNotionFilter takes
    // ids only (the /v1 API's rule), so it rides as a stand-in id and comes back as "me" (withMe).
    if (ref === 'me') return ME_STAND_IN;
    const id = ref.replace(/^user:\/\//, '');
    this.seenPeople.add(id);
    const mapped = this.ctx.people.get(id);
    if (mapped !== undefined) return mapped;
    this.unmapped.add(id);
    return id;
  }

  /** A group's key: an option's ErNation id, a status group's id, a person's ErNation id, '' for the empty group, else the value as written. */
  groupKey(prop: PropertyDef, by: GroupSpec['type'], value: string | null): string {
    if (value === null) return '';
    if (PERSON_TYPES.has(prop.type)) return this.person(value);
    if (prop.type === 'status' && by === 'group') {
      if ((STATUS_GROUPS as readonly string[]).includes(value)) return value;
      const folded = value.toLowerCase().replace(/[\s-]+/g, '');
      return (Object.entries(STATUS_GROUP_NAMES) as [StatusGroupId, string][]).find(([, n]) => n.toLowerCase().replace(/[\s-]+/g, '') === folded)?.[0] ?? value;
    }
    return this.option(prop, value)?.id ?? this.ctx.options.get(value) ?? value;
  }

  group(raw: unknown): { group_by: { property: string; by?: 'group' } | null; settings: GroupSettings | undefined } {
    const spec = readGroup(raw);
    const prop = spec ? this.prop(spec.property_id) : null;
    if (!spec || !prop) return { group_by: null, settings: undefined };
    const by = prop.type === 'status' && spec.type === 'group' ? 'group' : undefined;
    const groups = spec.groups ?? [];
    const keys = groups.map((g) => this.groupKey(prop, by, g.value));
    return {
      group_by: { property: prop.id, ...(by ? { by } : {}) },
      settings: {
        hidden: keys.filter((_, i) => groups[i]!.hidden === true),
        hide_empty: spec.hide_empty ?? false,
        sort: spec.sort ?? 'manual',
        manual: keys,
        colored: true,
      },
    };
  }
}

/**
 * The Notion users views name only as bare ids (people, created_by and last_edited_by filter
 * values and group keys), as `{ object: 'user', id }` objects, so `referencedUsers` takes them
 * with the rest of the extract and every one of them gets a people record (P8-R64).
 */
export function viewUsers(views: object[] | null, source: 'rest' | 'mcp', schema: Schema): { object: 'user'; id: string }[] {
  const refs = new Refs(schema, { options: new Map(), people: new Map() });
  for (const raw of views ?? []) {
    const v = source === 'mcp' ? fromMcpView(raw) : isObj(raw) ? (raw as NotionView) : null;
    if (!v) continue;
    refs.filter(v.filter);
    refs.group(v.configuration?.group_by);
    refs.group(v.configuration?.sub_group_by);
  }
  return [...refs.seenPeople].map((id) => ({ object: 'user' as const, id }));
}

const readableGroup = (v: NotionView, refs: Refs) => {
  const g = readGroup(v.configuration?.group_by);
  return !!(g && refs.prop(g.property_id));
};

/** A deterministic view id for a database's default view (rerunning the transform gives the same record). */
function defaultViewId(owner: string): string {
  const h = createHash('sha1').update(`${owner}:default-view`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16]!, 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The input normalizeView reads for one view, or null when its filter or sorts do not read. */
function viewInput(v: NotionView, type: FullView['type'], schema: Schema, refs: Refs, asTable: boolean): Record<string, unknown> | null {
  let filter = null;
  if (v.filter !== undefined && v.filter !== null) {
    const r = fromNotionFilter(schema, refs.filter(v.filter));
    if (!r.ok) return null;
    filter = withMe(r.filter) as typeof r.filter;
  }
  const rawSorts = (v.sorts ?? []).map((s) => (isObj(s) && 'property' in s ? { ...s, property: refs.prop(s.property)?.id ?? s.property } : s));
  const sorts = fromNotionSorts(schema, rawSorts);
  if (!sorts.ok) return null;
  const c = v.configuration ?? {};
  const columns = (c.properties ?? []).flatMap((p) => {
    const prop = refs.prop(p.property_id);
    return prop ? [{ id: prop.id, visible: p.visible !== false, width: p.width }] : [];
  });
  const input: Record<string, unknown> = {
    id: v.id,
    name: v.name,
    type,
    filter,
    sorts: sorts.sorts,
    ...(columns.length > 0
      ? {
          order: columns.map((x) => x.id),
          hidden: columns.filter((x) => !x.visible).map((x) => x.id),
          widths: Object.fromEntries(columns.filter((x) => typeof x.width === 'number').map((x) => [x.id, x.width])),
        }
      : {}),
  };
  if (asTable) return input;
  const group = refs.group(c.group_by);
  const sub = refs.group(c.sub_group_by);
  if (group.group_by) Object.assign(input, { group_by: group.group_by, group_settings: group.settings });
  if (group.group_by && sub.group_by) Object.assign(input, { sub_group_by: sub.group_by, sub_group_settings: sub.settings });
  const cal = c.calendar_by ? refs.prop(c.calendar_by.property_id) : null;
  if (cal) input.calendar = { date_property: cal.id };
  return input;
}

/**
 * A database's views (`owner`: its id, or a linked view block's) → FullViews: table, board, list,
 * calendar, gallery and chart keep their type, filter, sorts, grouping (manual group order and
 * hidden groups, option ids mapped), columns, hidden properties and widths; a form is skipped
 * (`view:form`); a timeline, map, feed or dashboard becomes a table with the same filter and sorts
 * (`view:<type>`); a view that does not read is skipped (`view:unreadable` with its name and type).
 * `null` (no source had the views) → one default table view and one `view:unreadable`. At least
 * one view always comes back. A database in `inventory.templates` gets one `database:template`
 * and one `page:layout` report (parity §4.9). People in filters and group keys are mapped through
 * `ctx.people` (a person it lacks is reported `view:unreadable` with `<view>:people`; viewUsers
 * gives preflight every such id first). A board with no readable grouping or a calendar with no readable date property is
 * kept with defaults and reported `view:unreadable` (`<view>:group_by`, `<view>:calendar_by`).
 * `related`: the extract's schemas (database id → schema), so formulas that read other databases
 * are typed as the DO types them. Chart settings and gallery card settings are not carried yet:
 * the F20 confirmation decides their shape.
 */
export function transformViews(
  views: object[] | null,
  source: 'rest' | 'mcp',
  schema: Schema,
  ctx: TransformCtx,
  owner: string,
  related: ReadonlyMap<string, Schema> = new Map(),
): FullView[] {
  if (ctx.inventory?.templates.includes(owner)) {
    ctx.report.add({ kind: 'manual', object: owner, what: 'database:template' });
    ctx.report.add({ kind: 'manual', object: owner, what: 'page:layout' });
  }
  const fallback = () => defaultView('table', schema, { id: defaultViewId(owner), name: '' });
  if (views === null) {
    ctx.report.add({ kind: 'manual', object: owner, what: 'view:unreadable' });
    return [fallback()];
  }
  // Formulas typed with the schemas they read through relations, as the DO types them.
  const env = createTypeEnv(owner, new Map([...related, [owner, schema]]));
  const formulaTypes = new Map<string, FType>(schema.properties.filter((p) => p.type === 'formula').map((p) => [p.id, env.propType(owner, p)]));
  const refs = new Refs(schema, ctx);
  const out: FullView[] = [];
  for (const raw of views) {
    const v = source === 'mcp' ? fromMcpView(raw) : isObj(raw) && typeof raw.id === 'string' && typeof raw.type === 'string' ? (raw as NotionView) : null;
    const unreadable = () => {
      // One item per skipped view, by its id and type, never its name (review 13: verify counts them).
      const r = isObj(raw) ? (raw as Record<string, unknown>) : {};
      const id = str(r.id) ?? (typeof r.url === 'string' ? r.url.replace(/^view:\/\//, '') : '') ?? '';
      ctx.report.add({ kind: 'manual', object: owner, what: 'view:unreadable', detail: `${id || '?'}:skipped:${str(r.type) ?? '?'}` });
    };
    if (!v) {
      unreadable();
      continue;
    }
    if (v.type === 'form') {
      ctx.report.add({ kind: 'manual', object: owner, what: 'view:form', detail: v.id });
      continue;
    }
    refs.unmapped.clear();
    const asTable = Object.hasOwn(AS_TABLE, v.type);
    const type = asTable ? 'table' : (VIEW_TYPES as readonly string[]).includes(v.type) ? (v.type as FullView['type']) : null;
    const input = type === null ? null : viewInput(v, type, schema, refs, asTable);
    const r = input === null ? null : normalizeView(schema, input, formulaTypes);
    if (!r?.ok) {
      unreadable();
      continue;
    }
    if (asTable) ctx.report.add({ kind: 'unsupported', object: owner, what: AS_TABLE[v.type]!, detail: v.id });
    // Quick filters (the view's filter bar) have no ErNation place yet: named, not silently left out.
    const quick = (raw as { quick_filters?: unknown }).quick_filters;
    if (isObj(quick) ? Object.keys(quick).length > 0 : Array.isArray(quick) && quick.length > 0) {
      ctx.report.add({ kind: 'unsupported', object: owner, what: 'view:quick_filters', detail: v.id });
    }
    // A board without its grouping or a calendar without its date read as something the view
    // shape did not carry (F20): kept with defaults, and named so the user can set it again.
    if (type === 'board' && r.view.group_by === null && !readableGroup(v, refs)) ctx.report.add({ kind: 'manual', object: owner, what: 'view:unreadable', detail: `${v.id}:group_by` });
    if (type === 'calendar' && !(v.configuration?.calendar_by && refs.prop(v.configuration.calendar_by.property_id))) {
      ctx.report.add({ kind: 'manual', object: owner, what: 'view:unreadable', detail: `${v.id}:calendar_by` });
    }
    // A person the people map lacks keeps the Notion id, which matches nobody: named for the user.
    if (refs.unmapped.size > 0) ctx.report.add({ kind: 'manual', object: owner, what: 'view:unreadable', detail: `${v.id}:people` });
    out.push(r.view);
  }
  if (out.length === 0) out.push(fallback());
  return out;
}
