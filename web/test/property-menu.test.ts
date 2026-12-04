import { describe, expect, it } from 'vitest';
import { createTypeEnv, ROLLUP_FUNCTIONS, ROLLUP_FUNCTIONS_BY_TYPE, type PropertyDef, type Schema } from '@ernation/shared';
import { ADDABLE_TYPES, filterTypes, TYPE_ORDER, uniqueName } from '../src/database/AddProperty';
import { rollupFunctionsFor } from '../src/database/RollupSettings';
import { en } from '../src/i18n/en';
import { tr } from '../src/i18n/tr';

// The property menu's pure parts (Plan 4 Task 11): the type list in parity §2.10's order, the
// names "+" gives new properties, and the rollup functions a target property allows (Task 1's
// ROLLUP_FUNCTIONS_BY_TYPE; a formula target by its result type's row, P4-R28).

describe('property types', () => {
  it('the type list shows exactly the 22 types in parity order', () => {
    // The brief's copy table: Notion's own type menu order (P4-R79).
    expect(TYPE_ORDER.map((t) => tr.database.types[t])).toEqual([
      'Başlık', 'Metin', 'Sayı', 'Seçim', 'Çoklu seçim', 'Durum', 'Tarih', 'Kişi', 'Dosyalar ve medya', 'Onay kutusu', 'URL',
      'E-posta', 'Telefon', 'Formül', 'İlişki', 'Roll-up', 'Oluşturulma zamanı', 'Oluşturan', 'Son düzenlenme zamanı',
      'Son düzenleyen', 'Kimlik', 'Konum',
    ]);
    expect(TYPE_ORDER.map((t) => en.database.types[t])).toEqual([
      'Title', 'Text', 'Number', 'Select', 'Multi-select', 'Status', 'Date', 'Person', 'Files & media', 'Checkbox', 'URL',
      'Email', 'Phone', 'Formula', 'Relation', 'Rollup', 'Created time', 'Created by', 'Last edited time', 'Last edited by',
      'ID', 'Place',
    ]);
    // "+" adds every type but the title (a database has exactly one).
    expect(ADDABLE_TYPES).toEqual(TYPE_ORDER.filter((t) => t !== 'title'));
  });

  it('the type search filters by the name in the reader’s language, ignoring case and accents (M8)', () => {
    expect(filterTypes(ADDABLE_TYPES, 'tar', tr)).toEqual(['date']);
    expect(filterTypes(ADDABLE_TYPES, 'SON', tr)).toEqual(['last_edited_time', 'last_edited_by']);
    expect(filterTypes(ADDABLE_TYPES, 'olusturan', tr)).toEqual(['created_by']);
    expect(filterTypes(ADDABLE_TYPES, 'created', en)).toEqual(['created_time', 'created_by']);
    expect(filterTypes(ADDABLE_TYPES, '  ', tr)).toEqual(ADDABLE_TYPES);
    expect(filterTypes(ADDABLE_TYPES, 'yok böyle', tr)).toEqual([]);
  });

  it('a new property takes its type name, numbered when that name is taken', () => {
    expect(uniqueName(['Ad', 'Durum'], 'Sayı')).toBe('Sayı');
    expect(uniqueName(['Ad', 'Sayı', 'Sayı 2'], 'Sayı')).toBe('Sayı 3');
  });
});

describe('rollup functions', () => {
  const db = 'd0000000-0000-4000-8000-000000000001';
  const props: PropertyDef[] = [
    { id: 'title', name: 'Ad', type: 'title', config: {} },
    { id: 'n', name: 'Bütçe', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
    { id: 'c', name: 'Tamam', type: 'checkbox', config: {} },
    { id: 's', name: 'Durum', type: 'status', config: { options: [{ id: 'o1', name: 'A', color: 'default' }], groups: [{ id: 'to_do', option_ids: ['o1'] }, { id: 'in_progress', option_ids: [] }, { id: 'complete', option_ids: [] }], default: 'o1' } },
    { id: 'fn', name: 'İki kat', type: 'formula', config: { expression: 'prop("Bütçe") * 2' } },
    { id: 'fb', name: 'Bitti mi', type: 'formula', config: { expression: 'prop("Tamam")' } },
    { id: 'ft', name: 'Etiket', type: 'formula', config: { expression: '"x"' } },
  ];
  const schema: Schema = { properties: props, sub_items: null };
  const env = createTypeEnv(db, new Map([[db, schema]]));
  const fns = (id: string) => rollupFunctionsFor(props.find((p) => p.id === id)!, env);

  it('rollup functions offered follow the target type', () => {
    expect(fns('title')).toEqual(ROLLUP_FUNCTIONS_BY_TYPE.title);
    expect(fns('n')).toEqual(ROLLUP_FUNCTIONS_BY_TYPE.number);
    expect(fns('n')).toContain('sum');
    expect(fns('c')).toContain('percent_checked');
    expect(fns('c')).not.toContain('sum');
    expect(fns('s')).toContain('count_per_group');
    // A formula target uses its result type's row: a number formula sums, a boolean one counts checks.
    expect(fns('fn')).toEqual(ROLLUP_FUNCTIONS_BY_TYPE.number);
    expect(fns('fb')).toEqual(ROLLUP_FUNCTIONS_BY_TYPE.checkbox);
    expect(fns('ft')).toEqual(ROLLUP_FUNCTIONS_BY_TYPE.rich_text);
    // Always in the order of ROLLUP_FUNCTIONS, with a name in both languages.
    for (const id of ['title', 'n', 'c', 's', 'fn']) {
      const list = fns(id);
      expect(list).toEqual(ROLLUP_FUNCTIONS.filter((f) => list.includes(f)));
    }
    expect(ROLLUP_FUNCTIONS.map((f) => tr.database.rollup.functions[f])).toContain('Grup başına yüzde');
    expect(ROLLUP_FUNCTIONS.map((f) => en.database.rollup.functions[f])).toContain('Percent per group');
  });

  it('a rollup target offers nothing (no rollup of a rollup)', () => {
    expect(rollupFunctionsFor({ id: 'r', name: 'R', type: 'rollup', config: { relation: 'x', target: 'title', function: 'count' } }, env)).toEqual([]);
  });
});

describe('relation sides (P7-R78)', () => {
  it('a typed partner name names the other side, in another database or as a second property of this one; empty lets the server decide', async () => {
    const { relationSides } = await import('../src/database/RelationSettings');
    expect(relationSides({ target: 'b', limit: null, two_way: false, partner_name: 'X' })).toEqual({});
    expect(relationSides({ target: 'b', limit: null, two_way: true })).toEqual({ two_way: true });
    expect(relationSides({ target: 'b', limit: null, two_way: true, partner_name: '  ' })).toEqual({ two_way: true });
    expect(relationSides({ target: 'b', limit: null, two_way: true, partner_name: ' Görevler ' })).toEqual({ two_way: true, partner_name: 'Görevler' });
    // A self relation: a name makes "Bağımlı Olduğu" ↔ "Bunu Bekleyen"; none keeps one property its own other side.
    expect(relationSides({ target: 'a', limit: null, two_way: true, partner_name: 'Bunu Bekleyen' })).toEqual({ two_way: true, partner_name: 'Bunu Bekleyen' });
    expect(relationSides({ target: 'a', limit: null, two_way: true })).toEqual({ two_way: true });
  });
});
