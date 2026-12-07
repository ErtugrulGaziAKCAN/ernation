import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DbRow } from '../src/api';
import type { PropertyDef } from '@ernation/shared';
import type { QueryGroup } from '../src/api';
import { CARD_MIN, cardRows, columnsFor, GALLERY_GAP, gridDrop, gridStep, PREVIEW_RATIO, sectionFirst } from '../src/database/gallery/gallery-layout';
import { moveKey } from '../src/database/table/row-dnd';
import { flatten } from '../src/database/table/virtual-rows';
import type { Item } from '../src/database/table/virtual-rows';

// The gallery's grid (Plan 5 Task 12): columns by card size, rows of cards (a group header on a
// row of its own) and where a dragged card lands.

const row = (id: string, path: string | null = 'g'): Item => ({
  kind: 'row',
  key: id,
  row: { id, title: id } as DbRow,
  index: 0,
  depth: 0,
  children: false,
  expanded: false,
  path,
});
const group = (key: string): Item => ({ kind: 'group', key: `g\u0003${key}`, group: { key, count: 7 }, level: 0, path: key, collapsed: false });

describe('columnsFor', () => {
  // The brief's formula with its least widths (180 / 260 / 320) gives 3 large cards at 1000 px
  // ((1000 + 16) / 336 = 3.02), not the 2 its example names; the formula and widths are kept and the
  // conflict is reported. Large gives 2 below 992 px (the e2e's 1280 px window: about 980 px).
  it('gives 3 medium, 5 small and 3 large columns at 1000 px, 2 large at 980 px, and 1 at 150 px', () => {
    expect(columnsFor(1000, 'medium')).toBe(3);
    expect(columnsFor(1000, 'small')).toBe(5);
    expect(columnsFor(1000, 'large')).toBe(3);
    expect(columnsFor(980, 'large')).toBe(2);
    expect(columnsFor(980, 'small')).toBe(5);
    expect(columnsFor(150, 'medium')).toBe(1);
    expect(columnsFor(150, 'small')).toBe(1);
  });
});

describe('columnsFor on a phone', () => {
  it('phone columns are 2 for small and 1 for medium and large', () => {
    expect(columnsFor(372, 'small', true)).toBe(2);
    expect(columnsFor(372, 'medium', true)).toBe(1);
    expect(columnsFor(372, 'large', true)).toBe(1);
    expect(columnsFor(700, 'small', true)).toBe(2);
  });
  it('desktop columns are unchanged', () => {
    expect(columnsFor(1000, 'medium', false)).toBe(3);
    expect(columnsFor(372, 'small')).toBe(columnsFor(372, 'small', false));
  });
});

describe('cardRows', () => {
  it('puts a group header on its own row and wraps 7 cards into 3 + 3 + 1', () => {
    const cards = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => row(id));
    const rows = cardRows([group('g'), ...cards], 3);
    expect(rows.map((r) => r.map((i) => (i.kind === 'row' ? i.row.id : i.kind)))).toEqual([['group'], ['a', 'b', 'c'], ['d', 'e', 'f'], ['g']]);
  });

  it('starts a new row at each group and gives a group end a row of its own', () => {
    const end = { kind: 'end', key: 'e\u0003x', group: { key: 'x', count: 1 }, level: 0, path: 'x' } as Item;
    const rows = cardRows([group('x'), row('a', 'x'), end, group('y'), row('b', 'y'), { kind: 'placeholder', key: 'p', index: null, path: 'y' }], 4);
    expect(rows.map((r) => r.map((i) => i.kind))).toEqual([['group'], ['row'], ['end'], ['group'], ['row', 'placeholder']]);
  });
});

describe('gridDrop', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  it('on the right half of the third card returns after = that card', () => {
    expect(gridDrop(ids, 3, { index: 2, offsetX: 150, width: 200 }, false)).toEqual({ after: 'c' });
  });
  it('on the left half places before the card: after the card before it, or before the first (P5-R81)', () => {
    expect(gridDrop(ids, 3, { index: 2, offsetX: 40, width: 200 }, false)).toEqual({ after: 'b' });
    // First in its section: before the section's first card, never "first of the database".
    expect(gridDrop(ids, 3, { index: 0, offsetX: 40, width: 200 }, false)).toEqual({ before: 'a' });
  });
  it('on a sorted view returns null', () => {
    expect(gridDrop(ids, 3, { index: 2, offsetX: 150, width: 200 }, true)).toBeNull();
  });
  it('leaves the dragged card out, and its own place moves nothing', () => {
    // "d" dragged before "a": before "a".
    expect(gridDrop(ids, 3, { index: 0, offsetX: 10, width: 200 }, false, 'd')).toEqual({ before: 'a' });
    // "a" onto the left half of "b" (it is first already): nothing.
    expect(gridDrop(ids, 3, { index: 1, offsetX: 10, width: 200 }, false, 'a')).toBeNull();
    // "b" dropped on the left half of "c" (right after "a", where it is): nothing.
    expect(gridDrop(ids, 3, { index: 2, offsetX: 10, width: 200 }, false, 'b')).toBeNull();
    expect(gridDrop(ids, 3, { index: 1, offsetX: 150, width: 200 }, false, 'b')).toBeNull();
    // The empty slots after the last card of the last row: after the last card.
    expect(gridDrop(ids, 3, { index: 5, offsetX: 10, width: 200 }, false, 'a')).toEqual({ after: 'e' });
  });
});

