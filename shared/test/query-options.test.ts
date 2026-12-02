import { describe, expect, it } from 'vitest';
import { runQuery, validateQuery, type QueryCtx, type QueryRow } from '../src/query';
import type { Schema } from '../src/database';

// One rule for option values (Plan 4 Task 5 fix round, I3): an option id the schema no longer
// defines (a removed option) reads as empty, in filters and in groups alike.

const schema: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'renk', name: 'Renk', type: 'select', config: { options: [{ id: 'mavi', name: 'Mavi', color: 'blue' }] } },
    { id: 'etiket', name: 'Etiket', type: 'multi_select', config: { options: [{ id: 'a', name: 'A', color: 'default' }] } },
  ],
  sub_items: null,
};
const row = (id: string, values: Record<string, unknown>): QueryRow => ({
  id, title: id, position: id, created_at: 1, created_by: 'u', edited_at: 1, edited_by: 'u', unique_num: null, values, computed: {}, parent_item: null,
});
const rows = [row('r1', { renk: 'mavi', etiket: ['a'] }), row('r2', { renk: 'silinmis', etiket: ['silinmis'] }), row('r3', {})];
const ctx: QueryCtx = { now: 0, tz: 'UTC', week_start: 'monday', locale: 'tr', me: 'u', users: new Map(), titles: new Map() };
const run = (q: unknown) => {
  const v = validateQuery(schema, q);
  if (!v.ok) throw new Error(JSON.stringify(v));
  return runQuery(schema, rows, v.query, ctx);
};

describe('an option id the schema does not define', () => {
  it('matches is_empty and never equals or contains, for select and multi_select', () => {
    expect(run({ filter: { property: 'renk', condition: 'is_empty' } }).entries.map((e) => e.row.id)).toEqual(['r2', 'r3']);
    expect(run({ filter: { property: 'renk', condition: 'is_not_empty' } }).entries.map((e) => e.row.id)).toEqual(['r1']);
    expect(run({ filter: { property: 'etiket', condition: 'is_empty' } }).entries.map((e) => e.row.id)).toEqual(['r2', 'r3']);
    expect(run({ filter: { property: 'etiket', condition: 'contains', value: 'silinmis' } }).entries).toEqual([]);
  });

  it('falls in the empty group, as the filter reads it', () => {
    const r = run({ group_by: { property: 'renk' } });
    expect(r.entries.map((e) => [e.row.id, e.group])).toEqual([['r1', 'mavi'], ['r2', ''], ['r3', '']]);
    const m = run({ group_by: { property: 'etiket' } });
    expect(m.entries.filter((e) => e.group === '').map((e) => e.row.id)).toEqual(['r2', 'r3']);
  });
});

describe('the option set of a property', () => {
  it('follows a new options array on the same property object', () => {
    const p = structuredClone(schema.properties[1]!) as Schema['properties'][number] & { type: 'select' };
    const one: Schema = { properties: [schema.properties[0]!, p], sub_items: null };
    const ids = (s: Schema) => {
      const v = validateQuery(s, { filter: { property: 'renk', condition: 'is_not_empty' } });
      if (!v.ok) throw new Error('refused');
      return runQuery(s, rows, v.query, ctx).entries.map((e) => e.row.id);
    };
    expect(ids(one)).toEqual(['r1']);
    p.config = { options: [{ id: 'silinmis', name: 'Geri geldi', color: 'red' }] };
    expect(ids(one)).toEqual(['r2']);
  });
});

describe('flat (a keyset listing, Plan 7 Task 3 review m9)', () => {
  const tree: Schema = { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }], sub_items: { parent: 'ust', children: 'alt' } };
  const item = (id: string, position: string, created: number, parent: string | null): QueryRow => ({
    id, title: id, position, created_at: created, created_by: 'u', edited_at: 1, edited_by: 'u', unique_num: null, values: {}, computed: {}, parent_item: parent,
  });
  const all = [item('p1', 'a', 3, null), item('c1', 'b', 1, 'p1'), item('c2', 'z', 2, 'p1'), item('r', 'c', 2, null)];
  const list = (q: unknown, flat: boolean) => {
    const v = validateQuery(tree, q);
    if (!v.ok) throw new Error(JSON.stringify(v));
    return runQuery(tree, all, v.query, ctx, flat ? { flat: true } : {}).entries.map((e) => (e.context ? `(${e.row.id})` : e.row.id));
  };
  const byCreated = { sorts: [{ timestamp: 'created_time', direction: 'ascending' }] };

  it('lists every passing row in one sorted list, ties broken by id alone (no tree order, no position)', () => {
    expect(list(byCreated, false)).toEqual(['r', 'p1', 'c1', 'c2']);
    expect(list(byCreated, true)).toEqual(['c1', 'c2', 'r', 'p1']);
  });

  it('leaves out the context ancestors of a passing sub-item', () => {
    const q = { ...byCreated, filter: { property: 'title', condition: 'equals', value: 'c2' } };
    expect(list(q, false)).toEqual(['(p1)', 'c2']);
    expect(list(q, true)).toEqual(['c2']);
  });
});
