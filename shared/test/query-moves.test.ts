import { describe, expect, it } from 'vitest';
import type { PropertyDef } from '../src/database';
import { firstOfGroups, groupChange, inGroup } from '../src/query';
import { PROPS, USERS } from './fixtures/database';

// Row moves across groups (Plan 5 Task 2, F23): the value a move writes so that the row lands in
// the target group, or group_not_writable.

const NOT_WRITABLE = { ok: false, code: 'group_not_writable' };

describe('groupChange', () => {
  it('select move sets to', () => {
    expect(groupChange(PROPS.select, 'option', 'opt-yuks', 'opt-yuks', 'opt-dusu')).toEqual({ ok: true, value: 'opt-dusu' });
    expect(groupChange(PROPS.select, undefined, null, null, 'opt-orta')).toEqual({ ok: true, value: 'opt-orta' });
    // Into the empty group: cleared.
    expect(groupChange(PROPS.select, undefined, 'opt-orta', 'opt-orta', null)).toEqual({ ok: true, value: null });
    expect(groupChange(PROPS.select, undefined, 'opt-orta', 'opt-orta', '')).toEqual({ ok: true, value: null });
  });

  it("status move into group:complete sets that group's first option", () => {
    // Durum's complete group holds Tamamlandı, then İptal.
    expect(groupChange(PROPS.status, 'group', 'st-basla', 'group:to_do', 'group:complete')).toEqual({ ok: true, value: 'st-bitti' });
    expect(groupChange(PROPS.status, 'group', 'st-surer', 'group:in_progress', 'group:to_do')).toEqual({ ok: true, value: 'st-basla' });
    // A row already in that group keeps its option (a move within the column).
    expect(groupChange(PROPS.status, 'group', 'st-iptal', 'group:complete', 'group:complete')).toEqual({ ok: true, value: 'st-iptal' });
    // By option, the option itself.
    expect(groupChange(PROPS.status, 'option', 'st-basla', 'st-basla', 'st-iptal')).toEqual({ ok: true, value: 'st-iptal' });
    // A status group with no option, or a key that is no status group, cannot take the row.
    const empty = { ...PROPS.status, config: { ...PROPS.status.config, groups: PROPS.status.config.groups.map((g) => (g.id === 'in_progress' ? { ...g, option_ids: [] } : g)) } } as PropertyDef;
    expect(groupChange(empty, 'group', 'st-basla', 'group:to_do', 'group:in_progress')).toEqual(NOT_WRITABLE);
    expect(groupChange(PROPS.status, 'group', 'st-basla', 'group:to_do', 'group:yok')).toEqual(NOT_WRITABLE);
    expect(groupChange(PROPS.status, 'group', 'st-basla', 'group:to_do', 'complete')).toEqual(NOT_WRITABLE);
  });

  it('multi_select move replaces from with to', () => {
    expect(groupChange(PROPS.multi_select, undefined, ['tag-tasa', 'tag-test'], 'tag-tasa', 'tag-yazi')).toEqual({ ok: true, value: ['tag-test', 'tag-yazi'] });
    // From the empty group: added; into it: removed; already there: kept once.
    expect(groupChange(PROPS.multi_select, undefined, [], null, 'tag-yazi')).toEqual({ ok: true, value: ['tag-yazi'] });
    expect(groupChange(PROPS.multi_select, undefined, ['tag-tasa', 'tag-test'], 'tag-test', null)).toEqual({ ok: true, value: ['tag-tasa'] });
    expect(groupChange(PROPS.multi_select, undefined, ['tag-tasa', 'tag-yazi'], 'tag-tasa', 'tag-yazi')).toEqual({ ok: true, value: ['tag-yazi'] });
  });

  it('people move adds and removes', () => {
    const [a, b, c] = USERS.map((u) => u.id);
    expect(groupChange(PROPS.people, undefined, [a, b], a, c)).toEqual({ ok: true, value: [b, c] });
    expect(groupChange(PROPS.people, undefined, undefined, null, a)).toEqual({ ok: true, value: [a] });
    expect(groupChange(PROPS.relation, undefined, ['r1', 'r2'], 'r2', 'r3')).toEqual({ ok: true, value: ['r1', 'r3'] });
  });

  it('checkbox move to "true"', () => {
    expect(groupChange(PROPS.checkbox, undefined, false, 'false', 'true')).toEqual({ ok: true, value: true });
    expect(groupChange(PROPS.checkbox, undefined, true, 'true', 'false')).toEqual({ ok: true, value: false });
  });

  it('a move within its own group leaves the value untouched (P5-R49 M2)', () => {
    const tags = ['tag-tasa', 'tag-test'];
    // Removing and re-adding would reorder the list: the value comes back as the same list.
    expect(groupChange(PROPS.multi_select, undefined, tags, 'tag-tasa', 'tag-tasa')).toEqual({ ok: true, value: tags });
    expect(groupChange(PROPS.relation, undefined, ['r1', 'r2'], 'r1', 'r1')).toEqual({ ok: true, value: ['r1', 'r2'] });
    expect(groupChange(PROPS.people, undefined, [USERS[0].id], '', null)).toEqual({ ok: true, value: [USERS[0].id] });
    expect(groupChange(PROPS.select, undefined, 'opt-yuks', 'opt-orta', 'opt-orta')).toEqual({ ok: true, value: 'opt-yuks' });
    // A reorder within a read-only column is no write either.
    expect(groupChange(PROPS.formula, undefined, { t: 'number', v: 2 }, '2', '2')).toEqual({ ok: true, value: { t: 'number', v: 2 } });
  });

  it('formula, created_time, date and text groups → group_not_writable', () => {
    for (const p of [PROPS.formula, PROPS.created_time, PROPS.date, PROPS.rich_text, PROPS.title, PROPS.number, PROPS.rollup, PROPS.created_by, PROPS.unique_id, PROPS.url] as PropertyDef[]) {
      expect(groupChange(p, undefined, null, null, 'x'), p.type).toEqual(NOT_WRITABLE);
    }
  });
});

