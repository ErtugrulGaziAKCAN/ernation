import type { PropertyDef, Schema } from '../database';

// The row page layout (Plan 5 Task 9, `databases.layout`): one per database, the same on every
// row page, like Notion's "Customize page". Up to MAX_PINNED properties sit in the page header
// under the title; the rest form sections (the properties in no section are the first, unnamed
// one, in schema order); each property shows always, only when it holds a value, or never (those
// fold under "{n} alan daha"); a relation shows as chips or as a table of its rows. The layout names
// only property ids, never a page: any reader of a row page may read it.

export type Visibility = 'show' | 'hide_empty' | 'hidden';
export type RelationDisplay = 'chips' | 'table';
export type LayoutSection = { id: string; name: string; properties: string[] };
export type RowLayout = {
  pinned: string[];
  sections: LayoutSection[];
  visibility: Record<string, Visibility>;
  relations: Record<string, RelationDisplay>;
};

/** Properties a row page's header holds at most (O). */
export const MAX_PINNED = 4;
export const MAX_SECTIONS = 20;
export const MAX_SECTION_NAME = 100;
const MAX_SECTION_ID = 64;

const VISIBILITIES: ReadonlySet<string> = new Set<Visibility>(['show', 'hide_empty', 'hidden']);
const DISPLAYS: ReadonlySet<string> = new Set<RelationDisplay>(['chips', 'table']);

export const emptyLayout = (): RowLayout => ({ pinned: [], sections: [], visibility: {}, relations: {} });

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * `input` as a layout of `schema`: unknown or deleted properties (and the title, the page's own)
 * leave every part; at most MAX_PINNED pinned; a pinned property is in no section and a property in
 * one section only (the first that names it); section ids are used once and names cut to
 * MAX_SECTION_NAME; `show` is the default and not stored; only a relation takes a relation display.
 * Anything that is not a layout reads as the empty one.
 */
export function normalizeLayout(schema: Schema, input: unknown): RowLayout {
  const out = emptyLayout();
  if (!isObj(input)) return out;
  const known = new Map(schema.properties.filter((p) => p.type !== 'title').map((p) => [p.id, p]));
  const placed = new Set<string>();
  for (const id of strings(input.pinned)) {
    if (out.pinned.length >= MAX_PINNED) break;
    if (!known.has(id) || placed.has(id)) continue;
    placed.add(id);
    out.pinned.push(id);
  }
  const sectionIds = new Set<string>();
  for (const s of Array.isArray(input.sections) ? input.sections : []) {
    if (out.sections.length >= MAX_SECTIONS) break;
    if (!isObj(s) || typeof s.id !== 'string' || s.id === '' || s.id.length > MAX_SECTION_ID || sectionIds.has(s.id)) continue;
    sectionIds.add(s.id);
    const props: string[] = [];
    for (const id of strings(s.properties)) {
      if (!known.has(id) || placed.has(id)) continue;
      placed.add(id);
      props.push(id);
    }
    out.sections.push({ id: s.id, name: typeof s.name === 'string' ? [...s.name].slice(0, MAX_SECTION_NAME).join('') : '', properties: props });
  }
  if (isObj(input.visibility)) {
    for (const [id, v] of Object.entries(input.visibility)) {
      if (known.has(id) && typeof v === 'string' && VISIBILITIES.has(v) && v !== 'show') out.visibility[id] = v as Visibility;
    }
  }
  if (isObj(input.relations)) {
    for (const [id, v] of Object.entries(input.relations)) {
      if (known.get(id)?.type === 'relation' && typeof v === 'string' && DISPLAYS.has(v) && v !== 'chips') out.relations[id] = v as RelationDisplay;
    }
  }
  return out;
}

const AUTO: ReadonlySet<string> = new Set(['created_time', 'created_by', 'last_edited_time', 'last_edited_by', 'unique_id']);

/**
 * Whether a row page shows `value` of `prop` as empty ("Boş"): nothing stored, an empty text, list
 * or place, an unchecked box, an empty or false computed result. A relation that holds rows the reader cannot
 * see (`{ hidden: n }`) is not empty. Automatic properties always hold a value.
 */
export function isEmptyLayoutValue(prop: PropertyDef, value: unknown): boolean {
  if (AUTO.has(prop.type)) return false;
  if (value === undefined || value === null || value === '' || value === false) return true;
  if (prop.type === 'formula' || prop.type === 'rollup') {
    const c = value as { t?: string; v?: unknown };
    if (!isObj(c)) return true;
    if (c.t === 'empty') return true;
    // A false result is empty, as an unchecked checkbox (review m6).
    if (c.t === 'boolean') return c.v === false;
    if (c.t === 'text') return c.v === '';
    if (c.t === 'list' || c.t === 'groups') return Array.isArray(c.v) && c.v.length === 0;
    return false;
  }
  if (prop.type === 'rich_text') {
    return Array.isArray(value) && value.every((x) => isObj(x) && typeof x.text === 'string' && x.text === '');
  }
  if (Array.isArray(value)) return value.length === 0;
  if (prop.type === 'place' && isObj(value)) return !value.name && !value.address;
  return false;
}

/**
 * A row page's properties under `layout` (normalized for `schema`): the pinned ones in their order,
 * the sections, each with its id (null for the first, unnamed one, which holds the properties in no section, in schema order; a
 * section with nothing to show is left out) and the hidden ones in schema order: those set to
 * `hidden`, and `hide_empty` ones whose value (`values`, by property id) is empty.
 */
export function layoutSections(
  schema: Schema,
  layout: RowLayout,
  values: Record<string, unknown>,
): { pinned: PropertyDef[]; sections: { id: string | null; name: string | null; properties: PropertyDef[] }[]; hidden: PropertyDef[] } {
  const byId = new Map(schema.properties.filter((p) => p.type !== 'title').map((p) => [p.id, p]));
  const hide = (p: PropertyDef) => {
    const v = layout.visibility[p.id];
    return v === 'hidden' || (v === 'hide_empty' && isEmptyLayoutValue(p, values[p.id]));
  };
  const hiddenIds = new Set([...byId.values()].filter(hide).map((p) => p.id));
  const shown = (ids: string[]) => ids.flatMap((id) => (byId.has(id) && !hiddenIds.has(id) ? [byId.get(id)!] : []));
  const placed = new Set([...layout.pinned, ...layout.sections.flatMap((s) => s.properties)]);
  const first = shown([...byId.keys()].filter((id) => !placed.has(id)));
  const sections = [
    { id: null as string | null, name: null as string | null, properties: first },
    ...layout.sections.map((s) => ({ id: s.id as string | null, name: s.name as string | null, properties: shown(s.properties) })),
  ].filter((s) => s.properties.length > 0);
  return { pinned: shown(layout.pinned), sections, hidden: [...byId.values()].filter((p) => hiddenIds.has(p.id)) };
}
