import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PropertyDef, Schema } from '@ernation/shared';
import { checkExtractFormulas, checkFormula, rewriteFormula } from '../src/transform/formula';
import { mapOptionId, writeOptionMap } from '../src/transform/options';
import { indexDataSources, transformSchema, validateExtractSchemas } from '../src/transform/schema';
import { createTransformCtx, type NotionDataSource, type TransformCtx } from '../src/transform/context';
import { DB_PROJ, DB_TASKS, DS_OUT, DS_PROJ, DS_TASKS, OPT, PROJECTS, TASKS, ZERO } from './fixtures/notion-databases';

// Task 8: Notion data source schemas → Plan 4 schemas in two phases (F3), option ids (F2), names
// (F12), formulas (F13, F14), unique ids (F11) and display defaults (F53).

function ctxFor(list: NotionDataSource[], extra: Partial<TransformCtx> = {}): TransformCtx {
  const ctx = createTransformCtx({ origin: 'https://ernation.test', ...extra });
  indexDataSources(list, ctx);
  return ctx;
}
const prop = (s: Schema, id: string) => s.properties.find((p) => p.id === id);
const items = (ctx: TransformCtx, what: string) => ctx.report.items().filter((i) => i.what === what);

/** A one-database data source with the given properties (a title is added). */
function ds(id: string, db: string, properties: NotionDataSource['properties']): NotionDataSource {
  return { object: 'data_source', id, parent: { type: 'database_id', database_id: db }, properties: { Ad: { id: 'title', name: 'Ad', type: 'title', title: {} }, ...properties } };
}

