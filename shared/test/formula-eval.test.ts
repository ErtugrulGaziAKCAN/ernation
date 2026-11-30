import { describe, expect, it } from 'vitest';
import type { Computed, PropertyDef } from '../src/database';
import { SCHEMA, DB_ID, PROPS } from './fixtures/database';
import {
  compileFormula,
  createRegistry,
  createTypeEnv,
  defaultRegistry,
  FORMULA_MAX_LIST,
  renameInFormula,
  type FnSpec,
  type Registry,
} from '../src/formula';
import { OTHER, OTHER_PROPS, OWN, OWN_PROPS, RELATED, ROW, SCHEMAS, evalCtx, type Values } from './fixtures/formula';

const n = (v: number): Computed => ({ t: 'number', v });
const list = (...v: Computed[]): Computed => ({ t: 'list', v });
const pages = (...ids: string[]): Computed => list(...ids.map((v): Computed => ({ t: 'page', v })));

const VALUES: Values = {
  [ROW]: {
    db: OWN,
    props: {
      [OWN_PROPS.adet.id]: n(3),
      [OWN_PROPS.fiyat.id]: n(2.5),
      [OWN_PROPS.ilgili.id]: pages(...RELATED),
    },
  },
  [RELATED[0]]: { db: OTHER, props: { [OTHER_PROPS.puan.id]: n(4) } },
  [RELATED[1]]: { db: OTHER, props: { [OTHER_PROPS.puan.id]: n(6) } },
};

// A test-only `concat` and `range` (Task 3 owns the real library) and a volatile `simdi`.
const concat: FnSpec = {
  params: [{ list: 'any' }, { list: 'any' }],
  returns: ([a, b]) => (JSON.stringify(a) === JSON.stringify(b) ? a! : { list: 'any' }),
  run: ([a, b]) => ({ t: 'list', v: [...(a?.t === 'list' ? a.v : []), ...(b?.t === 'list' ? b.v : [])] }),
};
const range: FnSpec = {
  params: ['number'],
  returns: () => ({ list: 'number' }),
  run: ([to]) => ({ t: 'list', v: Array.from({ length: to?.t === 'number' ? to.v : 0 }, (_, i) => n(i)) }),
};
const simdi: FnSpec = { params: [], volatile: true, returns: () => 'number', run: (_args, ctx) => n(ctx.now) };

function testRegistry(): Registry {
  const r = createRegistry();
  r.register('concat', concat);
  r.register('range', range);
  r.register('simdi', simdi);
  return r;
}
const registry = testRegistry();
const env = createTypeEnv(OWN, SCHEMAS, registry);

function compiled(src: string) {
  const c = compileFormula(src, env, registry);
  if (!c.ok) throw new Error(`${src}: ${JSON.stringify(c.error)}`);
  return c.formula;
}
const run = (src: string, values: Values = VALUES) => compiled(src).run(evalCtx(values));

