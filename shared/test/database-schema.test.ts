import { describe, expect, it } from 'vitest';
import {
  MAX_PROPERTIES,
  NOTION_CURRENCIES,
  PROPERTY_TYPES,
  ROLLUP_FUNCTIONS,
  ROLLUP_FUNCTIONS_BY_TYPE,
  rollupResultType,
  peopleNotify,
  rowAccessChanged,
  rowAccessSpec,
  validateSchema,
  type PeopleConfig,
  type FType,
  type PropertyDef,
  type Schema,
} from '../src/database';
import { isGrantLevel } from '../src/permissions';
import { DB_ID, PROPS, SCHEMA } from './fixtures/database';

const TARGETS = new Map<string, Schema>([[DB_ID, SCHEMA]]);

// Types whose whole config the fixture leaves at its default: the input omits `config`.
const DEFAULTED = new Set(['title', 'rich_text', 'number', 'date', 'people', 'files', 'checkbox', 'url', 'email', 'phone',
  'created_time', 'created_by', 'last_edited_time', 'last_edited_by', 'place']);

const input = (props: unknown[], sub_items: unknown = null) => ({ properties: props, sub_items });
const bare = (p: PropertyDef) => (DEFAULTED.has(p.type) ? { id: p.id, name: p.name, type: p.type } : p);
const titleProp = { id: 'title', name: 'Ad', type: 'title' };

function ok(raw: unknown, targets: ReadonlyMap<string, Schema> = TARGETS): Schema {
  const r = validateSchema(raw, targets);
  if (!r.ok) throw new Error(`refused: ${r.code} ${JSON.stringify(r.params ?? {})}`);
  return r.schema;
}

function refusal(raw: unknown, targets: ReadonlyMap<string, Schema> = TARGETS) {
  const r = validateSchema(raw, targets);
  if (r.ok) throw new Error('accepted');
  return { code: r.code, params: r.params };
}

