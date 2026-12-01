import {
  conditionsOf,
  hasHiddenValue,
  MAX_CONDITIONS,
  MAX_FILTER_DEPTH,
  MAX_FILTER_GROUPS,
  STATUS_GROUPS,
  validateQuery,
  type Condition,
  type ConditionName,
  type FType,
  type Filter,
  type FormulaTypes,
  type OptionColor,
  type PropertyDef,
  type Schema,
  type Sort,
} from '@ernation/shared';

// The filter model behind the filter menu, its chips and the advanced editor (Plan 5 Task 4).
// A filter is a condition or an and/or group; the menu edits it by path (child indexes from the
// root group). The root is always a group once edited (`{ and: [...] }`); three group levels at
// most, the root counted (parity "arayüzde 3 seviye iç içe"; the server's MAX_FILTER_DEPTH), so
// the model refuses a fourth and the menu disables its button. A rule whose value is not chosen
// yet stays in the reader's draft but is not sent (`completeFilter`): an empty value filters
// nothing, as in Notion. Formula rules use the formulas' result types as the server types them
// (db-store's `formulaTypesOf`). A masked value (`{ "$hidden": n }`, F6) is a value like any other: it
// goes back unchanged and the server restores that rule's own stored id (P5-R41, P5-R59).

export type Path = readonly number[];
export type Join = 'and' | 'or';
type Group = { and: Filter[] } | { or: Filter[] };
export type Chip = { kind: 'simple'; index: number; condition: Condition };
export type Chips = Chip[] | { kind: 'advanced'; rules: number };

export const isGroup = (f: Filter): f is Group => 'and' in f || 'or' in f;
export const joinOf = (g: Group): Join => ('or' in g ? 'or' : 'and');
export const itemsOf = (g: Group): Filter[] => ('or' in g ? g.or : g.and);
const group = (join: Join, items: Filter[]): Group => (join === 'or' ? { or: items } : { and: items });
/** The root as a group: nothing → an empty and, a bare condition → an and of it. */
const rootOf = (f: Filter | null): Group => (f === null ? { and: [] } : isGroup(f) ? f : { and: [f] });

/** The conditions a rule on `prop` may use (a formula by its result type, `formulaTypesOf`; unknown: every condition). */
export function conditionsFor(prop: PropertyDef, computedType?: FType): ConditionName[] {
  return [...conditionsOf(prop, computedType === undefined ? undefined : new Map([[prop.id, computedType]]))];
}

/** The values an option rule picks from: a status's groups (`group:<id>`) first, then the options. */
export function valueChoices(prop: PropertyDef): { id: string; name: string; color: OptionColor; group?: true }[] {
  if (prop.type !== 'select' && prop.type !== 'multi_select' && prop.type !== 'status') return [];
  const options = prop.config.options.map((o) => ({ id: o.id, name: o.name, color: o.color }));
  if (prop.type !== 'status') return options;
  return [...STATUS_GROUPS.map((g) => ({ id: `group:${g}`, name: g, color: 'default' as OptionColor, group: true as const })), ...options];
}

/** A new rule on `prop`: Notion's first condition for its type, no value yet (a checkbox: checked). */
export function newRule(prop: PropertyDef, computedType?: FType): Condition {
  const list = conditionsFor(prop, computedType);
  // Text-like properties start at "içerir", the rest at their first condition (eşittir, içerir).
  const condition = list.includes('starts_with') ? 'contains' : list[0]!;
  return prop.type === 'checkbox' ? { property: prop.id, condition: 'equals', value: true } : { property: prop.id, condition };
}

/** The chips of the toolbar's filter row: an and of plain conditions gives one per condition; any or or nested group, one advanced chip. */
export function chipsOf(f: Filter | null): Chips {
  if (f === null) return [];
  if (!isGroup(f)) return [{ kind: 'simple', index: 0, condition: f }];
  const items = itemsOf(f);
  if ('or' in f || items.some(isGroup)) return { kind: 'advanced', rules: ruleCount(f) };
  return items.map((c, index) => ({ kind: 'simple', index, condition: c as Condition }));
}

export function ruleCount(f: Filter | null): number {
  if (f === null) return 0;
  return isGroup(f) ? itemsOf(f).reduce((n, x) => n + ruleCount(x), 0) : 1;
}
function groupCount(f: Filter | null): number {
  if (f === null || !isGroup(f)) return 0;
  return 1 + itemsOf(f).reduce((n, x) => n + groupCount(x), 0);
}

/** Group levels, the root counted: a condition 0, `{ and: [c] }` 1, a group in it 2. */
export function depthOf(f: Filter | null): number {
  if (f === null || !isGroup(f)) return 0;
  return 1 + Math.max(0, ...itemsOf(f).map(depthOf));
}

export const nodeAt = (f: Filter | null, path: Path): Filter | undefined =>
  path.reduce<Filter | undefined>((node, i) => (node && isGroup(node) ? itemsOf(node)[i] : undefined), f === null ? undefined : rootOf(f));

