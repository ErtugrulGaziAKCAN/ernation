import { describe, expect, it } from 'vitest';
import type { Computed, PropertyDef } from '../src/database';
import { SCHEMA, DB_ID, PROPS } from './fixtures/database';
import { formatDateValue } from '../src/database/display';
import { calendarSpan, dayKey, shownSpan } from '../src/database/dates';
import {
  compileFormula,
  createRegistry,
  createTypeEnv,
  defaultRegistry,
  FORMULA_MAX_LIST,
  FORMULA_STEP_BUDGET,
  newEvalCtx,
  renameInFormula,
  type FnSpec,
  type Registry,
} from '../src/formula';
import { OTHER, OTHER_PROPS, OWN, OWN_PROPS, RELATED, ROW, SCHEMAS, THIRD, THIRD_PROPS, evalCtx, type Values } from './fixtures/formula';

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
// Failures thrown from inside a function: a bug (an invalid date) and two kinds of stack overflow.
const bozuk: FnSpec = { params: [], returns: () => 'number', run: () => n(new Date(Number.NaN).toISOString().length) };
const derin: FnSpec = { params: [], returns: () => 'number', run: function deep(): Computed { return deep(); } };
const firefox: FnSpec = {
  params: [],
  returns: () => 'number',
  run: () => {
    throw Object.assign(new Error('too much recursion'), { name: 'InternalError' });
  },
};

function testRegistry(): Registry {
  const r = createRegistry();
  r.register('concat', concat);
  r.register('range', range);
  r.register('simdi', simdi);
  r.register('bozuk', bozuk);
  r.register('derin', derin);
  r.register('firefox', firefox);
  return r;
}
const registry = testRegistry();
const env = createTypeEnv(OWN, SCHEMAS, registry);

function compiled(src: string) {
  const c = compileFormula(src, env, registry);
  if (!c.ok) throw new Error(`${src}: ${JSON.stringify(c.error)}`);
  return c.formula;
}
const run = (src: string, values: Values = VALUES, tz?: string) => compiled(src).run(tz ? { ...evalCtx(values), tz } : evalCtx(values));

