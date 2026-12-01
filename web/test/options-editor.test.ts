import { describe, expect, it } from 'vitest';
import type { PropertyDef } from '@ernation/shared';
import { applyOptionEdit, configOf, modelOf } from '../src/database/OptionsEditor';

// Option edits as deltas (P4-R79 M2): each one is applied to the options the store holds when it
// is sent, so an option another person added meanwhile stays (a whole list from the editor's own
// copy would remove it and clear its cells); moves name their neighbour, not an index.

const select = (names: string[]): Extract<PropertyDef, { type: 'select' }> => ({
  id: 's', name: 'Öncelik', type: 'select', config: { options: names.map((n) => ({ id: n.toLowerCase(), name: n, color: 'default' })) },
});
const status: Extract<PropertyDef, { type: 'status' }> = {
  id: 'st', name: 'Aşama', type: 'status',
  config: {
    options: [{ id: 'a', name: 'A', color: 'default' }, { id: 'b', name: 'B', color: 'blue' }, { id: 'c', name: 'C', color: 'green' }],
    groups: [{ id: 'to_do', option_ids: ['a'] }, { id: 'in_progress', option_ids: ['b'] }, { id: 'complete', option_ids: ['c'] }],
    default: 'a',
  },
};
const names = (c: ReturnType<typeof configOf>) => c.options.map((o) => o.name);

describe('option edits', () => {
  it('an edit made on an older list keeps an option someone else added meanwhile', () => {
    const latest = select(['Düşük', 'Orta', 'Başkası']);
    expect(names(configOf(applyOptionEdit(modelOf(latest), { k: 'update', id: 'orta', patch: { color: 'red' } })))).toEqual(['Düşük', 'Orta', 'Başkası']);
    expect(names(configOf(applyOptionEdit(modelOf(latest), { k: 'add', option: { id: 'yuksek', name: 'Yüksek', color: 'red' }, group: null })))).toEqual([
      'Düşük', 'Orta', 'Başkası', 'Yüksek',
    ]);
    expect(names(configOf(applyOptionEdit(modelOf(latest), { k: 'remove', id: 'düşük' })))).toEqual(['Orta', 'Başkası']);
  });

  it('a move puts the option before its new neighbour, or last; a neighbour gone meanwhile means last', () => {
    const m = modelOf(select(['A', 'B', 'C']));
    expect(names(configOf(applyOptionEdit(m, { k: 'move', id: 'c', group: null, before: 'a' })))).toEqual(['C', 'A', 'B']);
    expect(names(configOf(applyOptionEdit(m, { k: 'move', id: 'a', group: null, before: null })))).toEqual(['B', 'C', 'A']);
    expect(names(configOf(applyOptionEdit(m, { k: 'move', id: 'a', group: null, before: 'zz' })))).toEqual(['B', 'C', 'A']);
  });

  it('a status option moves between groups; deleting the default makes the first option the default', () => {
    const moved = configOf(applyOptionEdit(modelOf(status), { k: 'move', id: 'c', group: 'to_do', before: 'a' }));
    expect('groups' in moved && moved.groups).toEqual([
      { id: 'to_do', option_ids: ['c', 'a'] },
      { id: 'in_progress', option_ids: ['b'] },
      { id: 'complete', option_ids: [] },
    ]);
    const removed = configOf(applyOptionEdit(modelOf(status), { k: 'remove', id: 'a' }));
    expect('default' in removed && removed.default).toBe('b');
    const added = configOf(applyOptionEdit(modelOf(status), { k: 'add', option: { id: 'd', name: 'D', color: 'default' }, group: 'complete' }));
    expect('groups' in added && added.groups[2]).toEqual({ id: 'complete', option_ids: ['c', 'd'] });
    const dflt = configOf(applyOptionEdit(modelOf(status), { k: 'default', id: 'c' }));
    expect('default' in dflt && dflt.default).toBe('c');
  });

  it('an edit of an option deleted meanwhile changes nothing', () => {
    const m = modelOf(select(['A']));
    expect(configOf(applyOptionEdit(m, { k: 'update', id: 'gone', patch: { name: 'X' } }))).toEqual(configOf(m));
    expect(configOf(applyOptionEdit(m, { k: 'move', id: 'gone', group: null, before: null }))).toEqual(configOf(m));
  });
});