describe('formula evaluation', () => {
  it('let and lets bind names', () => {
    expect(run('let(x, 2, x * x)')).toEqual(n(4));
    expect(run('lets(a, 1, b, a + 1, a + b)')).toEqual(n(3));
    expect(run('let(x, 1, let(x, x + 1, x * 10))')).toEqual(n(20));
  });

  it('map binds current and index', () => {
    expect(run('[1, 2, 3].map(current * index)')).toEqual(list(n(0), n(2), n(6)));
    expect(run('map([[1, 2], [3]], current.map(current + index))')).toEqual(list(list(n(1), n(3)), list(n(3))));
    expect(compiled('[1, 2].map(current > 1)').type).toEqual({ list: 'boolean' });
    expect(compiled('true ? prop("İlgili") : []').type).toEqual({ list: { page: OTHER } });
  });

  it('reads properties of its row', () => {
    expect(run('prop("Adet") * prop("Fiyat")')).toEqual(n(7.5));
  });

  it('+ with text concatenates the formatted other side', () => {
    expect(run('"Toplam: " + 5')).toEqual({ t: 'text', v: 'Toplam: 5' });
    expect(run('true + " / " + [1, 2]')).toEqual({ t: 'text', v: 'true / 1, 2' });
    expect(compiled('1 + "a"').type).toBe('text');
  });

  it('empty values act as 0, "", [] and false', () => {
    expect(run('prop("Boş") + 1')).toEqual(n(1));
    expect(run('prop("Eski") + "x"')).toEqual({ t: 'text', v: 'x' });
    expect(run('prop("Boş") == 0')).toEqual({ t: 'boolean', v: true });
    expect(run('prop("Boş") < 1')).toEqual({ t: 'boolean', v: true });
    expect(run('[prop("Boş") * 2]')).toEqual(list(n(0)));
  });

  it('dates compare as instants: a wall time in its zone, a UTC time, a day at UTC midnight', () => {
    const date = (start: string, tz: string | null): Computed => ({ t: 'date', v: { start, end: null, tz } });
    const values: Values = {
      [ROW]: { db: OWN, props: { [OWN_PROPS.sonTarih.id]: date('2026-12-01T01:00', 'Europe/Istanbul'), [OWN_PROPS.ilgili.id]: pages(...RELATED) } },
      [RELATED[0]]: { db: OTHER, props: { [OTHER_PROPS.tarih.id]: date('2026-11-30T23:30', null) } },
      [RELATED[1]]: { db: OTHER, props: { [OTHER_PROPS.tarih.id]: date('2026-11-30', null) } },
    };
    // 2026-12-01 01:00 in Istanbul is 2026-11-30 22:00 UTC.
    expect(run('let(a, prop("Son tarih"), prop("İlgili").map(current.prop("Tarih") < a))', values))
      .toEqual(list({ t: 'boolean', v: false }, { t: 'boolean', v: true }));
  });

  it('division and remainder by zero are empty', () => {
    expect(run('1 / 0')).toEqual({ t: 'empty' });
    expect(run('1 % 0')).toEqual({ t: 'empty' });
  });

  it('follows a relation with current.prop', () => {
    expect(run('prop("İlgili").map(current.prop("Puan"))')).toEqual(list(n(4), n(6)));
    const f = compiled('prop("İlgili").map(current.prop("Puan"))');
    expect(f.type).toEqual({ list: 'number' });
    // A related row the reader cannot open reads as empty.
    const { [RELATED[1]]: _hidden, ...hidden } = VALUES;
    expect(run('prop("İlgili").map(current.prop("Puan"))', hidden)).toEqual(list(n(4), { t: 'empty' }));
  });

  it('an error value from a property passes through', () => {
    const values: Values = { [ROW]: { db: OWN, props: { [OWN_PROPS.adet.id]: { t: 'error', code: 'cycle' } } } };
    expect(run('prop("Adet") * 2 + 1', values)).toEqual({ t: 'error', code: 'cycle' });
  });

  it('deps list own properties, properties read through relations, and volatility', () => {
    expect(compiled('prop("İlgili").map(current.prop("Puan"))').deps).toEqual({
      props: [OWN_PROPS.ilgili.id],
      via: [{ relation: OWN_PROPS.ilgili.id, db: OTHER, props: [OTHER_PROPS.puan.id] }],
      volatile: false,
    });
    expect(compiled('prop("A") * 2').deps).toEqual({ props: [OWN_PROPS.a.id], via: [], volatile: false });
    expect(compiled('prop("A") + prop("A") + simdi()').deps).toEqual({ props: [OWN_PROPS.a.id], via: [], volatile: true });
    expect(compiled('let(r, prop("İlgili"), r.map(current.prop("Puan") + current.prop("Eski")))').deps.via).toEqual([
      { relation: OWN_PROPS.ilgili.id, db: OTHER, props: [OTHER_PROPS.puan.id, OTHER_PROPS.eski.id] },
    ]);
  });

  it('budget and depth limits end evaluation with too_complex', () => {
    const big: Values = { [ROW]: { db: OWN, props: { [OWN_PROPS.ilgili.id]: pages(...Array.from({ length: FORMULA_MAX_LIST + 1 }, (_, i) => `p${i}`)) } } };
    expect(run('prop("İlgili").map(current)', big)).toEqual({ t: 'error', code: 'too_complex' });
    expect(run(`range(${FORMULA_MAX_LIST}).map(index)`)).toMatchObject({ t: 'list' });
    expect(run(`range(${FORMULA_MAX_LIST + 1}).map(index)`)).toEqual({ t: 'error', code: 'too_complex' });
    // 300 × 300 lambda bodies of several steps each pass the step budget.
    expect(run('range(300).map(range(300).map(current * index + 1))')).toEqual({ t: 'error', code: 'too_complex' });
    // Text longer than FORMULA_MAX_TEXT.
    expect(run('let(a, "aaaaaaaaaa" + "aaaaaaaaaa", range(6000).map(a)) + ""')).toEqual({ t: 'error', code: 'too_complex' });
    expect(compileFormula(`${'['.repeat(65)}${']'.repeat(65)}`, env, registry)).toEqual({ ok: false, error: { code: 'too_complex' } });
    expect(compileFormula(`${'-'.repeat(65)}1`, env, registry)).toEqual({ ok: false, error: { code: 'too_complex' } });
  });

  it('a rollup property is typed by rollupResultType', () => {
    expect(compiled('prop("Toplam puan") + 1').type).toBe('number');
    expect(compileFormula('prop("Son tarih") + 1', env, registry)).toEqual({ ok: false, error: { code: 'type', params: { expected: 'number', got: 'date' } } });
  });

  it('every property type has its formula type', () => {
    const fixtureEnv = createTypeEnv(DB_ID, new Map([[DB_ID, SCHEMA]]), registry);
    const types = Object.fromEntries((Object.values(PROPS) as PropertyDef[]).map((p) => [p.type, fixtureEnv.propType(DB_ID, p)]));
    expect(types).toEqual({
      title: 'text',
      rich_text: 'text',
      number: 'number',
      select: 'text',
      multi_select: { list: 'text' },
      status: 'text',
      date: 'date',
      people: { list: 'person' },
      files: { list: 'text' },
      checkbox: 'boolean',
      url: 'text',
      email: 'text',
      phone: 'text',
      relation: { list: { page: DB_ID } },
      rollup: 'number',
      formula: 'number',
      unique_id: 'number',
      created_time: 'date',
      created_by: 'person',
      last_edited_time: 'date',
      last_edited_by: 'person',
      place: 'text',
    });
  });

  it('a formula that reads itself through another formula types as any instead of looping', () => {
    const f1: PropertyDef = { id: 'f1', name: 'F1', type: 'formula', config: { expression: 'prop("F2") + 1' } };
    const f2: PropertyDef = { id: 'f2', name: 'F2', type: 'formula', config: { expression: 'prop("F1") * 2' } };
    const cyclic = createTypeEnv(OWN, new Map([[OWN, { properties: [f1, f2], sub_items: null }]]), registry);
    expect(cyclic.propType(OWN, f1)).toBe('number');
  });
});

