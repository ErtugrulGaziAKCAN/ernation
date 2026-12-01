import { describe, expect, it } from 'vitest';
import type { DbRow, QueryGroup } from '../src/api';
import { dropTarget } from '../src/database/table/row-dnd';
import { flatten } from '../src/database/table/virtual-rows';

// Dragging a table row by its handle (Plan 5 Task 5): where it lands (after which row, in which
// group) for the place it is dropped on; a sorted view refuses (rows follow the sort there).

const row = (id: string, group?: string) =>
  ({
    id, title: id, icon: null, level: 'edit', position: id, parent_item: null, unique_id: null, created_at: 0, created_by: 'u', edited_at: 0, edited_by: 'u',
    props_edited_at: null, locked: false, values: {}, ...(group === undefined ? {} : { group }),
  }) as DbRow & { group?: string };

describe('dropTarget', () => {
  const plain = flatten({ rows: [row('a'), row('b'), row('c')], gap: null, total: 3 }, null, new Set());

  it('dropping in the upper half places before', () => {
    const drag = { id: 'c' };
    // Over b's upper half: c goes before b, so after a.
    expect(dropTarget(plain, 1, 10, 33, drag, { sorted: false })).toEqual({ after: 'a' });
    // Over a's upper half: first.
    expect(dropTarget(plain, 0, 5, 33, drag, { sorted: false })).toEqual({ after: null });
    // The lower half places after the row.
    expect(dropTarget(plain, 1, 20, 33, { id: 'a' }, { sorted: false })).toEqual({ after: 'b' });
    // On itself, or where it already is, nothing moves.
    expect(dropTarget(plain, 2, 20, 33, drag, { sorted: false })).toBeNull();
    expect(dropTarget(plain, 2, 5, 33, drag, { sorted: false })).toBeNull();
    expect(dropTarget(plain, 1, 20, 33, drag, { sorted: false })).toBeNull();
  });

  it('a sorted view refuses', () => {
    expect(dropTarget(plain, 1, 10, 33, { id: 'c' }, { sorted: true })).toBeNull();
  });

  it('dropping into another group returns the group change', () => {
    const groups: QueryGroup[] = [{ key: 'x', count: 2 }, { key: 'y', count: 1 }];
    const items = flatten({ rows: [row('a', 'x'), row('b', 'x'), row('c', 'y')], gap: null, total: 3 }, { groups }, new Set());
    // Items: [x] a b /x [y] c /y. Dragging a onto c's lower half: after c, into group y.
    const at = items.findIndex((i) => i.kind === 'row' && i.row.id === 'c');
    expect(dropTarget(items, at, 25, 33, { id: 'a', group: 'x' }, { sorted: false, group: 'durum' })).toEqual({ after: 'c', group: { property: 'durum', from: 'x', to: 'y' } });
    // Onto c's upper half: first of group y (after no row of y).
    expect(dropTarget(items, at, 5, 33, { id: 'a', group: 'x' }, { sorted: false, group: 'durum' })).toEqual({ after: null, group: { property: 'durum', from: 'x', to: 'y' } });
    // Onto the header of group y: first in it.
    const header = items.findIndex((i) => i.kind === 'group' && i.group.key === 'y');
    expect(dropTarget(items, header, 20, 40, { id: 'a', group: 'x' }, { sorted: false, group: 'durum' })).toEqual({ after: null, group: { property: 'durum', from: 'x', to: 'y' } });
    // Within its own group: the move names that group, from = to (re-review I2b).
    expect(dropTarget(items, 2, 25, 33, { id: 'a', group: 'x' }, { sorted: false, group: 'durum' })).toEqual({ after: 'b', group: { property: 'durum', from: 'x', to: 'x' } });
    expect(dropTarget(items, 1, 5, 33, { id: 'a', group: 'x' }, { sorted: false, group: 'durum' })).toBeNull();
  });

  it('a drop beside rows not loaded yet has no known neighbour: refused, never the top of the database (review I4)', () => {
    // After ⌘↓: r0, r1, a gap of 2,897 placeholders, then the last page r2899…r2901.
    const rows = [row('r0'), row('r1'), row('r2899'), row('r2900'), row('r2901')];
    const items = flatten({ rows, gap: { at: 2, size: 2897 }, total: 2902 }, null, new Set());
    const firstTail = items.findIndex((i) => i.kind === 'row' && i.row.id === 'r2899');
    expect(dropTarget(items, firstTail, 5, 33, { id: 'r2901' }, { sorted: false })).toBeNull();
    // Its lower half has a known neighbour: after r2899.
    expect(dropTarget(items, firstTail, 25, 33, { id: 'r2901' }, { sorted: false })).toEqual({ after: 'r2899' });
    // A placeholder itself takes no drop either.
    expect(dropTarget(items, 3, 10, 33, { id: 'r2901' }, { sorted: false })).toBeNull();
  });
});
