import { describe, expect, it } from 'vitest';
import {
  ROLLUP_FUNCTIONS_BY_TYPE,
  rollup,
  rollupResultType,
  type Computed,
  type FType,
  type PropertyDef,
  type PropertyType,
  type RollupFunction,
} from '../src';
import { createTypeEnv } from '../src/formula';
import { DB_ID, PROPS, ROW_IDS, SCHEMA, USERS } from './fixtures/database';

const ctx = { tz: 'Europe/Istanbul' };
const n = (v: number): Computed => ({ t: 'number', v });
const run = (fn: RollupFunction, target: PropertyDef, values: unknown[]) => rollup(fn, target, values, ctx);

describe('rollup over 5 related values', () => {
  const numbers = [2, 4, 4, null, 10];

  it('generic functions count rows, values and distinct values', () => {
    const num = PROPS.number;
    expect(run('count', num, numbers)).toEqual(n(5));
    expect(run('count_values', num, numbers)).toEqual(n(4));
    expect(run('unique', num, numbers)).toEqual(n(3));
    expect(run('empty', num, numbers)).toEqual(n(1));
    expect(run('not_empty', num, numbers)).toEqual(n(4));
    expect(run('percent_empty', num, numbers)).toEqual(n(0.2));
    expect(run('percent_not_empty', num, numbers)).toEqual(n(0.8));
    expect(run('show_original', num, numbers)).toEqual({ t: 'list', v: [n(2), n(4), n(4), n(10)] });
    expect(run('show_unique', num, numbers)).toEqual({ t: 'list', v: [n(2), n(4), n(10)] });
  });

  it('number functions', () => {
    const num = PROPS.number;
    expect(run('sum', num, numbers)).toEqual(n(20));
    expect(run('average', num, numbers)).toEqual(n(5));
    expect(run('median', num, numbers)).toEqual(n(4));
    expect(run('median', num, [1, 2, 3, 4])).toEqual(n(2.5));
    expect(run('min', num, numbers)).toEqual(n(2));
    expect(run('max', num, numbers)).toEqual(n(10));
    expect(run('range', num, numbers)).toEqual(n(8));
    expect(run('sum', num, [null, null])).toEqual(n(0));
    // No spread into Math.min / Math.max: 200,000 values do not overflow the stack.
    const many = Array.from({ length: 200_000 }, (_, i) => i - 100);
    expect(run('min', num, many)).toEqual(n(-100));
    expect(run('max', num, many)).toEqual(n(199_899));
    expect(run('range', num, many)).toEqual(n(199_999));
    expect(run('average', num, [])).toEqual({ t: 'empty' });
  });

  it('date functions: earliest_date, latest_date (a range counts by its end) and date_range in days', () => {
    const dates = [
      { start: '2026-11-03', end: null, tz: null },
      { start: '2026-11-10T09:00', end: null, tz: 'Europe/Istanbul' },
      null,
      { start: '2026-11-05', end: '2026-11-20', tz: null },
      { start: '2026-11-01', end: null, tz: null },
    ];
    expect(run('earliest_date', PROPS.date, dates)).toEqual({ t: 'date', v: { start: '2026-11-01', end: null, tz: null } });
    expect(run('latest_date', PROPS.date, dates)).toEqual({ t: 'date', v: { start: '2026-11-20', end: null, tz: null } });
    expect(run('date_range', PROPS.date, dates)).toEqual(n(19));
    expect(run('count_values', PROPS.date, dates)).toEqual(n(4));
    // created_time values are epoch ms: instants, kept in the rollup's zone (P5-R75).
    const times = [Date.parse('2026-11-02T10:00:00Z'), Date.parse('2026-11-04T10:00:00Z')];
    expect(run('earliest_date', PROPS.created_time, times)).toEqual({ t: 'date', v: { start: '2026-11-02T13:00', end: null, tz: 'Europe/Istanbul' } });
    expect(run('date_range', PROPS.created_time, times)).toEqual(n(2));
  });

  it('checkbox functions; an unset checkbox is unchecked', () => {
    const checks = [true, false, true, null, true];
    expect(run('checked', PROPS.checkbox, checks)).toEqual(n(3));
    expect(run('unchecked', PROPS.checkbox, checks)).toEqual(n(2));
    expect(run('percent_checked', PROPS.checkbox, checks)).toEqual(n(0.6));
    expect(run('percent_unchecked', PROPS.checkbox, checks)).toEqual(n(0.4));
  });

  it('count_per_group and percent_per_group on status give a groups result', () => {
    const statuses = ['st-basla', 'st-surer', 'st-bitti', 'st-iptal', null];
    expect(run('count_per_group', PROPS.status, statuses)).toEqual({
      t: 'groups',
      v: [{ key: 'to_do', n: 1 }, { key: 'in_progress', n: 1 }, { key: 'complete', n: 2 }],
    });
    expect(run('percent_per_group', PROPS.status, statuses)).toEqual({
      t: 'groups',
      v: [{ key: 'to_do', n: 0.2 }, { key: 'in_progress', n: 0.2 }, { key: 'complete', n: 0.4 }],
    });
  });

  it('show_original gives option names, people, pages and flattened lists', () => {
    expect(run('show_original', PROPS.select, ['opt-yuks', null, 'opt-orta'])).toEqual({ t: 'list', v: [{ t: 'text', v: 'Yüksek' }, { t: 'text', v: 'Orta' }] });
    expect(run('show_unique', PROPS.multi_select, [['tag-tasa', 'tag-test'], ['tag-test']])).toEqual({
      t: 'list',
      v: [{ t: 'text', v: 'tasarım' }, { t: 'text', v: 'test' }],
    });
    expect(run('show_original', PROPS.people, [[USERS[0].id], [USERS[1].id]])).toEqual({
      t: 'list',
      v: [{ t: 'person', v: USERS[0].id }, { t: 'person', v: USERS[1].id }],
    });
    expect(run('show_original', PROPS.relation, [[ROW_IDS[1]]])).toEqual({ t: 'list', v: [{ t: 'page', v: ROW_IDS[1] }] });
    expect(run('count_values', PROPS.multi_select, [['tag-tasa', 'tag-test'], null, ['tag-test']])).toEqual(n(3));
    expect(run('unique', PROPS.multi_select, [['tag-tasa', 'tag-test'], null, ['tag-test']])).toEqual(n(2));
  });

  it('a function that does not apply to the target → type error', () => {
    expect(run('sum', PROPS.select, ['opt-yuks'])).toEqual({ t: 'error', code: 'type' });
    expect(run('checked', PROPS.number, [1])).toEqual({ t: 'error', code: 'type' });
    expect(run('count', PROPS.rollup, [n(1)])).toEqual({ t: 'error', code: 'type' });
    // A formula target with a text result takes only the generic functions.
    expect(run('sum', PROPS.formula, [{ t: 'text', v: 'a' }])).toEqual({ t: 'error', code: 'type' });
    expect(run('sum', PROPS.formula, [n(2), n(3), { t: 'empty' }])).toEqual(n(5));
  });
});