// "First of a group" (P5-R76): a move with `after: null` and a group goes before the first row of
// that group, so the rows a move can write tell their groups from their values.
describe('inGroup', () => {
  it('tells the groups of the properties a move can write', () => {
    expect(inGroup(PROPS.select, undefined, 'opt-orta', 'opt-orta')).toBe(true);
    expect(inGroup(PROPS.select, undefined, 'opt-orta', 'opt-dusu')).toBe(false);
    expect(inGroup(PROPS.select, undefined, null, '')).toBe(true);
    expect(inGroup(PROPS.status, 'option', 'st-basla', 'st-basla')).toBe(true);
    // A status grouped by its groups: the option's group.
    expect(inGroup(PROPS.status, 'group', 'st-iptal', 'group:complete')).toBe(true);
    expect(inGroup(PROPS.status, undefined, 'st-basla', 'group:complete')).toBe(false);
    expect(inGroup(PROPS.multi_select, undefined, ['a', 'b'], 'b')).toBe(true);
    expect(inGroup(PROPS.multi_select, undefined, [], null)).toBe(true);
    expect(inGroup(PROPS.people, undefined, ['u1'], 'u2')).toBe(false);
    expect(inGroup(PROPS.relation, undefined, ['p1', { hidden: 1 }], 'p1')).toBe(true);
    expect(inGroup(PROPS.checkbox, undefined, true, 'true')).toBe(true);
    expect(inGroup(PROPS.checkbox, undefined, undefined, 'false')).toBe(true);
    // A date or number group is the query's to tell.
    expect(inGroup(PROPS.number, undefined, 5, '0')).toBeNull();
  });

  it('firstOfGroups keeps the rows in every target group, or null when one cannot be told', () => {
    const rows = [
      { id: 'a', v: { [PROPS.select.id]: 'opt-orta', [PROPS.checkbox.id]: true } },
      { id: 'b', v: { [PROPS.select.id]: 'opt-dusu', [PROPS.checkbox.id]: true } },
      { id: 'c', v: { [PROPS.select.id]: 'opt-orta', [PROPS.checkbox.id]: false } },
    ];
    const valueOf = (r: (typeof rows)[number], p: PropertyDef) => r.v[p.id];
    expect(firstOfGroups([{ prop: PROPS.select, to: 'opt-orta' }], rows, valueOf)!.map((r) => r.id)).toEqual(['a', 'c']);
    expect(firstOfGroups([{ prop: PROPS.select, to: 'opt-orta' }, { prop: PROPS.checkbox, to: 'true' }], rows, valueOf)!.map((r) => r.id)).toEqual(['a']);
    expect(firstOfGroups([{ prop: PROPS.number, to: '0' }], rows, valueOf)).toBeNull();
  });
});