describe('transformSchema', () => {
  it('every fixture property type maps with Notion\'s property ids', () => {
    const ctx = ctxFor([TASKS, PROJECTS]);
    const { full, uidPrefix } = transformSchema(TASKS, ctx);
    const types = Object.fromEntries(full.properties.map((p) => [p.id, p.type]));
    expect(types).toEqual({
      title: 'title', 'nt%3Ax': 'rich_text', 'pr%40c': 'number', sel1: 'select', ms1: 'multi_select', st1: 'status', cb1: 'checkbox', dt1: 'date', url1: 'url',
      em1: 'email', ph1: 'phone', pp1: 'people', fl1: 'files', rel1: 'relation', rel2: 'relation', ru1: 'rollup', fx1: 'formula', fx2: 'formula', uid1: 'unique_id',
      ct1: 'created_time', cby1: 'created_by', et1: 'last_edited_time', pl1: 'place',
    });
    expect(prop(full, 'pr%40c')!.config).toMatchObject({ format: 'euro' });
    expect(prop(full, 'st1')!.config).toMatchObject({
      groups: [
        { id: 'to_do', option_ids: [mapOptionId(OPT.todo), mapOptionId(OPT.blocked)] },
        { id: 'in_progress', option_ids: [mapOptionId(OPT.doing)] },
        { id: 'complete', option_ids: [mapOptionId(OPT.done)] },
      ],
      default: mapOptionId(OPT.todo),
    });
    expect(prop(full, 'rel1')!.config).toEqual({ target: DB_PROJ, partner: 'back1', limit: null });
    expect(prop(full, 'rel2')!.config).toEqual({ target: DB_PROJ, partner: null, limit: null });
    expect(prop(full, 'ru1')!.config).toEqual({ relation: 'rel1', target: 'pcb', function: 'checked' });
    expect(prop(full, 'fx1')!.config).toEqual({ expression: 'prop("Fiyat") > 100' });
    expect(prop(full, 'fx2')!.config).toEqual({ expression: 'prop("Projeler").map(current.prop("Proje")).join(", ")' });
    expect(prop(full, 'uid1')!.config).toEqual({ prefix: 'GRV' });
    expect(uidPrefix).toBe('GRV');
    // The button is skipped and reported.
    expect(items(ctx, 'property:button')).toEqual([{ kind: 'unsupported', object: DB_TASKS, what: 'property:button', detail: 'btn1' }]);
  });

  it('names with ①, emoji and "·" survive cleanName unchanged; a trailing space and a format character are cleaned and reported name:normalized', () => {
    const src = ds('e3000000-0000-4000-8000-000000000003', 'd3000000-0000-4000-8000-000000000003', {
      'Notlar ': { id: 'n1', name: 'Notlar ', type: 'rich_text', rich_text: {} },
      'Fi​yat': { id: 'n2', name: 'Fi​yat', type: 'number', number: { format: 'number' } },
      '① Sıra': { id: 'n3', name: '① Sıra', type: 'number', number: { format: 'number' } },
      '🚀 Hız·Seviye': { id: 'n4', name: '🚀 Hız·Seviye', type: 'select', select: { options: [{ id: 'o1', name: 'Yavaş‎', color: 'blue' }] } },
    });
    const ctx = ctxFor([src]);
    const { full } = transformSchema(src, ctx);
    expect(full.properties.map((p) => p.name)).toEqual(['Ad', 'Notlar', 'Fiyat', '① Sıra', '🚀 Hız·Seviye']);
    expect((prop(full, 'n4')!.config as { options: { name: string }[] }).options[0]!.name).toBe('Yavaş');
    expect(items(ctx, 'name:normalized').map((i) => i.detail)).toEqual(['n1', 'n2', 'n4:o1']);
  });

  it('an empty name becomes Adsız 1', () => {
    const src = ds('e4000000-0000-4000-8000-000000000004', 'd4000000-0000-4000-8000-000000000004', {
      '   ': { id: 'e1', name: '   ', type: 'checkbox', checkbox: {} },
      '​': { id: 'e2', name: '​', type: 'checkbox', checkbox: {} },
    });
    const ctx = ctxFor([src]);
    const { full } = transformSchema(src, ctx);
    expect(full.properties.map((p) => p.name)).toEqual(['Ad', 'Adsız 1', 'Adsız 2']);
    expect(items(ctx, 'name:empty').map((i) => i.detail)).toEqual(['e1', 'e2']);
  });

  it('UUID option ids become n + 32 hex and non-UUID ids are kept', () => {
    expect(mapOptionId(OPT.high)).toBe('n1f2e3d4c5b6a49788a9b0c1d2e3f4a5b');
    expect(mapOptionId(OPT.high.toUpperCase())).toBe('n1f2e3d4c5b6a49788a9b0c1d2e3f4a5b');
    expect(mapOptionId(OPT.mid)).toBe('kXo~');
    const ctx = ctxFor([TASKS, PROJECTS]);
    const { full } = transformSchema(TASKS, ctx);
    expect((prop(full, 'sel1')!.config as { options: { id: string }[] }).options.map((o) => o.id)).toEqual([mapOptionId(OPT.high), 'kXo~', mapOptionId(OPT.low)]);
    expect(ctx.options.get(OPT.high)).toBe('n1f2e3d4c5b6a49788a9b0c1d2e3f4a5b');
    expect(ctx.options.get(OPT.mid)).toBe('kXo~');
    // Once per property whose ids changed: select, multi_select and status.
    expect(items(ctx, 'option:id_mapped').map((i) => i.detail)).toEqual(['sel1', 'ms1', 'st1']);
  });

  it('the option map is saved to map/options.json', () => {
    const ctx = ctxFor([TASKS, PROJECTS]);
    transformSchema(TASKS, ctx);
    const dir = mkdtempSync(join(tmpdir(), 'migrate-options-'));
    try {
      const saved = JSON.parse(readFileSync(writeOptionMap(dir, ctx.options), 'utf8')) as Record<string, string>;
      expect(saved[OPT.high]).toBe(mapOptionId(OPT.high));
      expect(saved[OPT.mid]).toBe('kXo~');
      expect(Object.keys(saved)).toHaveLength(ctx.options.size);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a relation to a data source outside the extract is dropped with relation:target_missing and its rollup is reported with it', () => {
    const ctx = ctxFor([TASKS, PROJECTS]);
    const { full } = transformSchema(PROJECTS, ctx);
    expect(full.properties.map((p) => p.id)).toEqual(['title', 'pcb', 'back1', 'outf']);
    expect(ctx.report.items().filter((i) => i.what === 'relation:target_missing' || i.what === 'formula:reads_dropped')).toEqual([
      { kind: 'dropped', object: DB_PROJ, what: 'relation:target_missing', detail: `out1→${DS_OUT}` },
      { kind: 'dropped', object: DB_PROJ, what: 'relation:target_missing', detail: 'outr:out1' },
      { kind: 'dropped', object: DB_PROJ, what: 'formula:reads_dropped', detail: 'outf:out1' },
    ]);
    // The formula that read it stays, without its expression.
    expect(prop(full, 'outf')!.config).toEqual({ expression: '' });
  });

  it('phaseA has no relation or rollup properties', () => {
    const ctx = ctxFor([TASKS, PROJECTS]);
    const { phaseA, full } = transformSchema(TASKS, ctx);
    expect(phaseA.properties.some((p) => p.type === 'relation' || p.type === 'rollup')).toBe(false);
    expect(phaseA.properties.map((p) => p.id)).toEqual(full.properties.filter((p) => p.type !== 'relation' && p.type !== 'rollup').map((p) => p.id));
    expect(phaseA.sub_items).toBeNull();
  });

  it('status default, number display and relation limit take Plan 4 defaults and are reported schema:default', () => {
    const ctx = ctxFor([TASKS, PROJECTS], { inventory: { templates: [], date_formats: { dt1: 'dmy' } } });
    const { full } = transformSchema(TASKS, ctx);
    expect(prop(full, 'pr%40c')!.config).toEqual({ format: 'euro', decimals: null, show_as: 'number', color: 'green', divide_by: 100 });
    expect(prop(full, 'dt1')!.config).toEqual({ date_format: 'dmy', time_format: '24' });
    expect(prop(full, 'ct1')!.config).toEqual({ date_format: 'full', time_format: '24' });
    const details = items(ctx, 'schema:default').map((i) => i.detail);
    expect(details).toEqual(['pr%40c:number', 'st1:status', 'rel1:relation', 'rel2:relation', 'ct1:date', 'et1:date']);
    expect(items(ctx, 'schema:default').every((i) => i.kind === 'mapped' && i.object === DB_TASKS)).toBe(true);
  });

  it('a prefix the user picked in preflight replaces Notion\'s and is reported uid:prefix_changed', () => {
    const ctx = ctxFor([TASKS, PROJECTS], { uidPrefixes: new Map([[DB_TASKS, 'GOREV']]) });
    const { full, uidPrefix } = transformSchema(TASKS, ctx);
    expect(prop(full, 'uid1')!.config).toEqual({ prefix: 'GOREV' });
    expect(uidPrefix).toBe('GOREV');
    expect(items(ctx, 'uid:prefix_changed')).toEqual([{ kind: 'mapped', object: DB_TASKS, what: 'uid:prefix_changed', detail: 'GRV→GOREV' }]);
  });

  it('a rollup with a function ErNation lacks is skipped and reported rollup:unknown_function', () => {
    const src = ds('e5000000-0000-4000-8000-000000000005', 'd5000000-0000-4000-8000-000000000005', {
      Self: { id: 's1', name: 'Self', type: 'relation', relation: { data_source_id: 'e5000000-0000-4000-8000-000000000005', type: 'single_property', single_property: {} } },
      Mod: { id: 'm1', name: 'Mod', type: 'rollup', rollup: { relation_property_id: 's1', rollup_property_id: 'title', function: 'mode' } },
    });
    const ctx = ctxFor([src]);
    const { full } = transformSchema(src, ctx);
    expect(full.properties.map((p) => p.id)).toEqual(['title', 's1']);
    expect(items(ctx, 'rollup:unknown_function')).toEqual([{ kind: 'unsupported', object: 'd5000000-0000-4000-8000-000000000005', what: 'rollup:unknown_function', detail: 'm1:mode' }]);
  });
});

describe('why a property goes (review minors 1, 4, 9)', () => {
  const DB = 'd6000000-0000-4000-8000-000000000006';
  const DS = 'e6000000-0000-4000-8000-000000000006';

  it('a formula reading a rollup with an unknown function, and a rollup over a button, are reported for that reason', () => {
    const src = ds(DS, DB, {
      Self: { id: 's1', name: 'Self', type: 'relation', relation: { data_source_id: DS, type: 'single_property', single_property: {} } },
      Mod: { id: 'm1', name: 'Mod', type: 'rollup', rollup: { relation_property_id: 's1', rollup_property_id: 'title', function: 'mode' } },
      Onay: { id: 'b1', name: 'Onay', type: 'button', button: {} },
      Onaylar: { id: 'r2', name: 'Onaylar', type: 'rollup', rollup: { relation_property_id: 's1', rollup_property_id: 'b1', function: 'count' } },
      Kaç: { id: 'f1', name: 'Kaç', type: 'formula', formula: { expression: `{{notion:block_property:m1:${ZERO}:x}}` } },
    });
    const ctx = ctxFor([src]);
    const { full } = transformSchema(src, ctx);
    expect(full.properties.map((p) => p.id)).toEqual(['title', 's1', 'f1']);
    expect(ctx.report.items().filter((i) => i.what !== 'schema:default')).toEqual([
      { kind: 'unsupported', object: DB, what: 'rollup:unknown_function', detail: 'm1:mode' },
      { kind: 'unsupported', object: DB, what: 'property:button', detail: 'b1' },
      { kind: 'unsupported', object: DB, what: 'property:button', detail: 'r2:b1' },
      { kind: 'dropped', object: DB, what: 'formula:reads_dropped', detail: 'f1:m1' },
    ]);
  });

  // Task 11b (rehearsal): Notion writes a rollup's relation and target ids decoded (`{;}w`) while
  // the properties themselves carry the URL-encoded id (`%7B%3B%7Dw`).
  it('a rollup naming its relation and target in the other URL encoding is kept, with the properties\' own ids', () => {
    const src = ds(DS, DB, {
      Kaynak: { id: '%7B%3B%7Dw', name: 'Kaynak', type: 'relation', relation: { data_source_id: DS, type: 'single_property', single_property: {} } },
      Onay: { id: 'B%5Et', name: 'Onay', type: 'checkbox', checkbox: {} },
      Adet: { id: 'r1', name: 'Adet', type: 'rollup', rollup: { relation_property_id: '{;}w', rollup_property_id: 'title', function: 'count' } },
      Onaylı: { id: 'r2', name: 'Onaylı', type: 'rollup', rollup: { relation_property_id: '{;}w', rollup_property_id: 'B^t', function: 'checked' } },
      Fark: { id: 'f1', name: 'Fark', type: 'formula', formula: { expression: 'abs(prop("Onaylı") * 2 - prop("Adet"))' } },
    });
    const ctx = ctxFor([src]);
    const { full } = transformSchema(src, ctx);
    expect(prop(full, 'r1')!.config).toEqual({ relation: '%7B%3B%7Dw', target: 'title', function: 'count' });
    expect(prop(full, 'r2')!.config).toEqual({ relation: '%7B%3B%7Dw', target: 'B%5Et', function: 'checked' });
    expect(items(ctx, 'relation:target_missing')).toEqual([]);
    expect(checkFormula((prop(full, 'f1')!.config as { expression: string }).expression, full, { db: DB, schemas: new Map([[DB, full]]) })).toEqual({ ok: true });
  });

  it('a formula in plain prop("…") form reading a property that goes is kept without its expression and reported for that reason', () => {
    const src = ds(DS, DB, {
      Onay: { id: 'b1', name: 'Onay', type: 'button', button: {} },
      Puan: { id: 'p1', name: 'Puan', type: 'number', number: { format: 'number' } },
      Kaç: { id: 'f1', name: 'Kaç', type: 'formula', formula: { expression: 'prop("Puan") + [1].map(current.prop("Onay")).length() + prop("Onay").length()' } },
      İyi: { id: 'f2', name: 'İyi', type: 'formula', formula: { expression: 'prop("Puan") * 2' } },
    });
    const ctx = ctxFor([src]);
    const { full } = transformSchema(src, ctx);
    expect(prop(full, 'f1')!.config).toEqual({ expression: '' });
    expect(prop(full, 'f2')!.config).toEqual({ expression: 'prop("Puan") * 2' });
    expect(ctx.report.items().filter((i) => i.what === 'property:button' || i.what === 'formula:reads_dropped')).toEqual([
      { kind: 'unsupported', object: DB, what: 'property:button', detail: 'b1' },
      { kind: 'dropped', object: DB, what: 'formula:reads_dropped', detail: 'f1:b1' },
    ]);
  });

  it('a property type ErNation does not know is skipped and reported property:unknown', () => {
    const src = ds(DS, DB, { Yeni: { id: 'n1', name: 'Yeni', type: 'hologram', hologram: {} } });
    const ctx = ctxFor([src]);
    expect(transformSchema(src, ctx).full.properties.map((p) => p.id)).toEqual(['title']);
    expect(items(ctx, 'property:unknown')).toEqual([{ kind: 'unsupported', object: DB, what: 'property:unknown', detail: 'n1:hologram' }]);
  });

  it('two options with one cleaned name are a warning for preflight', () => {
    const src = ds(DS, DB, { Tür: { id: 't1', name: 'Tür', type: 'select', select: { options: [{ id: 'o1', name: 'Hata', color: 'red' }, { id: 'o2', name: 'Hata ', color: 'blue' }] } } });
    const ctx = ctxFor([src]);
    expect(transformSchema(src, ctx).warnings).toEqual(['option_name_taken:t1:o2']);
  });
});

describe('validateExtractSchemas', () => {
  const A = 'da000000-0000-4000-8000-00000000000a';
  const B = 'db000000-0000-4000-8000-00000000000b';
  const C = 'dc000000-0000-4000-8000-00000000000c';
  const title: PropertyDef = { id: 'title', name: 'Ad', type: 'title', config: {} };
  const rel = (id: string, target: string, partner: string | null): PropertyDef => ({ id, name: `İlişki ${id}`, type: 'relation', config: { target, partner, limit: null } });

  it('validateExtractSchemas accepts a three-database cycle and refuses a rollup of a rollup', () => {
    const cycle = new Map<string, Schema>([
      [A, { properties: [title, rel('ab', B, 'ba'), rel('ac', C, null)], sub_items: null }],
      [B, { properties: [title, rel('ba', A, 'ab'), rel('bc', C, 'cb')], sub_items: null }],
      [C, { properties: [title, rel('cb', B, 'bc'), { id: 'n', name: 'Sayı', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'green', divide_by: 100 } }], sub_items: null }],
    ]);
    expect(validateExtractSchemas(cycle)).toEqual({ ok: true, refused: [] });

    const broken = new Map(cycle);
    broken.set(B, { properties: [...cycle.get(B)!.properties, { id: 'rb', name: 'Toplam', type: 'rollup', config: { relation: 'bc', target: 'n', function: 'sum' } }], sub_items: null });
    broken.set(A, { properties: [...cycle.get(A)!.properties, { id: 'rr', name: 'Toplamın toplamı', type: 'rollup', config: { relation: 'ab', target: 'rb', function: 'sum' } }], sub_items: null });
    expect(validateExtractSchemas(broken)).toEqual({ ok: false, refused: [{ db: A, property: 'rr', code: 'rollup_of_rollup' }] });
  });

  it('a relation to a database outside its component is refused', () => {
    const lone = new Map<string, Schema>([[A, { properties: [title, rel('ax', 'dd000000-0000-4000-8000-00000000000d', null)], sub_items: null }]]);
    expect(validateExtractSchemas(lone)).toEqual({ ok: false, refused: [{ db: A, property: 'ax', code: 'invalid_schema' }] });
  });

  it('the fixture databases validate together', () => {
    const ctx = ctxFor([TASKS, PROJECTS]);
    const schemas = new Map([
      [DB_TASKS, transformSchema(TASKS, ctx).full],
      [DB_PROJ, transformSchema(PROJECTS, ctx).full],
    ]);
    expect(validateExtractSchemas(schemas)).toEqual({ ok: true, refused: [] });
    // Their rewritten formulas, the cross-database map(current) one included, pass the strict check.
    expect(checkExtractFormulas(schemas, ctx)).toEqual([]);
  });
});