describe('validateSchema', () => {
  it('accepts every property type with its default config', () => {
    expect(new Set(SCHEMA.properties.map((p) => p.type))).toEqual(new Set(PROPERTY_TYPES));
    expect(PROPERTY_TYPES).toHaveLength(22);
    expect(ok(input(SCHEMA.properties.map(bare)))).toEqual(SCHEMA);
  });

  it('drops unknown config keys and fills defaults for a new select, date and unique_id', () => {
    const s = ok(input([
      titleProp,
      { id: 'sec00001', name: 'Seçim', type: 'select', config: { options: [{ name: 'Bir' }], extra: 1 } },
      { id: 'tarih001', name: 'Tarih', type: 'date', config: { time_format: '12' } },
      { id: 'kimlik01', name: 'Kimlik', type: 'unique_id' },
      { id: 'formul01', name: 'Formül', type: 'formula' },
    ]), new Map());
    const [, sel, date, uid, formula] = s.properties;
    expect(sel!.config).toEqual({ options: [{ id: expect.stringMatching(/^[a-z0-9]{8}$/), name: 'Bir', color: 'default' }] });
    expect(date!.config).toEqual({ date_format: 'full', time_format: '12' });
    expect(uid!.config).toEqual({ prefix: null });
    expect(formula!.config).toEqual({ expression: '' });
  });

  it('refuses a second title, a 501st property, a duplicate name, an option name with a comma, a second unique_id and a bad prefix', () => {
    expect(refusal(input([titleProp, { id: 'baska001', name: 'Başka', type: 'title' }])).code).toBe('invalid_schema');
    const many = Array.from({ length: MAX_PROPERTIES }, (_, i) => ({ id: `p${i}`, name: `Alan ${i}`, type: 'checkbox' }));
    expect(ok(input([titleProp, ...many.slice(1)])).properties).toHaveLength(500);
    expect(refusal(input([titleProp, ...many]))).toEqual({ code: 'property_limit', params: { max: 500 } });
    expect(refusal(input([titleProp, { id: 'a', name: 'Ad', type: 'checkbox' }])).code).toBe('property_name_taken');
    expect(refusal(input([titleProp, { id: 'a', name: ' Ad ', type: 'checkbox' }])).code).toBe('property_name_taken');
    expect(refusal(input([titleProp, { id: 's', name: 'S', type: 'select', config: { options: [{ name: 'a, b' }] } }])).code)
      .toBe('option_name_comma');
    expect(refusal(input([titleProp, { id: 's', name: 'S', type: 'status', config: { options: [{ id: 'x', name: 'Bitti, iptal' }] } }])).code)
      .toBe('option_name_comma');
    expect(refusal(input([titleProp, { id: 'u1', name: 'K1', type: 'unique_id' }, { id: 'u2', name: 'K2', type: 'unique_id' }])).code)
      .toBe('unique_id_exists');
    // Notion's characters (P7-R78): capital letters, digits and hyphens, a letter first (P7-R92: `2026-11-19` is never an address), no hyphen last, at most 10.
    for (const prefix of ['grv', 'Tch-TST', 'ABCDEFGHIJK', 'ABCD-EFGHIJ', '-AB', 'AB-', '-', 'A_B', 'A B', 'ÇAĞ', '', '1AB', '2026-11', '9']) {
      expect(refusal(input([titleProp, { id: 'u1', name: 'K1', type: 'unique_id', config: { prefix } }])).code, prefix)
        .toBe('invalid_unique_id_prefix');
    }
    for (const prefix of ['A123456789', 'TCH-TST', 'A-B', 'A--B', 'X', 'AB-CD-EF-G', 'A1-2']) {
      expect(ok(input([titleProp, { id: 'u1', name: 'K1', type: 'unique_id', config: { prefix } }])).properties[1]!.config, prefix)
        .toEqual({ prefix });
    }
  });

  it('keeps the title fixed: a missing or retyped title property is refused', () => {
    expect(refusal(input([{ id: 'a', name: 'A', type: 'checkbox' }])).code).toBe('title_property_fixed');
    expect(refusal(input([{ id: 'title', name: 'Ad', type: 'rich_text' }])).code).toBe('title_property_fixed');
    expect(refusal(input([{ id: 'baslik', name: 'Ad', type: 'title' }])).code).toBe('invalid_schema');
  });

  it('refuses property and option ids every object already has', () => {
    for (const id of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty']) {
      expect(refusal(input([titleProp, { id, name: 'A', type: 'checkbox' }])).code, id).toBe('invalid_schema');
      expect(refusal(input([titleProp, { id: 's', name: 'S', type: 'select', config: { options: [{ id, name: 'A' }] } }])).code, id).toBe('invalid_schema');
    }
    // Notion's ids (kept by the migration) still pass.
    expect(ok(input([titleProp, { id: '%3AUPp', name: 'A', type: 'checkbox' }])).properties[1]!.id).toBe('%3AUPp');
  });

  it('refuses malformed input with invalid_schema', () => {
    for (const bad of [
      null,
      [],
      { properties: 'x' },
      input([titleProp, { id: 'a', name: 'A', type: 'spreadsheet' }]),
      input([titleProp, { id: 'a', name: '', type: 'checkbox' }]),
      input([titleProp, { id: 'a', name: '   ', type: 'checkbox' }]),
      input([titleProp, { id: 'a', name: 'x'.repeat(201), type: 'checkbox' }]),
      input([titleProp, { id: 'x'.repeat(65), name: 'A', type: 'checkbox' }]),
      input([titleProp, { id: 'a', name: 'A', type: 'checkbox' }, { id: 'a', name: 'B', type: 'checkbox' }]),
      input([titleProp, { id: 'n', name: 'N', type: 'number', config: { decimals: 11 } }]),
      input([titleProp, { id: 'n', name: 'N', type: 'number', config: { divide_by: 0 } }]),
      input([titleProp, { id: 'n', name: 'N', type: 'number', config: { format: 'doubloon' } }]),
      input([titleProp, { id: 'd', name: 'D', type: 'date', config: { date_format: 'eventually' } }]),
      input([titleProp, { id: 's', name: 'S', type: 'select', config: { options: [{ name: 'A' }, { name: 'A' }] } }]),
      input([titleProp, { id: 's', name: 'S', type: 'select', config: { options: [{ name: 'A', color: 'teal' }] } }]),
      input([titleProp, { id: 'r', name: 'R', type: 'relation', config: { target: 'nowhere', partner: null, limit: null } }]),
      input([titleProp, { id: 'p', name: 'P', type: 'people', config: { limit: 2 } }]),
    ]) {
      expect(refusal(bad).code, JSON.stringify(bad)).toBe('invalid_schema');
    }
  });

  it('knows every currency of Notion’s number formats (P4-R79)', () => {
    expect(Object.keys(NOTION_CURRENCIES)).toHaveLength(42);
    for (const format of ['vietnamese_dong', 'pakistani_rupee', 'nigerian_naira', 'bitcoin']) {
      expect(ok(input([titleProp, { id: 'n', name: 'N', type: 'number', config: { format } }])).properties[1]!.config).toMatchObject({ format });
    }
  });

  it('accepts the Notion currency names and ISO 4217 codes as number formats', () => {
    for (const format of ['lira', 'euro', 'peruvian_sol', 'TRY', 'JPY', 'percent', 'number_with_commas']) {
      const s = ok(input([titleProp, { id: 'n', name: 'N', type: 'number', config: { format } }]));
      expect((s.properties[1]!.config as { format: string }).format).toBe(format);
    }
  });

  it('a status property gets the groups to_do, in_progress, complete and a default option', () => {
    const s = ok(input([titleProp, { id: 'durum', name: 'Durum', type: 'status' }]));
    const cfg = s.properties[1]!.config as { options: { id: string; name: string }[]; groups: { id: string; option_ids: string[] }[]; default: string };
    expect(cfg.options.map((o) => o.name)).toEqual(['Başlanmadı', 'Sürüyor', 'Tamamlandı']);
    expect(cfg.groups.map((g) => g.id)).toEqual(['to_do', 'in_progress', 'complete']);
    expect(cfg.groups.map((g) => g.option_ids)).toEqual(cfg.options.map((o) => [o.id]));
    expect(cfg.default).toBe(cfg.options[0]!.id);

    // Localized names from the client; options left out of every group land in to_do.
    const en = ok(input([titleProp, {
      id: 'durum', name: 'Status', type: 'status',
      config: { options: [{ id: 'a', name: 'Not started' }, { id: 'b', name: 'Done', color: 'green' }], groups: [{ id: 'complete', option_ids: ['b'] }] },
    }]));
    expect(en.properties[1]!.config).toEqual({
      options: [{ id: 'a', name: 'Not started', color: 'default' }, { id: 'b', name: 'Done', color: 'green' }],
      groups: [{ id: 'to_do', option_ids: ['a'] }, { id: 'in_progress', option_ids: [] }, { id: 'complete', option_ids: ['b'] }],
      default: 'a',
    });
    // An option in two groups, or a group naming an unknown option, is refused.
    expect(refusal(input([titleProp, { id: 'd', name: 'D', type: 'status', config: {
      options: [{ id: 'a', name: 'A' }], groups: [{ id: 'to_do', option_ids: ['a'] }, { id: 'complete', option_ids: ['a'] }] } }])).code)
      .toBe('invalid_schema');
    expect(refusal(input([titleProp, { id: 'd', name: 'D', type: 'status', config: {
      options: [{ id: 'a', name: 'A' }], groups: [{ id: 'to_do', option_ids: ['zz'] }] } }])).code).toBe('invalid_schema');
  });

  it('a rollup over a rollup is refused with rollup_of_rollup', () => {
    const own = [titleProp, PROPS.relation, { id: 'rr', name: 'Roll-up', type: 'rollup', config: { relation: 'ilgili01', target: 'toplam01', function: 'count' } }];
    expect(refusal(input(own))).toEqual({ code: 'rollup_of_rollup', params: undefined });
  });

  it('checks a rollup against its relation and the target schema', () => {
    const roll = (config: object) => input([titleProp, PROPS.relation, { id: 'rr', name: 'R', type: 'rollup', config }]);
    expect(ok(roll({ relation: 'ilgili01', target: 'adet0001', function: 'average' })).properties[2]!.config)
      .toEqual({ relation: 'ilgili01', target: 'adet0001', function: 'average' });
    expect(ok(roll({ relation: 'ilgili01', target: 'title' })).properties[2]!.config)
      .toEqual({ relation: 'ilgili01', target: 'title', function: 'show_original' });
    expect(refusal(roll({ relation: 'yok', target: 'adet0001', function: 'sum' })).code).toBe('property_not_found');
    expect(refusal(roll({ relation: 'ilgili01', target: 'yok', function: 'sum' })).code).toBe('property_not_found');
    expect(refusal(roll({ relation: 'title', target: 'adet0001', function: 'sum' })).code).toBe('invalid_schema');
    expect(refusal(roll({ relation: 'ilgili01', target: 'onayli01', function: 'sum' })).code).toBe('invalid_schema');
    expect(refusal(roll({ relation: 'ilgili01', target: 'adet0001', function: 'median_of_medians' })).code).toBe('invalid_schema');
  });

  it('checks sub_items against two relation properties of the schema', () => {
    const parent = { id: 'ust00001', name: 'Üst öğe', type: 'relation', config: { target: DB_ID, partner: 'alt00001', limit: 1 } };
    const children = { id: 'alt00001', name: 'Alt öğeler', type: 'relation', config: { target: DB_ID, partner: 'ust00001', limit: null } };
    expect(ok(input([titleProp, parent, children], { parent: 'ust00001', children: 'alt00001' })).sub_items)
      .toEqual({ parent: 'ust00001', children: 'alt00001' });
    expect(refusal(input([titleProp, parent, children], { parent: 'ust00001', children: 'yok' })).code).toBe('invalid_schema');
    expect(refusal(input([titleProp, parent], { parent: 'ust00001', children: 'ust00001' })).code).toBe('invalid_schema');
  });

  it('names keep emoji and Turkish letters and are trimmed', () => {
    const s = ok(input([
      { id: 'title', name: '  Görev adı 🚀  ', type: 'title' },
      { id: 'sec', name: '\tİş türü ', type: 'select', config: { options: [{ id: 'o1', name: '  Çağrı 📞 ' }] } },
    ]));
    expect(s.properties[0]!.name).toBe('Görev adı 🚀');
    expect(s.properties[1]!.name).toBe('İş türü');
    expect((s.properties[1]!.config as { options: { name: string }[] }).options[0]!.name).toBe('Çağrı 📞');
    // Invisible characters are dropped and names are NFC, as the Worker's cleanLabel (plus NFC).
    const clean = ok(input([
      { id: 'title', name: 'Du\u200Brum\u202E', type: 'title' },
      { id: 'is', name: 'I\u0307ş', type: 'select', config: { options: [{ id: 'o1', name: 'Çag\u0306rı\u00AD' }] } },
    ]));
    expect(clean.properties.map((p) => p.name)).toEqual(['Durum', 'İş']);
    expect((clean.properties[1]!.config as { options: { name: string }[] }).options[0]!.name).toBe('Çağrı');
    // Names that look the same are the same name.
    expect(refusal(input([titleProp, { id: 'a', name: 'İş', type: 'checkbox' }, { id: 'b', name: 'I\u0307ş\u200B', type: 'checkbox' }])).code)
      .toBe('property_name_taken');
    expect(refusal(input([{ id: 'title', name: '\u200B\u202E', type: 'title' }])).code).toBe('invalid_schema');
    // 200 characters counted by code point: 200 emoji fit, 201 do not.
    expect(ok(input([{ id: 'title', name: '🚀'.repeat(200), type: 'title' }])).properties[0]!.name).toBe('🚀'.repeat(200));
    expect(refusal(input([{ id: 'title', name: '🚀'.repeat(201), type: 'title' }])).code).toBe('invalid_schema');
  });
});

