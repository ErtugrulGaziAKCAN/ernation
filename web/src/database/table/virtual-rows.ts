import type { SubItemDisplay } from '@ernation/shared';
import type { DbRow, QueryGroup } from '../../api';

// The table's virtual rows (Plan 5 Task 5, F4): only the items near the scroll position are drawn.
// Every row of the view is an item of one flat list (`flatten`): group headers and group ends (the
// group's calculations and "Yeni"), rows (sub-items under their parent) and placeholders for the
// rows not loaded yet, so the scrollbar reflects the whole view. Items are 33 px (wrap off) or
// measured (wrap on: a ResizeObserver reports each drawn row; an unmeasured one counts 33 px).
// `windowOf` gives the items to draw for a scroll position, with 10 items of overscan.

/** A row (wrap off), and a placeholder, in px (theme.css --db-row-height). */
export const ROW_HEIGHT = 33;
/** A group header (theme.css --db-group-height). */
export const GROUP_HEIGHT = 40;
/** Items drawn above and below the viewport. */
export const OVERSCAN = 10;
/** The next page loads when the window's end is this many items from the first row not loaded. */
export const LOAD_AHEAD = 20;

/** A row as the view's query answers it (its group keys on a grouped view). */
export type ListRow = DbRow & { group?: string; sub_group?: string; context?: true };
/** The rows the store holds: `gap.size` rows not loaded sit before `rows[gap.at]`; `total` rows in all. */
export type Entries = { rows: readonly ListRow[]; gap: { at: number; size: number } | null; total: number };
/** A grouped view's groups (their counts, from the server) and, with a sub-group, its sub-groups. */
export type FlatGroups = { groups: readonly QueryGroup[]; subGroups?: readonly QueryGroup[] };
/** Sub-items: how they show and which parents are open (nested). */
export type SubItems = { mode: SubItemDisplay; expanded: ReadonlySet<string> };

export type Item =
  | {
      kind: 'row';
      key: string;
      row: ListRow;
      /** Its index in the store's list (a gap counted): what `setWindow` reports (F4, Task 3 review M3). */
      index: number;
      /** Nesting under its parent (sub-items, nested). */
      depth: number;
      /** It has sub-items in the list, and whether they show. */
      children: boolean;
      expanded: boolean;
      /** The group (and `group\u0000sub`) path it is drawn in. */
      path: string | null;
    }
  | { kind: 'placeholder'; key: string; index: number | null; path: string | null }
  | { kind: 'group'; key: string; group: QueryGroup; level: 0 | 1; path: string; collapsed: boolean }
  | { kind: 'end'; key: string; group: QueryGroup; level: 0 | 1; path: string };

/** The key of a sub-group under its group (collapsed state, items). */
export const subPath = (group: string, sub: string) => `${group}\u0000${sub}`;

/** `rows` with their sub-items placed as `sub` says: depth, children, and the rows a closed parent hides. */
function treeItems(rows: { row: ListRow; index: number }[], path: string | null, sub: SubItems | undefined): Item[] {
  const ids = new Set(rows.map((r) => r.row.id));
  const parentOf = (r: ListRow) => (r.parent_item !== null && ids.has(r.parent_item) && r.parent_item !== r.id ? r.parent_item : null);
  const withKids = new Set(rows.flatMap((r) => parentOf(r.row) ?? []));
  const mode = sub?.mode ?? 'flattened';
  const depth = new Map<string, number>();
  /** Rows hidden under a closed parent (or every sub-item with `off`). */
  const hidden = new Set<string>();
  const out: Item[] = [];
  for (const { row, index } of rows) {
    const parent = parentOf(row);
    const d = parent === null ? 0 : (depth.get(parent) ?? 0) + 1;
    depth.set(row.id, d);
    if (parent !== null && (mode === 'off' || (mode === 'nested' && (hidden.has(parent) || !sub!.expanded.has(parent))))) {
      hidden.add(row.id);
      continue;
    }
    const nested = mode === 'nested';
    out.push({
      kind: 'row',
      key: path === null ? row.id : `${path}\u0001${row.id}`,
      row,
      index,
      depth: nested ? d : 0,
      children: nested && withKids.has(row.id),
      expanded: nested && withKids.has(row.id) && sub!.expanded.has(row.id),
      path,
    });
  }
  return out;
}

const unloadedItems = (n: number, path: string | null, first: number | null): Item[] =>
  Array.from({ length: Math.max(0, n) }, (_, k) => ({ kind: 'placeholder' as const, key: `${path ?? ''}\u0002${first === null ? k : first + k}`, index: first === null ? null : first + k, path }));