describe('formula evaluation', () => {
  it('let and lets bind names', () => {
    expect(run('let(x, 2, x * x)')).toEqual(n(4));
    expect(run('lets(a, 1, b, a + 1, a + b)')).toEqual(n(3));
    expect(run('let(x, 1, let(x, x + 1, x * 10))')).toEqual(n(20));
  });

  it('let takes several name/value pairs, as lets does (Notion accepts both spellings)', () => {
    expect(run('let(a, 1, b, a + 1, a + b)')).toEqual(n(3));
    expect(compileFormula('let(a, 1, b, a + b)', env, registry)).toMatchObject({ ok: false, error: { code: 'syntax' } });
    expect(compileFormula('let(a, 1, 2, 3, a)', env, registry)).toMatchObject({ ok: false, error: { code: 'syntax' } });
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

  it("dates compare as instants: a wall time in its zone, a floating time in the formula's zone (P5-R75), a day at UTC midnight", () => {
    const date = (start: string, tz: string | null): Computed => ({ t: 'date', v: { start, end: null, tz } });
    const values: Values = {
      [ROW]: { db: OWN, props: { [OWN_PROPS.sonTarih.id]: date('2026-12-01T01:00', 'Europe/Istanbul'), [OWN_PROPS.ilgili.id]: pages(...RELATED) } },
      [RELATED[0]]: { db: OTHER, props: { [OTHER_PROPS.tarih.id]: date('2026-11-30T23:30', null) } },
      [RELATED[1]]: { db: OTHER, props: { [OTHER_PROPS.tarih.id]: date('2026-11-30', null) } },
    };
    // 2026-12-01 01:00 in Istanbul is 2026-11-30 22:00 UTC; the floating 23:30 is read in the formula's
    // zone (Istanbul: 20:30 UTC, before it), no longer as a UTC time (23:30 UTC, after it).
    expect(run('let(a, prop("Son tarih"), prop("İlgili").map(current.prop("Tarih") < a))', values))
      .toEqual(list({ t: 'boolean', v: true }, { t: 'boolean', v: true }));
    // Read in UTC (a caller with no zone) the floating time would come after.
    expect(run('let(a, prop("Son tarih"), prop("İlgili").map(current.prop("Tarih") < a))', values, 'UTC'))
      .toEqual(list({ t: 'boolean', v: false }, { t: 'boolean', v: true }));
  });

  it('one date-time reads the same day and time on every surface: the cell, the filter, the calendar and formula fields (P5-R75)', () => {
    for (const tz of [null, 'UTC', 'America/New_York']) {
      const v = { start: '2026-12-03T22:30', end: null, tz };
      for (const viewer of ['Europe/Istanbul', 'Asia/Tokyo', 'America/Los_Angeles']) {
        expect(formatDateValue(v, { date_format: 'full', time_format: '24' }, { locale: 'en', tz: viewer, now: 0 }), `${tz} ${viewer}`).toBe('December 3, 2026 22:30');
        expect(dayKey(Math.floor(shownSpan(v, viewer)!.start / 86_400_000))).toBe('2026-12-03');
        expect(dayKey(calendarSpan(v, viewer)!.start)).toBe('2026-12-03');
      }
      const values: Values = { ...VALUES, [RELATED[0]]: { db: OTHER, props: { [OTHER_PROPS.tarih.id]: { t: 'date', v } } } };
      const first = 'prop("İlgili").map(current.prop("Tarih")).first()';
      const field = (fn: string) => {
        const c = compileFormula(`${fn}(${first})`, env, defaultRegistry);
        if (!c.ok) throw new Error(JSON.stringify(c.error));
        return c.formula.run(evalCtx(values));
      };
      expect(field('date')).toEqual(n(3));
      expect(field('hour')).toEqual(n(22));
      expect(field('minute')).toEqual(n(30));
    }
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

  const hop = (relation: string, db: string) => ({ relation, db });

  it('deps list own properties, properties read through relations, and volatility', () => {
    expect(compiled('prop("İlgili").map(current.prop("Puan"))').deps).toEqual({
      props: [OWN_PROPS.ilgili.id],
      via: [{ path: [hop(OWN_PROPS.ilgili.id, OTHER)], props: ['title', OTHER_PROPS.puan.id] }],
      volatile: false,
    });
    expect(compiled('prop("A") * 2').deps).toEqual({ props: [OWN_PROPS.a.id], via: [], volatile: false });
    expect(compiled('prop("A") + prop("A") + simdi()').deps).toEqual({ props: [OWN_PROPS.a.id], via: [], volatile: true });
    expect(compiled('let(r, prop("İlgili"), r.map(current.prop("Puan") + current.prop("Eski")))').deps.via).toEqual([
      { path: [hop(OWN_PROPS.ilgili.id, OTHER)], props: ['title', OTHER_PROPS.puan.id, OTHER_PROPS.eski.id] },
    ]);
  });

  it('using a page-valued value reads the related pages’ titles and existence (P4-R60)', () => {
    // A relation list, a show_original rollup of pages: renaming or trashing a related page changes what they show.
    expect(compiled('prop("İlgili")').deps.via).toEqual([{ path: [hop(OWN_PROPS.ilgili.id, OTHER)], props: ['title'] }]);
    expect(compiled('prop("Bağlı notlar")').deps.via).toEqual([{ path: [hop(OWN_PROPS.bagli.id, THIRD)], props: ['title'] }]);
  });

  it('deps follow a two-hop relation path, each hop named with its own database', () => {
    const src = 'prop("İlgili").map(current.prop("Sonraki").map(current.prop("Not")))';
    expect(compiled(src).deps).toEqual({
      props: [OWN_PROPS.ilgili.id],
      via: [
        { path: [hop(OWN_PROPS.ilgili.id, OTHER)], props: ['title', OTHER_PROPS.sonraki.id] },
        { path: [hop(OWN_PROPS.ilgili.id, OTHER), hop(OTHER_PROPS.sonraki.id, THIRD)], props: ['title', THIRD_PROPS.not.id] },
      ],
      volatile: false,
    });
    const notes = ['d0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000002'] as const;
    const values: Values = {
      [ROW]: { db: OWN, props: { [OWN_PROPS.ilgili.id]: pages(...RELATED) } },
      [RELATED[0]]: { db: OTHER, props: { [OTHER_PROPS.sonraki.id]: pages(notes[0]) } },
      [RELATED[1]]: { db: OTHER, props: { [OTHER_PROPS.sonraki.id]: pages(notes[0], notes[1]) } },
      [notes[0]]: { db: THIRD, props: { [THIRD_PROPS.not.id]: n(7) } },
      [notes[1]]: { db: THIRD, props: { [THIRD_PROPS.not.id]: n(9) } },
    };
    expect(run(src, values)).toEqual(list(list(n(7)), list(n(7), n(9))));
  });

  it('a show_original rollup and a formula that hold pages are hops too', () => {
    expect(compiled('prop("Bağlı notlar").map(current.prop("Not"))').deps).toEqual({
      props: [OWN_PROPS.bagli.id],
      via: [{ path: [hop(OWN_PROPS.bagli.id, THIRD)], props: ['title', THIRD_PROPS.not.id] }],
      volatile: false,
    });
    expect(compiled('prop("İlgililer").map(current.prop("Puan"))').deps).toEqual({
      props: [OWN_PROPS.ilgililer.id],
      via: [{ path: [hop(OWN_PROPS.ilgililer.id, OTHER)], props: ['title', OTHER_PROPS.puan.id] }],
      volatile: false,
    });
  });

  it('if, ifs, and() and or() run only the branches they take', () => {
    const broken: Values = { [ROW]: { db: OWN, props: { [OWN_PROPS.adet.id]: { t: 'error', code: 'cycle' }, [OWN_PROPS.a.id]: n(1) } } };
    const cycle = { t: 'error', code: 'cycle' };
    expect(run('if(true, 1, prop("Adet"))', broken)).toEqual(n(1));
    expect(run('if(false, 1, prop("Adet"))', broken)).toEqual(cycle);
    expect(run('prop("A") > 0 ? 2 : prop("Adet")', broken)).toEqual(n(2));
    expect(run('ifs(false, prop("Adet"), prop("A") == 1, 2, prop("Adet"))', broken)).toEqual(n(2));
    expect(run('ifs(false, 1, false, 2, 3)', broken)).toEqual(n(3));
    expect(run('and(false, prop("Adet") > 1)', broken)).toEqual({ t: 'boolean', v: false });
    expect(run('or(true, prop("Adet") > 1, prop("Adet") > 2)', broken)).toEqual({ t: 'boolean', v: true });
    expect(run('true.and(prop("A") == 1)', broken)).toEqual({ t: 'boolean', v: true });
    // An untaken branch spends no steps either.
    expect(run('if(true, 1, range(300).map(range(300).map(current * index + 1)))')).toEqual(n(1));
    expect(compiled('if(true, prop("İlgili"), [])').type).toEqual({ list: { page: OTHER } });
    expect(compileFormula('if(1, 2, 3)', env, registry)).toEqual({ ok: false, error: { code: 'type', params: { name: 'if', expected: 'boolean', got: 'number' } } });
    expect(compileFormula('if(true, 2)', env, registry)).toEqual({ ok: false, error: { code: 'type', params: { name: 'if', expected: '3', got: '2' } } });
    expect(compileFormula('ifs(true, 1, false, 2)', env, registry)).toEqual({ ok: false, error: { code: 'type', params: { name: 'ifs', expected: '5', got: '4' } } });
    expect(compileFormula('and(true)', env, registry)).toEqual({ ok: false, error: { code: 'type', params: { name: 'and', expected: '2+', got: '1' } } });
  });

  it('only a stack overflow becomes too_complex; other thrown errors surface', () => {
    expect(() => run('bozuk()')).toThrow(RangeError);
    expect(run('derin()')).toEqual({ t: 'error', code: 'too_complex' });
    expect(run('firefox()')).toEqual({ t: 'error', code: 'too_complex' });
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

  it('newEvalCtx takes a smaller budget for one run, never a larger one (P4-R83)', () => {
    const f = compiled('range(100).map(current + 1)');
    const small = { ...evalCtx(VALUES), budget: newEvalCtx(evalCtx(VALUES), 50).budget };
    expect(f.run(small)).toEqual({ t: 'error', code: 'too_complex' });
    expect(small.budget.left).toBeLessThan(0);
    const full = evalCtx(VALUES);
    expect(f.run(full)).toMatchObject({ t: 'list' });
    const spent = FORMULA_STEP_BUDGET - full.budget.left;
    const enough = { ...evalCtx(VALUES), budget: newEvalCtx(evalCtx(VALUES), spent).budget };
    expect(f.run(enough)).toMatchObject({ t: 'list' });
    expect(enough.budget.left).toBe(0);
    expect(newEvalCtx(evalCtx(VALUES), 10 * FORMULA_STEP_BUDGET).budget.left).toBe(FORMULA_STEP_BUDGET);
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

  it('renames every placeable call of a formula that already has an error', () => {
    const rename = (s: string) => renameInFormula(s, env, { db: OWN, from: 'Eski', to: 'Yeni' }, registry);
    expect(rename('prop("Ad") * 2 + prop("Eski")')).toBe('prop("Ad") * 2 + prop("Yeni")');
    expect(rename('prop("Silinmiş") + prop("Eski")')).toBe('prop("Silinmiş") + prop("Yeni")');
    expect(rename('bilinmeyen(prop("Eski"), x) + prop("Eski").yok()')).toBe('bilinmeyen(prop("Yeni"), x) + prop("Yeni").yok()');
    // A receiver whose database is unknown is skipped.
    expect(rename('bilinmeyen().prop("Eski") + prop("Eski")')).toBe('bilinmeyen().prop("Eski") + prop("Yeni")');
  });

  describe('with the function library', () => {
    const libEnv = createTypeEnv(OWN, SCHEMAS);
    const rename = (s: string) => renameInFormula(s, libEnv, { db: OWN, from: 'Eski', to: 'Yeni' });

    it.each(['equal(1)', 'unequal()', 'larger(1)', 'largerEq(1, 2, 3)', 'smaller()', 'smallerEq(1)', 'add(1)', 'length()', 'toNumber()', 'map([1])'])(
      'renames past a call with the wrong arity: %s',
      (call) => {
        const src = `${call} + prop("Eski")`;
        expect(compileFormula(src, libEnv)).toMatchObject({ ok: false, error: { code: 'type' } });
        expect(rename(src)).toBe(`${call} + prop("Yeni")`);
      },
    );

    it.each(['sqrt("a")', 'map(1, current)', 'equal(prop("Eski"))'])('renames past a call with a bad argument: %s', (call) => {
      const src = `${call} + prop("Eski")`;
      expect(compileFormula(src, libEnv)).toMatchObject({ ok: false, error: { code: 'type' } });
      expect(rename(src)).toBe(`${call.replace('"Eski"', '"Yeni"')} + prop("Yeni")`);
    });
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