describe('renameInFormula', () => {
  const src = '[prop("Eski")].concat(prop("İlgili").map(current.prop("Eski")))';

  it('renames only the calls whose receiver is a row of the renamed database', () => {
    expect(renameInFormula(src, env, { db: OWN, from: 'Eski', to: 'Yeni' }, registry))
      .toBe('[prop("Yeni")].concat(prop("İlgili").map(current.prop("Eski")))');
    expect(renameInFormula(src, env, { db: OTHER, from: 'Eski', to: 'Yeni "ad"' }, registry))
      .toBe('[prop("Eski")].concat(prop("İlgili").map(current.prop("Yeni \\"ad\\"")))');
  });

  it('keeps comments, spacing and unrelated text', () => {
    const s = '/* prop("Eski") */  prop( "Eski" )\n\t+ "Eski"';
    expect(renameInFormula(s, env, { db: OWN, from: 'Eski', to: 'Yeni' }, registry)).toBe('/* prop("Eski") */  prop( "Yeni" )\n\t+ "Eski"');
  });

  it('leaves text that does not parse unchanged', () => {
    expect(renameInFormula('prop("Eski") +', env, { db: OWN, from: 'Eski', to: 'Yeni' }, registry)).toBe('prop("Eski") +');
  });
});

describe('registries', () => {
  it('registering a name twice throws', () => {
    const r = createRegistry();
    expect(r.get('map')).toBeDefined();
    expect(() => r.register('map', concat)).toThrow();
  });

  it('a test registry leaves defaultRegistry unchanged', () => {
    expect(defaultRegistry.get('concat')).not.toBe(concat);
    expect(defaultRegistry.get('simdi')).toBeUndefined();
    expect(compileFormula('simdi()', createTypeEnv(OWN, SCHEMAS), defaultRegistry)).toEqual({ ok: false, error: { code: 'unknown_function', params: { name: 'simdi' } } });
  });
});