/**
 * The table's items. Ungrouped: the rows in list order, the gap's and the end's unloaded rows as
 * placeholders. Grouped: each group's header, then (unless collapsed) its sub-groups or its rows,
 * a placeholder for each of its rows not loaded yet (its count from the server minus the rows
 * held), and its end; a sub-group the same inside its group.
 */
export function flatten(entries: Entries, groups: FlatGroups | null, collapsed: ReadonlySet<string>, sub?: SubItems, opts: { placeholders?: boolean } = {}): Item[] {
  const { rows, gap } = entries;
  // With a load limit the rows not loaded are no items: "Daha fazla yükle" loads them.
  const holes = opts.placeholders !== false;
  const total = holes ? entries.total : rows.length + (gap?.size ?? 0);
  const placeholders = (n: number, path: string | null, first: number | null) => (holes ? unloadedItems(n, path, first) : []);
  const indexed = rows.map((row, i) => ({ row, index: gap && i >= gap.at ? i + gap.size : i }));
  if (!groups) {
    const head = gap ? indexed.slice(0, gap.at) : indexed;
    const tail = gap ? indexed.slice(gap.at) : [];
    const held = rows.length + (gap?.size ?? 0);
    return [
      ...treeItems(head, null, sub),
      ...(gap ? unloadedItems(gap.size, null, gap.at) : []),
      ...treeItems(tail, null, sub),
      ...placeholders(total - held, null, held),
    ];
  }
  const byGroup = new Map<string, { row: ListRow; index: number }[]>();
  for (const r of indexed) {
    const k = r.row.group ?? '';
    const list = byGroup.get(k);
    if (list) list.push(r);
    else byGroup.set(k, [r]);
  }
  const out: Item[] = [];
  for (const g of groups.groups) {
    const path = g.key;
    const shut = collapsed.has(path);
    out.push({ kind: 'group', key: `g\u0003${path}`, group: g, level: 0, path, collapsed: shut });
    if (shut) continue;
    const mine = byGroup.get(g.key) ?? [];
    if (groups.subGroups) {
      const cells = new Map((g.cells ?? []).map((c) => [c.key, c]));
      for (const s of groups.subGroups) {
        const inSub = mine.filter((r) => (r.row.sub_group ?? '') === s.key);
        const cell = cells.get(s.key);
        if (!cell && inSub.length === 0) continue;
        const sp = subPath(g.key, s.key);
        const sg: QueryGroup = { key: s.key, value: s.value, count: cell?.count ?? inSub.length, ...(cell?.calculations ? { calculations: cell.calculations } : {}) };
        const subShut = collapsed.has(sp);
        out.push({ kind: 'group', key: `g\u0003${sp}`, group: sg, level: 1, path: sp, collapsed: subShut });
        if (subShut) continue;
        out.push(...treeItems(inSub, sp, sub), ...placeholders(sg.count - inSub.length, sp, null));
        out.push({ kind: 'end', key: `e\u0003${sp}`, group: sg, level: 1, path: sp });
      }
    } else {
      out.push(...treeItems(mine, path, sub), ...placeholders(g.count - mine.length, path, null));
    }
    out.push({ kind: 'end', key: `e\u0003${path}`, group: g, level: 0, path });
  }
  return out;
}

/** The height of an item that is not a row (rows: measured, else ROW_HEIGHT). `end`: the group's calculation row and, with `canAdd`, its "Yeni". */
export function itemHeight(item: Item, canAdd: boolean): number {
  if (item.kind === 'group') return GROUP_HEIGHT;
  if (item.kind === 'end') return ROW_HEIGHT * (canAdd ? 2 : 1);
  return ROW_HEIGHT;
}

/**
 * The items' heights for `windowOf`: one row height (`row`, else ROW_HEIGHT) when every item is a
 * row or placeholder and none was measured (wrap off, no groups), else one height per item: the
 * measured ones (`measured`, by item key), the rest by their kind.
 */
export function heightsOf(items: readonly Item[], measured: ReadonlyMap<string, number>, opts: { canAdd?: boolean; row?: number } = {}): Float64Array | number {
  const row = opts.row ?? ROW_HEIGHT;
  const uniform = measured.size === 0 && items.every((i) => i.kind === 'row' || i.kind === 'placeholder');
  if (uniform) return row;
  const out = new Float64Array(items.length);
  items.forEach((item, i) => {
    out[i] = measured.get(item.key) ?? (item.kind === 'row' || item.kind === 'placeholder' ? row : itemHeight(item, !!opts.canAdd));
  });
  return out;
}

