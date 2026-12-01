import { describe, expect, it } from 'vitest';
import type { DbRow, QueryGroup } from '../src/api';
import { flatten, heightsOf, ROW_HEIGHT, windowOf, type Item } from '../src/database/table/virtual-rows';

// The table's virtual rows (Plan 5 Task 5, F4): the window of items drawn for a scroll position,
// over fixed 33 px rows or measured heights, and the flat list of group headers, rows, sub-items
// and not-yet-loaded placeholders the window walks.

const row = (id: string, over: Partial<DbRow & { group?: string; sub_group?: string }> = {}) =>
  ({
    id, title: id, icon: null, level: 'edit', position: id, parent_item: null, unique_id: null, created_at: 0, created_by: 'u', edited_at: 0, edited_by: 'u',
    props_edited_at: null, locked: false, values: {}, ...over,
  }) as DbRow & { group?: string; sub_group?: string };
const kinds = (items: Item[]) => items.map((i) => (i.kind === 'row' ? i.row.id : i.kind === 'group' ? `[${i.group.key}]` : i.kind === 'placeholder' ? '·' : `/${i.group.key}`));

describe('windowOf', () => {
  it('3,000 fixed rows at scrollTop 33,000 render items 990–1029 plus overscan', () => {
    // A 660 px viewport shows rows 1000–1019; 10 rows of overscan on each side.
    const w = windowOf({ heights: ROW_HEIGHT, count: 3000, scrollTop: 33_000, viewport: 660, overscan: 10 });
    expect(w).toEqual({ start: 990, end: 1030, offsetTop: 990 * 33, total: 3000 * 33 });
    // The ends clamp.
    expect(windowOf({ heights: 33, count: 3000, scrollTop: 0, viewport: 660, overscan: 10 })).toMatchObject({ start: 0, end: 30, offsetTop: 0 });
    expect(windowOf({ heights: 33, count: 3000, scrollTop: 10_000_000, viewport: 660, overscan: 10 })).toMatchObject({ end: 3000 });
    expect(windowOf({ heights: 33, count: 0, scrollTop: 0, viewport: 660, overscan: 10 })).toEqual({ start: 0, end: 0, offsetTop: 0, total: 0 });
  });

  it('measured heights shift the window', () => {
    const heights = new Float64Array(100).fill(33);
    // Rows 0–9 measured at 99 px (wrapped text): the first viewport holds fewer rows.
    for (let i = 0; i < 10; i++) heights[i] = 99;
    const w = windowOf({ heights, count: 100, scrollTop: 990, viewport: 330, overscan: 0 });
    // 990 px = rows 0–9; the viewport then shows rows 10–19.
    expect(w).toMatchObject({ start: 10, end: 20, offsetTop: 990 });
    const into = windowOf({ heights, count: 100, scrollTop: 150, viewport: 99, overscan: 1 });
    expect(into).toMatchObject({ start: 0, end: 4, offsetTop: 0 });
  });

  it('total height equals the sum of heights', () => {
    const heights = new Float64Array([33, 40, 99, 33, 66]);
    expect(windowOf({ heights, count: 5, scrollTop: 0, viewport: 1000, overscan: 10 }).total).toBe(271);
    // heightsOf: a fixed height unless some item differs; unmeasured rows count 33 px.
    const items = flatten({ rows: [row('a'), row('b')], gap: null, total: 3 }, null, new Set());
    expect(heightsOf(items, new Map())).toBe(ROW_HEIGHT);
    const measured = heightsOf(items, new Map([['a', 66]]));
    expect([...(measured as Float64Array)]).toEqual([66, 33, 33]);
  });
});

describe('flatten', () => {
  it('flatten puts group headers before their rows and hides collapsed groups’ rows', () => {
    const groups: QueryGroup[] = [
      { key: 'a', count: 2 },
      { key: 'b', count: 3 },
      { key: '', count: 1 },
    ];
    const rows = [row('r1', { group: 'a' }), row('r2', { group: 'a' }), row('r3', { group: 'b' })];
    const items = flatten({ rows, gap: null, total: 6 }, { groups }, new Set());
    // Each group: its header, its rows, a placeholder for each of its rows not loaded yet, its end (calculation, "Yeni").
    expect(kinds(items)).toEqual(['[a]', 'r1', 'r2', '/a', '[b]', 'r3', '·', '·', '/b', '[]', '·', '/']);
    const collapsed = flatten({ rows, gap: null, total: 6 }, { groups }, new Set(['b']));
    expect(kinds(collapsed)).toEqual(['[a]', 'r1', 'r2', '/a', '[b]', '[]', '·', '/']);
    expect(collapsed.find((i) => i.kind === 'group' && i.group.key === 'b')).toMatchObject({ collapsed: true });
  });

  it('rows carry their list index: a gap of unloaded rows counts (Task 3 review M3)', () => {
    const items = flatten({ rows: [row('r0'), row('r1'), row('r2900')], gap: { at: 2, size: 2898 }, total: 2901 }, null, new Set());
    expect(items).toHaveLength(2901);
    const rowsOnly = items.filter((i) => i.kind === 'row');
    expect(rowsOnly.map((i) => (i.kind === 'row' ? [i.row.id, i.index] : null))).toEqual([['r0', 0], ['r1', 1], ['r2900', 2900]]);
    expect(items[2]).toMatchObject({ kind: 'placeholder', index: 2 });
  });

  it('sub-items nest under their parent: collapsed by default, shown when expanded; flattened has no depth; off shows parents only', () => {
    const rows = [row('p'), row('c1', { parent_item: 'p' }), row('g1', { parent_item: 'c1' }), row('c2', { parent_item: 'p' }), row('q')];
    const entries = { rows, gap: null, total: 5 };
    const nested = flatten(entries, null, new Set(), { mode: 'nested', expanded: new Set() });
    expect(kinds(nested)).toEqual(['p', 'q']);
    expect(nested[0]).toMatchObject({ kind: 'row', depth: 0, children: true, expanded: false });
    const open = flatten(entries, null, new Set(), { mode: 'nested', expanded: new Set(['p']) });
    expect(open.map((i) => (i.kind === 'row' ? `${i.row.id}:${i.depth}` : ''))).toEqual(['p:0', 'c1:1', 'c2:1', 'q:0']);
    const flat = flatten(entries, null, new Set(), { mode: 'flattened', expanded: new Set() });
    expect(flat.map((i) => (i.kind === 'row' ? `${i.row.id}:${i.depth}` : ''))).toEqual(['p:0', 'c1:0', 'g1:0', 'c2:0', 'q:0']);
    expect(kinds(flatten(entries, null, new Set(), { mode: 'off', expanded: new Set() }))).toEqual(['p', 'q']);
  });

  it('one row in two groups gives two row items with distinct keys and no leftover placeholder (P5-R63)', () => {
    const groups: QueryGroup[] = [{ key: 'a', count: 1 }, { key: 'b', count: 1 }];
    const items = flatten({ rows: [row('x', { group: 'a' }), row('x', { group: 'b' })], gap: null, total: 2 }, { groups }, new Set());
    expect(kinds(items)).toEqual(['[a]', 'x', '/a', '[b]', 'x', '/b']);
    const keys = items.filter((i) => i.kind === 'row').map((i) => i.key);
    expect(new Set(keys).size).toBe(2);
  });
});