describe('result kinds', () => {
  const env = createTypeEnv(DB_ID, new Map([[DB_ID, SCHEMA]]));
  const day = { start: '2026-11-01', end: null, tz: null };
  const FILE = { name: 'a.pdf', url: 'https://ornek.test/a.pdf' };
  const SAMPLES: Record<Exclude<PropertyType, 'formula' | 'rollup'>, unknown[]> = {
    title: ['Bir', 'İki'],
    rich_text: [[{ type: 'text', text: 'not', styles: {} }]],
    number: [1, 2],
    select: ['opt-yuks'],
    multi_select: [['tag-tasa', 'tag-test']],
    status: ['st-basla', 'st-bitti'],
    date: [day, { start: '2026-11-04', end: null, tz: null }],
    people: [[USERS[0].id]],
    files: [[FILE]],
    checkbox: [true, false],
    url: ['https://ornek.test'],
    email: ['a@ornek.test'],
    phone: ['+90 555'],
    relation: [[ROW_IDS[0]]],
    unique_id: [1, 2],
    created_time: [Date.parse('2026-11-01T00:00:00Z')],
    created_by: [USERS[0].id],
    last_edited_time: [Date.parse('2026-11-01T00:00:00Z')],
    last_edited_by: [USERS[0].id],
    place: [{ name: 'Ofis', address: '', lat: null, lng: null }],
  };
  const kindOf = (t: FType | null) => (t === null ? 'none' : typeof t === 'object' ? ('list' in t ? 'list' : 'page') : t);
  /** Formula targets: values of the result type the function needs. */
  const formulaSample = (fn: RollupFunction): [FType, Computed[]] => {
    if (['earliest_date', 'latest_date', 'date_range'].includes(fn)) return ['date', [{ t: 'date', v: day }]];
    if (['checked', 'unchecked', 'percent_checked', 'percent_unchecked'].includes(fn)) return ['boolean', [{ t: 'boolean', v: true }]];
    return ['number', [n(1), n(2)]];
  };

  it('every (type, function) pair in ROLLUP_FUNCTIONS_BY_TYPE returns the Computed kind rollupResultType names', () => {
    let pairs = 0;
    for (const prop of Object.values(PROPS) as PropertyDef[]) {
      for (const fn of ROLLUP_FUNCTIONS_BY_TYPE[prop.type]) {
        const [type, values] = prop.type === 'formula' ? formulaSample(fn) : [env.propType(DB_ID, prop), SAMPLES[prop.type as keyof typeof SAMPLES]];
        const got = rollup(fn, prop, values, ctx);
        expect([prop.type, fn, got.t]).toEqual([prop.type, fn, kindOf(rollupResultType(fn, prop, type))]);
        pairs++;
      }
    }
    expect(pairs).toBeGreaterThan(200);
  });
});