describe('rollup result types', () => {
  const p = (type: PropertyDef['type']): PropertyDef => PROPS[type];

  it('gives the result type of each function over a target', () => {
    expect(rollupResultType('sum', p('number'), 'number')).toBe('number');
    expect(rollupResultType('earliest_date', p('date'), 'date')).toBe('date');
    expect(rollupResultType('show_original', p('select'), 'text')).toEqual({ list: 'text' });
    expect(rollupResultType('count_per_group', p('status'), 'text')).toBe('groups');
    expect(rollupResultType('sum', p('checkbox'), 'boolean')).toBeNull();
    expect(rollupResultType('date_range', p('date'), 'date')).toBe('number');
    expect(rollupResultType('show_unique', p('relation'), { list: { page: DB_ID } })).toEqual({ list: { page: DB_ID } });
    expect(rollupResultType('show_original', p('multi_select'), { list: 'text' })).toEqual({ list: 'text' });
  });

  it('types a formula target by the row of its result type', () => {
    expect(rollupResultType('sum', p('formula'), 'number')).toBe('number');
    expect(rollupResultType('sum', p('formula'), 'text')).toBeNull();
    expect(rollupResultType('latest_date', p('formula'), 'date')).toBe('date');
    expect(rollupResultType('checked', p('formula'), 'boolean')).toBe('number');
    expect(rollupResultType('count', p('formula'), { list: 'number' })).toBe('number');
    expect(rollupResultType('sum', p('formula'), { list: 'number' })).toBeNull();
  });

  it('ROLLUP_FUNCTIONS_BY_TYPE.rollup is empty and every listed (type, function) pair has a non-null result type', () => {
    expect(ROLLUP_FUNCTIONS).toHaveLength(24);
    expect(ROLLUP_FUNCTIONS_BY_TYPE.rollup).toEqual([]);
    const formulaTypes: Record<string, FType> = { number: 'number', rich_text: 'text', checkbox: 'boolean', date: 'date' };
    for (const type of PROPERTY_TYPES) {
      for (const fn of ROLLUP_FUNCTIONS_BY_TYPE[type]) {
        if (type === 'formula') {
          const anyRow = Object.entries(formulaTypes).some(([row, ft]) =>
            ROLLUP_FUNCTIONS_BY_TYPE[row as PropertyDef['type']].includes(fn) && rollupResultType(fn, p('formula'), ft) !== null);
          expect(anyRow, `formula ${fn}`).toBe(true);
        } else {
          expect(rollupResultType(fn, p(type), 'any'), `${type} ${fn}`).not.toBeNull();
        }
        expect(ROLLUP_FUNCTIONS).toContain(fn);
      }
    }
    // Functions outside a type's list do not apply.
    for (const type of PROPERTY_TYPES.filter((t) => t !== 'formula')) {
      for (const fn of ROLLUP_FUNCTIONS.filter((f) => !ROLLUP_FUNCTIONS_BY_TYPE[type].includes(f))) {
        expect(rollupResultType(fn, p(type), 'any'), `${type} ${fn}`).toBeNull();
      }
    }
  });
});