/** `f` with the node at `path` replaced by what `change` makes of it (null removes it). */
function update(f: Filter | null, path: Path, change: (node: Filter) => Filter | null): Filter | null {
  const walk = (node: Filter, rest: Path): Filter | null => {
    if (rest.length === 0) return change(node);
    if (!isGroup(node)) return node;
    const items = itemsOf(node);
    const [i, ...tail] = rest;
    const child = items[i!];
    if (child === undefined) return node;
    const next = walk(child, tail);
    const list = next === null ? items.filter((_, j) => j !== i) : items.map((x, j) => (j === i ? next : x));
    return group(joinOf(node), list);
  };
  return walk(rootOf(f), path);
}

export const canAddRule = (f: Filter | null) => ruleCount(f) < MAX_CONDITIONS;
/** A new group inside the group at `path` stays within three levels and the group cap. */
export const canAddGroup = (f: Filter | null, path: Path) => path.length + 2 <= MAX_FILTER_DEPTH && groupCount(rootOf(f)) < MAX_FILTER_GROUPS && canAddRule(f);

/** `c` appended to the group at `path`; the same filter when the rule cap is reached. */
export function addRule(f: Filter | null, path: Path, c: Condition): Filter {
  if (!canAddRule(f)) return f!;
  return update(f, path, (g) => (isGroup(g) ? group(joinOf(g), [...itemsOf(g), c]) : g))!;
}

/** A new group holding `first` appended to the group at `path`; the same filter when that would be a fourth level. */
export function addGroup(f: Filter | null, path: Path, first: Condition): Filter {
  if (!canAddGroup(f, path)) return f!;
  return update(f, path, (g) => (isGroup(g) ? group(joinOf(g), [...itemsOf(g), { and: [first] }]) : g))!;
}

/** "Gruba dönüştür": the rule at `path` becomes a group of itself; the same filter past three levels. */
export function turnIntoGroup(f: Filter | null, path: Path): Filter {
  // The rule's group sits at level path.length; the new group would be one deeper.
  if (path.length + 1 > MAX_FILTER_DEPTH || groupCount(rootOf(f)) >= MAX_FILTER_GROUPS) return f!;
  return update(f, path, (node) => (isGroup(node) ? node : { and: [node] }))!;
}

/** The node at `path` removed; a group it leaves empty goes too, and an empty root is no filter. */
export function removeAt(f: Filter | null, path: Path): Filter | null {
  if (path.length === 0) return null;
  let out = update(f, path, () => null);
  // Drop the groups that became empty on the way up (never the root itself: an empty root is null).
  for (let up = path.length - 1; up > 0 && out; up--) {
    const parent = nodeAt(out, path.slice(0, up));
    if (parent && isGroup(parent) && itemsOf(parent).length === 0) out = update(out, path.slice(0, up), () => null);
    else break;
  }
  return out && isGroup(out) && itemsOf(out).length === 0 ? null : out;
}

/** The group at `path` joins its items with `join`; other groups keep theirs. */
export function setJoin(f: Filter | null, path: Path, join: Join): Filter {
  return update(f, path, (g) => (isGroup(g) ? group(join, itemsOf(g)) : g))!;
}

export function replaceAt(f: Filter | null, path: Path, node: Filter): Filter {
  return update(f, path, () => node)!;
}

/**
 * The filter a query sends: rules that do not check yet (a value still missing, or one that does not
 * fit a formula's result type `types`) left out, and the groups they empty; null when nothing is left.
 */
export function completeFilter(schema: Schema, f: Filter | null, types?: FormulaTypes): Filter | null {
  const ok = (c: Condition) => validateQuery(schema, { filter: c }, types).ok;
  const walk = (node: Filter): Filter | null => {
    if (!isGroup(node)) return ok(node) ? node : null;
    const items = itemsOf(node);
    const kept = items.map(walk);
    if (kept.every((x, i) => x === items[i])) return node;
    const list = kept.filter((x): x is Filter => x !== null);
    return list.length === 0 ? null : group(joinOf(node), list);
  };
  return f === null ? null : walk(f);
}

/** JSON equality, key order aside. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** The reader's draft for a filter and sorts: null when they are the saved view's (no draft, nothing to reset or save). */
export function unsavedDraft(saved: { filter: Filter | null; sorts: Sort[] }, filter: Filter | null, sorts: Sort[]): { filter: Filter | null; sorts: Sort[] } | null {
  return sameJson(saved.filter, filter) && sameJson(saved.sorts, sorts) ? null : { filter, sorts };
}

/** `list` with the item at `from` moved to `to`. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  const [item] = out.splice(from, 1);
  out.splice(to, 0, item!);
  return out;
}

/**
 * Whether a refused "Herkes için kaydet" is a stale draft (review N3): the server refuses a draft
 * whose masked values (`{ "$hidden": n }`) no longer match the stored view (the owner changed it,
 * or the reader can now see the page) with invalid_view {field: 'filter'}. The store sends only
 * completed rules, so a draft filter holding a masked value is the only way to that refusal.
 */
export function isStaleDraftRefusal(e: unknown, draft: { filter: Filter | null } | null): boolean {
  if (!e || typeof e !== 'object' || (e as { code?: unknown }).code !== 'invalid_view') return false;
  const params = (e as { params?: unknown }).params as { field?: unknown } | null | undefined;
  return params?.field === 'filter' && !!draft && hasHiddenValue(draft.filter);
}