describe('gridStep', () => {
  const ids = ['a', 'b', 'c', 'd'];
  it('moves a card one place left or right; at an edge nothing', () => {
    expect(gridStep(ids, 'c', -1)).toEqual({ after: 'a' });
    expect(gridStep(ids, 'b', -1)).toEqual({ before: 'a' });
    expect(gridStep(ids, 'b', 1)).toEqual({ after: 'c' });
    expect(gridStep(ids, 'a', -1)).toBeNull();
    expect(gridStep(ids, 'd', 1)).toBeNull();
  });
});

describe('gallery sizes', () => {
  it('are the theme.css tokens', () => {
    const css = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8');
    const root = css.slice(css.indexOf(':root {'), css.indexOf('\n}', css.indexOf(':root {')));
    const token = (name: string) => Number(new RegExp(`--${name}:\\s*([\\d.]+)`).exec(root)?.[1]);
    expect(token('gallery-card-min-small')).toBe(CARD_MIN.small);
    expect(token('gallery-card-min-medium')).toBe(CARD_MIN.medium);
    expect(token('gallery-card-min-large')).toBe(CARD_MIN.large);
    expect(token('gallery-gap')).toBe(GALLERY_GAP);
    expect(token('gallery-preview-ratio')).toBe(PREVIEW_RATIO);
    expect(token('gallery-card-radius')).toBe(8);
  });
});

describe('sectionFirst (a drop on a section heading, P5-R81)', () => {
  const r = (id: string, group: string) => ({ id, title: id, values: {}, group }) as DbRow & { group: string };
  const groups = (list: [string, number][]): QueryGroup[] => list.map(([key, count]) => ({ key, count }));

  it('anchors before the first card a status group shows, and the move writes group:<id> keys', () => {
    const rows = [r('a', 'to_do'), r('b', 'complete'), r('c', 'complete')];
    const items = flatten({ rows, gap: null, total: 3 }, { groups: groups([['to_do', 1], ['complete', 2]]) }, new Set());
    expect(sectionFirst(items, 'complete', 'a', rows, 2)).toEqual({ before: 'b' });
    expect(sectionFirst(items, 'complete', 'b', rows, 2)).toBeNull();
    const status = { id: 'durum', name: 'Durum', type: 'status', config: { options: [], groups: [], default: null } } as unknown as PropertyDef;
    expect(moveKey(status, 'group', 'complete')).toBe('group:complete');
    expect(moveKey(status, 'group', '')).toBe('');
    expect(moveKey(status, 'option', 'st-1')).toBe('st-1');
  });

  it('a date group anchors on its first card too (no server-side date grouping)', () => {
    const rows = [r('a', 'today'), r('b', 'yesterday'), r('c', 'yesterday')];
    const items = flatten({ rows, gap: null, total: 3 }, { groups: groups([['today', 1], ['yesterday', 2]]) }, new Set());
    expect(sectionFirst(items, 'yesterday', 'c', rows, 2)).toEqual({ before: 'b' });
  });

  it('an empty relation group takes no anchor; unloaded first rows refuse; a collapsed section uses its first loaded entry', () => {
    const rows = [r('a', 'p1'), r('b', 'p2')];
    const items = flatten({ rows, gap: null, total: 5 }, { groups: groups([['p1', 1], ['', 0], ['p2', 1], ['p3', 3]]) }, new Set());
    expect(sectionFirst(items, '', 'a', rows, 0)).toEqual({});
    // p3 has three rows, none loaded: its first is unknown.
    expect(sectionFirst(items, 'p3', 'a', rows, 3)).toBeNull();
    const shut = flatten({ rows, gap: null, total: 5 }, { groups: groups([['p1', 1], ['', 0], ['p2', 1], ['p3', 3]]) }, new Set(['p2']));
    expect(sectionFirst(shut, 'p2', 'a', rows, 1)).toEqual({ before: 'b' });
  });
});