describe('rewriteFormula', () => {
  const names: Record<string, Record<string, string>> = { [ZERO]: { AbCdEf: 'Puan Toplamı', q: 'Ad "takma"' }, [DS_PROJ]: { title: 'Proje' } };
  const resolve = (ds: string, prop: string) => names[ds]?.[prop] ?? null;

  it('rewrites a token to prop() with the cleaned name', () => {
    expect(rewriteFormula(`{{notion:block_property:AbCdEf:${ZERO}:aaaa}} > 0`, resolve)).toEqual({ ok: true, text: 'prop("Puan Toplamı") > 0' });
  });

  it('a formula reading a related database\'s property through map(current) rewrites to that property\'s name', () => {
    const ctx = ctxFor([TASKS, PROJECTS]);
    const expr = TASKS.properties['Proje adları']!.formula as { expression: string };
    const { full } = transformSchema(TASKS, ctx);
    expect(prop(full, 'fx2')!.config).toEqual({ expression: 'prop("Projeler").map(current.prop("Proje")).join(", ")' });
    expect(rewriteFormula(`{{notion:block_property:rel1:${ZERO}:x}}.map(current.{{notion:block_property:title:${DS_PROJ}:x}})`, (d, p) => (d === ZERO && p === 'rel1' ? 'Projeler' : resolve(d, p)))).toEqual({
      ok: true,
      text: 'prop("Projeler").map(current.prop("Proje"))',
    });
    expect(expr.expression).toContain(DS_PROJ);
  });

  it('a name with a quote is escaped', () => {
    expect(rewriteFormula(`length({{notion:block_property:q:${ZERO}:x}})`, resolve)).toEqual({ ok: true, text: 'length(prop("Ad \\"takma\\""))' });
  });

  it('an unknown pair → ok false with the pair', () => {
    expect(rewriteFormula(`{{notion:block_property:zz:${DS_TASKS}:x}} + {{notion:block_property:AbCdEf:${ZERO}:x}}`, resolve)).toEqual({ ok: false, unknown: [{ dataSourceId: DS_TASKS, propId: 'zz' }] });
  });

  // Task 11b (rehearsal): the API gives formulas as `prop("<Notion name>")`, not as tokens. A name
  // ErNation cleans (invisible characters, outer spaces) is rewritten to the cleaned name, in the
  // formula's own row and through `current` alike; other text stays as typed.
  it('a plain prop("…") name that cleaning changes is rewritten to the cleaned name', () => {
    expect(rewriteFormula('prop("Puan\u200b ") + prop("Ad").length() + [1].map(current.prop(" Toplam")).length()', resolve)).toEqual({
      ok: true,
      text: 'prop("Puan") + prop("Ad").length() + [1].map(current.prop("Toplam")).length()',
    });
    expect(rewriteFormula('"prop(\" x\")" + prop( "x" )', resolve)).toEqual({ ok: true, text: '"prop(\" x\")" + prop( "x" )' });
  });

  it('a formula in plain prop("…") form whose property name is cleaned passes the strict check', () => {
    const src = ds('e7000000-0000-4000-8000-000000000007', 'd7000000-0000-4000-8000-000000000007', {
      Puan: { id: 'p1', name: ' Puan\u200b', type: 'number', number: { format: 'number' } },
      Çift: { id: 'f1', name: 'Çift', type: 'formula', formula: { expression: 'prop(" Puan\u200b") * 2' } },
    });
    const ctx = ctxFor([src]);
    const { full } = transformSchema(src, ctx);
    expect(prop(full, 'f1')!.config).toEqual({ expression: 'prop("Puan") * 2' });
    expect(checkFormula('prop("Puan") * 2', full)).toEqual({ ok: true });
  });

  it('text outside tokens is copied unchanged', () => {
    expect(rewriteFormula('if(true, "{{x}}", "b")  /* yorum */', resolve)).toEqual({ ok: true, text: 'if(true, "{{x}}", "b")  /* yorum */' });
  });
});