describe('people notify (F44)', () => {
  it('a missing notify is all; users and none are kept; anything else is refused', () => {
    const people = (config: unknown) => ok(input([titleProp, { id: 'kisi0001', name: 'Sorumlu', type: 'people', config }]), new Map()).properties[1]!.config;
    expect(people(undefined)).toEqual({ limit: null, notify: 'all', row_access: null });
    expect(people({ notify: 'users' })).toEqual({ limit: null, notify: 'users', row_access: null });
    expect(people({ limit: 1, notify: 'none' })).toEqual({ limit: 1, notify: 'none', row_access: null });
    expect(validateSchema(input([titleProp, { id: 'kisi0001', name: 'Sorumlu', type: 'people', config: { notify: 'groups' } }]), new Map()).ok).toBe(false);
    expect(peopleNotify({ limit: null } as PeopleConfig)).toBe('all');
    expect(peopleNotify({ limit: null, notify: 'none', row_access: null })).toBe('none');
  });
});

describe('people row_access (Plan 5b Task 1, R18/F13)', () => {
  const raw = (config: unknown) => input([titleProp, { id: 'kisi0001', name: 'Sorumlu', type: 'people', config }]);
  const people = (config: unknown) => ok(raw(config), new Map()).properties[1]!.config;

  it('people config keeps row_access and defaults it to null', () => {
    expect(people({ limit: null })).toEqual({ limit: null, notify: 'all', row_access: null });
    expect(people({ row_access: 'edit' })).toEqual({ limit: null, notify: 'all', row_access: 'edit' });
    expect(people({ row_access: null })).toEqual({ limit: null, notify: 'all', row_access: null });
    for (const level of ['view', 'comment', 'edit_content', 'edit', 'full'] as const) expect(people({ row_access: level })).toMatchObject({ row_access: level });
    for (const bad of ['none', 'owner', 1, true, {}]) {
      expect(validateSchema(raw({ row_access: bad }), new Map()), JSON.stringify(bad)).toEqual({ ok: false, code: 'invalid_schema' });
    }
  });

  it('normalizing keeps notify', () => {
    expect(people({ notify: 'none', row_access: 'view' })).toEqual({ limit: null, notify: 'none', row_access: 'view' });
  });

  it('isGrantLevel accepts every level but none', () => {
    expect(['view', 'comment', 'edit_content', 'edit', 'full'].every(isGrantLevel)).toBe(true);
    expect([undefined, null, 'none', 'owner', 3].some(isGrantLevel)).toBe(false);
  });
});

