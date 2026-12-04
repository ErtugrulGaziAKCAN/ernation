import { describe, expect, it } from 'vitest';
import { applyViewOps, CHECKBOX_CONDITIONS, LIST_CONDITIONS, maskHiddenIds, MAX_CONDITIONS, normalizeView, NUMBER_CONDITIONS, SELECT_CONDITIONS, type Condition, type Filter, type FullView, type Schema, type ViewOp } from '@ernation/shared';
import { formulaTypesOf } from '../src/database/db-store';
import { ApiError } from '../src/api';
import {
  addGroup,
  addRule,
  canAddGroup,
  canAddRule,
  chipsOf,
  completeFilter,
  conditionsFor,
  depthOf,
  isStaleDraftRefusal,
  unsavedDraft,
  moveItem,
  removeAt,
  replaceAt,
  ruleCount,
  setJoin,
  turnIntoGroup,
  valueChoices,
} from '../src/database/filter-model';

// The filter model behind the filter menu, its chips and the advanced editor (Plan 5 Task 4):
// conditions per property type, chips of a filter, edits by path into nested and/or groups (three
// levels at most, parity "arayüzde 3 seviye iç içe"), and the filter a query may send.

const SCHEMA: Schema = {
  properties: [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    {
      id: 'durum',
      name: 'Durum',
      type: 'status',
      config: {
        options: [
          { id: 'bsl', name: 'Başlanmadı', color: 'default' },
          { id: 'sry', name: 'Sürüyor', color: 'blue' },
          { id: 'tmm', name: 'Tamamlandı', color: 'green' },
        ],
        groups: [
          { id: 'to_do', option_ids: ['bsl'] },
          { id: 'in_progress', option_ids: ['sry'] },
          { id: 'complete', option_ids: ['tmm'] },
        ],
        default: 'bsl',
      },
    },
    { id: 'ok', name: 'Onaylı mı', type: 'checkbox', config: {} },
    { id: 'num', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
    { id: 'tags', name: 'Etiketler', type: 'multi_select', config: { options: [{ id: 'acil', name: 'Acil', color: 'red' }] } },
    { id: 'f', name: 'Formül', type: 'formula', config: { expression: '1' } },
  ],
  sub_items: null,
} as Schema;
const prop = (id: string) => SCHEMA.properties.find((p) => p.id === id)!;

const A: Condition = { property: 'title', condition: 'contains', value: 'a' };
const B: Condition = { property: 'num', condition: 'greater_than', value: 10 };
const C: Condition = { property: 'durum', condition: 'equals', value: 'tmm' };

describe('conditions', () => {
  it('conditionsFor status includes the group values; checkbox only equals/does_not_equal', () => {
    expect(conditionsFor(prop('durum'))).toEqual([...SELECT_CONDITIONS]);
    const choices = valueChoices(prop('durum')).map((c) => c.id);
    expect(choices).toEqual(['group:to_do', 'group:in_progress', 'group:complete', 'bsl', 'sry', 'tmm']);
    expect(conditionsFor(prop('ok'))).toEqual([...CHECKBOX_CONDITIONS]);
    expect(conditionsFor(prop('tags'))).toEqual([...LIST_CONDITIONS]);
  });

  it('a formula takes its result type’s conditions when the type is known, every condition when not', () => {
    expect(conditionsFor(prop('f'), 'number')).toEqual([...NUMBER_CONDITIONS]);
    expect(conditionsFor(prop('f'))).toEqual(expect.arrayContaining(['contains', 'greater_than', 'this_week']));
  });
});

describe('chips', () => {
  it('an and of two conditions shows two chips', () => {
    expect(chipsOf({ and: [A, C] })).toEqual([
      { kind: 'simple', index: 0, condition: A },
      { kind: 'simple', index: 1, condition: C },
    ]);
    expect(chipsOf(null)).toEqual([]);
    expect(chipsOf(A)).toEqual([{ kind: 'simple', index: 0, condition: A }]);
  });

  it('an or shows one advanced chip with its rule count', () => {
    expect(chipsOf({ or: [A, B] })).toEqual({ kind: 'advanced', rules: 2 });
    expect(chipsOf({ and: [A, { and: [B, C] }] })).toEqual({ kind: 'advanced', rules: 3 });
  });
});

describe('edits by path', () => {
  it('addRule appends to the group at the path; a bare condition becomes an and', () => {
    expect(addRule(null, [], A)).toEqual({ and: [A] });
    expect(addRule(A, [], B)).toEqual({ and: [A, B] });
    expect(addRule({ and: [A, { or: [B] }] }, [1], C)).toEqual({ and: [A, { or: [B, C] }] });
  });

  it('addGroup at depth 3 is refused', () => {
    // Root (level 1) > group (2) > group (3): a group inside the third level would be a fourth.
    const f: Filter = { and: [A, { or: [B, { and: [C] }] }] };
    expect(depthOf(f)).toBe(3);
    expect(canAddGroup(f, [1, 1])).toBe(false);
    expect(addGroup(f, [1, 1], A)).toBe(f);
    expect(canAddGroup(f, [1])).toBe(true);
    expect(addGroup(f, [1], A)).toEqual({ and: [A, { or: [B, { and: [C] }, { and: [A] }] }] });
    // Turning a third-level rule into a group is a fourth level too.
    expect(turnIntoGroup(f, [1, 1, 0])).toBe(f);
    expect(turnIntoGroup(f, [1, 0])).toEqual({ and: [A, { or: [{ and: [B] }, { and: [C] }] }] });
  });

  it('removeAt of the last rule in a group removes the group', () => {
    expect(removeAt({ and: [A, { or: [B] }] }, [1, 0])).toEqual({ and: [A] });
    expect(removeAt({ and: [A, { or: [{ and: [B] }] }] }, [1, 0, 0])).toEqual({ and: [A] });
    expect(removeAt({ and: [A] }, [0])).toBeNull();
    expect(removeAt({ and: [A, C] }, [0])).toEqual({ and: [C] });
  });

  it('setJoin turns and into or for that group only', () => {
    const f: Filter = { and: [A, { and: [B, C] }] };
    expect(setJoin(f, [1], 'or')).toEqual({ and: [A, { or: [B, C] }] });
    expect(setJoin(f, [], 'or')).toEqual({ or: [A, { and: [B, C] }] });
  });

  it('replaceAt changes one rule and leaves the rest', () => {
    expect(replaceAt({ and: [A, { or: [B] }] }, [1, 0], C)).toEqual({ and: [A, { or: [C] }] });
  });

  it('the rule cap stops a 101st condition', () => {
    const many: Filter = { and: Array.from({ length: MAX_CONDITIONS }, () => A) };
    expect(ruleCount(many)).toBe(MAX_CONDITIONS);
    expect(canAddRule(many)).toBe(false);
    expect(addRule(many, [], B)).toBe(many);
  });
});

describe('what a query sends', () => {
  it('rules still missing a value are left out, and so are groups they empty; "hidden" stays', () => {
    const hidden: Condition = { property: 'title', condition: 'equals', value: 'hidden' };
    const unfinished: Condition = { property: 'num', condition: 'greater_than' };
    expect(completeFilter(SCHEMA, { and: [A, unfinished, { or: [unfinished] }, hidden] })).toEqual({ and: [A, hidden] });
    expect(completeFilter(SCHEMA, { and: [unfinished] })).toBeNull();
    expect(completeFilter(SCHEMA, { and: [{ property: 'num', condition: 'is_empty' }] })).toEqual({ and: [{ property: 'num', condition: 'is_empty' }] });
  });

  it('a draft equal to the saved view is no draft', () => {
    const view = { filter: { and: [A] } as Filter, sorts: [{ property: 'num', direction: 'ascending' as const }] };
    expect(unsavedDraft(view, { and: [{ value: 'a', condition: 'contains', property: 'title' }] }, [{ direction: 'ascending', property: 'num' }])).toBeNull();
    expect(unsavedDraft(view, { and: [A, B] }, view.sorts)).toEqual({ filter: { and: [A, B] }, sorts: view.sorts });
    expect(unsavedDraft(view, null, [])).toEqual({ filter: null, sorts: [] });
  });

  it('moveItem puts a sort at a new priority', () => {
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
  });

  it('a formula rule follows its result type with no rows loaded: a text value on a number formula is not finished (review I1)', () => {
    const F: Schema = { ...SCHEMA, properties: [...SCHEMA.properties.filter((p) => p.id !== 'f'), { id: 'f', name: 'Formül', type: 'formula', config: { expression: 'prop("Sayı") * 2' } }] } as Schema;
    const types = formulaTypesOf('11111111-1111-4111-8111-111111111111', F);
    expect(types.get('f')).toBe('number');
    expect(conditionsFor(F.properties.find((p) => p.id === 'f')!, types.get('f'))).toEqual([...NUMBER_CONDITIONS]);
    const text: Condition = { property: 'f', condition: 'contains', value: 'x' };
    expect(completeFilter(F, { and: [text] }, types)).toBeNull();
    expect(completeFilter(F, { and: [{ property: 'f', condition: 'greater_than', value: 3 }] }, types)).toEqual({ and: [{ property: 'f', condition: 'greater_than', value: 3 }] });
  });

  it('a hidden value saved next to edited rules comes back as the owner’s id (review M2, P5-R41/P5-R59)', () => {
    const X = '0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f';
    const V = '1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d';
    const R: Schema = { ...SCHEMA, properties: [...SCHEMA.properties, { id: 'proj', name: 'Proje', type: 'relation', config: { target: '22222222-2222-4222-8222-222222222222', partner: null, limit: null } }] } as Schema;
    const types = formulaTypesOf('11111111-1111-4111-8111-111111111111', R);
    const proj = (v: string): Condition => ({ property: 'proj', condition: 'contains', value: v });
    const checked = normalizeView(R, { id: 'v1', name: '', type: 'table', filter: { and: [B, { or: [proj(X), A, { and: [proj(V)] }] }] } }, types);
    if (!checked.ok) throw new Error(JSON.stringify(checked));
    const stored: FullView = checked.view;
    const unseen = new Set([X]);
    // The member reads it masked, removes the rule next to the hidden one, edits another, nests the hidden rule.
    let f = maskHiddenIds([stored], unseen)[0]!.filter as Filter;
    expect(JSON.stringify(f)).not.toContain(X);
    f = removeAt(f, [0])!;
    f = replaceAt(f, [0, 1], { property: 'title', condition: 'contains', value: 'b' });
    f = turnIntoGroup(f, [0, 0]);
    f = addRule(f, [], { property: 'num', condition: 'less_than' });
    const sent = completeFilter(R, f, types);
    expect(sent).toEqual({ and: [{ or: [{ and: [{ property: 'proj', condition: 'contains', value: { $hidden: 0 } }] }, { property: 'title', condition: 'contains', value: 'b' }, { and: [proj(V)] }] }] });
    const saved = applyViewOps(R, [stored], [{ op: 'update', id: 'v1', patch: { filter: sent } } as ViewOp], () => 'x', types, unseen);
    if (!saved.ok) throw new Error(JSON.stringify(saved));
    expect(saved.views[0]!.filter).toEqual({ and: [{ or: [{ and: [proj(X)] }, { property: 'title', condition: 'contains', value: 'b' }, { and: [proj(V)] }] }] });
  });

  it('a save refused because the draft\'s masked values no longer match the view is told apart from other refusals (review N3)', () => {
    const refused = (params: Record<string, unknown> | null, code = 'invalid_view') => new ApiError(400, 'x', code, params, 'x');
    const stale = { filter: { and: [{ property: 'title', condition: 'contains', value: { $hidden: 0 } }] } as Filter };
    const plain = { filter: { and: [A] } as Filter };
    expect(isStaleDraftRefusal(refused({ field: 'filter' }), stale)).toBe(true);
    // Any other refusal keeps the generic text: another field, another code, a draft with no masked value, no draft.
    expect(isStaleDraftRefusal(refused({ field: 'calculations' }), stale)).toBe(false);
    expect(isStaleDraftRefusal(refused({ field: 'filter' }, 'page_locked'), stale)).toBe(false);
    expect(isStaleDraftRefusal(refused({ field: 'filter' }), plain)).toBe(false);
    expect(isStaleDraftRefusal(refused({ field: 'filter' }), null)).toBe(false);
    expect(isStaleDraftRefusal(new Error('network'), stale)).toBe(false);
  });
});