/** Prefix sums of measured heights, built once per heights array (they are rebuilt only when the heights change). */
const prefixes = new WeakMap<Float64Array, Float64Array>();
function prefixOf(heights: Float64Array): Float64Array {
  let p = prefixes.get(heights);
  if (!p) {
    p = new Float64Array(heights.length + 1);
    for (let i = 0; i < heights.length; i++) p[i + 1] = p[i]! + heights[i]!;
    prefixes.set(heights, p);
  }
  return p;
}

/** The first index whose item ends below `y` (binary search over the prefix sums). */
function indexAt(prefix: Float64Array, count: number, y: number): number {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (prefix[mid + 1]! <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The items to draw: `start` (inclusive) to `end` (exclusive) cover the viewport at `scrollTop`
 * (px from the list's top) and `overscan` items on each side; `offsetTop` is where `start` begins,
 * `total` the list's whole height.
 */
export function windowOf(input: { heights: Float64Array | number; count: number; scrollTop: number; viewport: number; overscan: number }): {
  start: number;
  end: number;
  offsetTop: number;
  total: number;
} {
  const { heights, count, overscan } = input;
  if (count <= 0) return { start: 0, end: 0, offsetTop: 0, total: 0 };
  const top = Math.max(0, input.scrollTop);
  const bottom = top + Math.max(0, input.viewport);
  if (typeof heights === 'number') {
    const total = heights * count;
    const first = Math.min(count - 1, Math.floor(top / heights));
    const last = Math.min(count, Math.ceil(bottom / heights));
    const start = Math.max(0, first - overscan);
    const end = Math.min(count, Math.max(last, first + 1) + overscan);
    return { start, end, offsetTop: start * heights, total };
  }
  const prefix = prefixOf(heights);
  const total = prefix[count]!;
  const first = Math.min(count - 1, indexAt(prefix, count, top));
  const last = Math.min(count, indexAt(prefix, count, bottom - 0.5) + 1);
  const start = Math.max(0, first - overscan);
  const end = Math.min(count, Math.max(last, first + 1) + overscan);
  return { start, end, offsetTop: prefix[start]!, total };
}

/**
 * What the window asks the store to load: 'more' (the next page) when a placeholder right after the
 * rows held from the start lies within LOAD_AHEAD items of it, 'end' (the last page alone,
 * `jumpToEnd`) when that placeholder is on the last page past the rows held, `{ at }` (one page read
 * at that list index, `loadAt`) for any other placeholder near the window (a scrollbar dragged to
 * the middle reads there, never every page before it), nothing with a load limit ("Daha fazla
 * yükle" loads) or when no row is left to load. With stale rows held (after a notice), the end is
 * read by offset, and a grouped table's placeholder reads its own group's entries ({ group }, by the
 * group's cursor), rather than settling every stale row first: one notice stays within F4 (Task 5
 * review I1, re-review I1b).
 */
export function loadAction(
  items: readonly Item[],
  start: number,
  end: number,
  s: { limited: boolean; hasMore: boolean; unloaded: number; busy: boolean; gap: boolean; total: number; held: number; stale: number; pageSize: number; gapAt?: number },
): 'more' | 'end' | { group: string } | { at: number } | null {
  if (s.limited || !s.hasMore || s.unloaded === 0 || s.busy) return null;
  let near: Item | null = null;
  for (let i = Math.max(0, start - LOAD_AHEAD); i < Math.min(items.length, end + LOAD_AHEAD); i++) {
    if (items[i]!.kind === 'placeholder') {
      near = items[i]!;
      break;
    }
  }
  if (!near || near.kind !== 'placeholder') return null;
  // A grouped table's placeholder has no list index: with stale rows held, its group's own entries
  // past those held, never a next page that settles every stale row (F4; Task 5 re-review I1b).
  if (near.index === null && s.stale > 0 && near.path !== null) return { group: near.path.split('\u0000')[0]! };
  if (near.index === null) return 'more';
  const atEnd = !s.gap && near.index >= s.total - s.pageSize && (near.index > s.held + LOAD_AHEAD || (s.stale > 0 && near.index >= s.held));
  if (atEnd) return 'end';
  // The first row not held after the rows held from the start: the next page.
  const next = s.gap ? (s.gapAt ?? near.index) : s.held;
  return near.index === next ? 'more' : { at: near.index };
}