describe('rowAccessChanged and rowAccessSpec (Plan 5b Task 5)', () => {
  const person = (id: string, row_access: unknown, type = 'people') => ({ id, name: id, type, config: type === 'people' ? { row_access } : {} });
  const make = (...props: unknown[]) => ok(input([titleProp, ...props]), new Map());

  it('rowAccessSpec lists the granting people properties in schema order, null for none', () => {
    expect(rowAccessSpec(make())).toBeNull();
    expect(rowAccessSpec(make(person('kisi0001', null)))).toBeNull();
    expect(rowAccessSpec(make(person('kisi0001', 'edit')))).toEqual([['kisi0001', 'edit']]);
    expect(rowAccessSpec(make(person('kisi0001', 'view'), { id: 'metin001', name: 'M', type: 'rich_text' }, person('kisi0002', 'full')))).toEqual([['kisi0001', 'view'], ['kisi0002', 'full']]);
  });

  it('rowAccessChanged: a level change, a new granting property, an unset one', () => {
    const none = make(person('kisi0001', null));
    const view = make(person('kisi0001', 'view'));
    const edit = make(person('kisi0001', 'edit'));
    expect(rowAccessChanged(none, none)).toBe(false);
    expect(rowAccessChanged(view, view)).toBe(false);
    expect(rowAccessChanged(none, view)).toBe(true);
    expect(rowAccessChanged(view, edit)).toBe(true);
    expect(rowAccessChanged(view, none)).toBe(true);
    // new in `after`: only a granting one counts
    expect(rowAccessChanged(make(), make(person('kisi0009', 'view')))).toBe(true);
    expect(rowAccessChanged(make(), make(person('kisi0009', null)))).toBe(false);
    // limit and notify never count
    expect(rowAccessChanged(view, make({ ...person('kisi0001', 'view'), config: { row_access: 'view', limit: 1, notify: 'none' } }))).toBe(false);
  });

  it('a deleted property, or one retyped away from people, is ignored (P5b-R3)', () => {
    const view = make(person('kisi0001', 'view'));
    expect(rowAccessChanged(view, make())).toBe(false);
    expect(rowAccessChanged(view, make({ id: 'kisi0001', name: 'kisi0001', type: 'rich_text' }))).toBe(false);
    // retyped TO people with row_access set: a new grant
    expect(rowAccessChanged(make({ id: 'kisi0001', name: 'x', type: 'rich_text' }), view)).toBe(true);
  });
});