describe('checkFormula', () => {
  const schema: Schema = {
    properties: [
      { id: 'title', name: 'Ad', type: 'title', config: {} },
      { id: 'n', name: 'Not', type: 'rich_text', config: {} },
      { id: 'k', name: 'Kaç', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'green', divide_by: 100 } },
    ],
    sub_items: null,
  };

  it('accepts what ErNation can run and names each construct it cannot', () => {
    expect(checkFormula('if(prop("Kaç") > 2, prop("Ad"), "az")', schema)).toEqual({ ok: true });
    expect(checkFormula('prop("Kaç") +', schema)).toEqual({ ok: false, construct: 'syntax' });
    expect(checkFormula('frobnicate(prop("Kaç"))', schema)).toEqual({ ok: false, construct: 'unknown_function' });
    expect(checkFormula('1 < prop("Kaç") < 3', schema)).toEqual({ ok: false, construct: 'chained_comparison' });
    expect(checkFormula('test(prop("Not"), "(a)\\\\1")', schema)).toEqual({ ok: false, construct: 'regex_unsupported' });
  });

  it('a regex back-reference is reported formula:unsupported with its construct and no text', () => {
    const db = 'df000000-0000-4000-8000-00000000000f';
    const withFormula: Schema = { ...schema, properties: [...schema.properties, { id: 'fx', name: 'Eşleşme', type: 'formula', config: { expression: 'test(prop("Not"), "(gizli)\\\\1")' } }] };
    const ctx = createTransformCtx({ origin: 'https://ernation.test' });
    const refused = checkExtractFormulas(new Map([[db, withFormula]]), ctx);
    expect(refused).toEqual([{ db, property: 'fx', construct: 'regex_unsupported' }]);
    expect(ctx.report.items()).toEqual([{ kind: 'dropped', object: db, what: 'formula:unsupported', detail: 'fx:regex_unsupported' }]);
    expect(JSON.stringify(ctx.report.items())).not.toContain('gizli');
  });
});
