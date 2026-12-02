import { describe, expect, it } from 'vitest';
import { fromNotionPropertySchema, toNotionProperty } from '../src/notion';
import { CTX, DB, DS, P, SCHEMA } from './fixtures/notion-objects';

// Plan 8: a data source's property schema as Notion reads it → a PropertyDef with Notion's ids
// and Plan 4's defaults for what the API does not give. Invented data.

const OTHER_DS = 'd5000000-0000-4000-8000-000000000002';

describe('fromNotionPropertySchema', () => {
  it('keeps the id, the type and the Notion config', () => {
    expect(fromNotionPropertySchema({ id: 'title', name: 'Ad', type: 'title', description: '', title: {} })).toEqual({ ok: true, def: { id: 'title', name: 'Ad', type: 'title', config: {} } });
    expect(fromNotionPropertySchema({ id: 'p%3Ah', name: 'Tel', type: 'phone_number', phone_number: {} })).toEqual({ ok: true, def: { id: 'p%3Ah', name: 'Tel', type: 'phone', config: {} } });
    expect(fromNotionPropertySchema({ id: 'num', name: 'Fiyat', type: 'number', description: 'Birim', number: { format: 'euro' } })).toEqual({
      ok: true,
      def: { id: 'num', name: 'Fiyat', type: 'number', description: 'Birim', config: { format: 'euro', decimals: null, show_as: 'number', color: 'green', divide_by: 100 } },
    });
    expect(fromNotionPropertySchema({ id: 'f', name: 'F', type: 'formula', formula: { expression: '1 + 1' } })).toMatchObject({ ok: true, def: { config: { expression: '1 + 1' } } });
    expect(fromNotionPropertySchema({ id: 'u', name: 'ID', type: 'unique_id', unique_id: { prefix: 'GRV' } })).toMatchObject({ ok: true, def: { config: { prefix: 'GRV' } } });
  });

  it('status keeps its three groups by name; the default is the first to-do option', () => {
    const r = fromNotionPropertySchema({
      id: 'st',
      name: 'Durum',
      type: 'status',
      status: {
        options: [
          { id: 'o1', name: 'Yapılacak', color: 'gray', description: null },
          { id: 'o2', name: 'Sürüyor', color: 'blue', description: null },
          { id: 'o3', name: 'Bitti', color: 'green', description: null },
          { id: 'o4', name: 'Fikir', color: 'default', description: null },
        ],
        groups: [
          { id: 'g-a', name: 'To-do', color: 'gray', option_ids: ['o4', 'o1'] },
          { id: 'g-b', name: 'In progress', color: 'blue', option_ids: ['o2'] },
          { id: 'g-c', name: 'Complete', color: 'green', option_ids: ['o3'] },
        ],
      },
    });
    expect(r).toMatchObject({
      ok: true,
      def: {
        type: 'status',
        config: {
          groups: [
            { id: 'to_do', option_ids: ['o4', 'o1'] },
            { id: 'in_progress', option_ids: ['o2'] },
            { id: 'complete', option_ids: ['o3'] },
          ],
          default: 'o4',
        },
      },
    });
  });

  it('a relation names its data source and partner; a rollup its function', () => {
    expect(fromNotionPropertySchema({ id: 'r', name: 'İlgili', type: 'relation', relation: { data_source_id: OTHER_DS, type: 'dual_property', dual_property: { synced_property_id: 'back', synced_property_name: 'Geri' } } })).toEqual({
      ok: true,
      def: { id: 'r', name: 'İlgili', type: 'relation', config: { target: OTHER_DS, partner: 'back', limit: null } },
    });
    expect(fromNotionPropertySchema({ id: 'r', name: 'Tek', type: 'relation', relation: { data_source_id: OTHER_DS, type: 'single_property', single_property: {} } })).toMatchObject({
      ok: true,
      def: { config: { target: OTHER_DS, partner: null } },
    });
    expect(fromNotionPropertySchema({ id: 'ru', name: 'Bitti mi', type: 'rollup', rollup: { relation_property_id: 'r', relation_property_name: 'İlgili', rollup_property_id: 'cb', rollup_property_name: 'Tamam', function: 'checked' } })).toEqual({
      ok: true,
      def: { id: 'ru', name: 'Bitti mi', type: 'rollup', config: { relation: 'r', target: 'cb', function: 'checked' } },
    });
    expect(fromNotionPropertySchema({ id: 'ru', name: 'X', type: 'rollup', rollup: { relation_property_id: 'r', rollup_property_id: 'cb', function: 'mode' } })).toEqual({ ok: false, code: 'unknown_rollup_function', params: { function: 'mode' } });
  });

  it('types ErNation does not take are refused by type', () => {
    for (const type of ['button', 'verification', 'location']) expect(fromNotionPropertySchema({ id: 'x', name: 'X', type, [type]: {} })).toEqual({ ok: false, code: 'unsupported_property', params: { type } });
  });

  it('a place is kept', () => {
    expect(fromNotionPropertySchema({ id: 'yer', name: 'Yer', type: 'place', place: {} })).toEqual({ ok: true, def: { id: 'yer', name: 'Yer', type: 'place', config: {} } });
  });

  it('round-trips with toNotionProperty: every type of the fixture schema comes back as it was', () => {
    const pctx = { dataSourceOf: CTX.dataSourceOf, dbOf: (ds: string) => (ds === DS ? DB : ds), schema: SCHEMA, schemaOf: (db: string) => (db === DB ? SCHEMA : null) };
    // Masked relations (target null) have no Notion schema to read back.
    const props = SCHEMA.properties.filter((p) => p !== P.hidden_relation && p !== P.hidden_rollup);
    for (const def of props) {
      const notion = toNotionProperty(def, pctx);
      expect(fromNotionPropertySchema(notion, { dbOf: pctx.dbOf }), def.name).toEqual({ ok: true, def });
    }
    // Without dbOf a relation's target is its data source.
    expect(fromNotionPropertySchema(toNotionProperty(P.relation!, pctx))).toMatchObject({ ok: true, def: { config: { target: DS } } });
  });
});
