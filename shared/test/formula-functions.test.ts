import { describe, expect, it } from 'vitest';
import type { Computed, PropertyDef, Schema } from '../src/database';
import {
  compileFormula,
  createRegistry,
  createTypeEnv,
  defaultRegistry,
  registerFormulaFunctions,
  type EvalCtx,
  type EvalRow,
} from '../src/formula';

// Invented data only. One database whose rows relate to rows of the same database ("İlgili") and
// have a people property ("Sorumlu").
const DB = 'f0000000-0000-4000-8000-0000000000f1';
const PROPS = {
  title: { id: 'title', name: 'Ad', type: 'title', config: {} },
  sorumlu: { id: 'sorumlu1', name: 'Sorumlu', type: 'people', config: { limit: null } },
  ilgili: { id: 'ilgili01', name: 'İlgili', type: 'relation', config: { target: DB, partner: null, limit: null } },
  puan: { id: 'puan0001', name: 'Puan', type: 'number', config: { format: 'number', decimals: null, show_as: 'number', color: 'default', divide_by: 100 } },
} as const satisfies Record<string, PropertyDef>;
const SCHEMAS: ReadonlyMap<string, Schema> = new Map([[DB, { properties: Object.values(PROPS) as PropertyDef[], sub_items: null }]]);

const ROW = 'c0000000-0000-4000-8000-0000000000a1';
const RELATED = 'c0000000-0000-4000-8000-0000000000a2';
const USER = 'a1b2c3d4-0000-4000-8000-0000000000f1';

const n = (v: number): Computed => ({ t: 'number', v });
const s = (v: string): Computed => ({ t: 'text', v });
const b = (v: boolean): Computed => ({ t: 'boolean', v });
const list = (...v: Computed[]): Computed => ({ t: 'list', v });
const day = (start: string): Computed => ({ t: 'date', v: { start, end: null, tz: null } });
const EMPTY: Computed = { t: 'empty' };

const VALUES: Record<string, Record<string, Computed>> = {
  [ROW]: {
    title: s('Ana satır'),
    [PROPS.sorumlu.id]: list({ t: 'person', v: USER }),
    [PROPS.ilgili.id]: list({ t: 'page', v: RELATED }),
  },
  [RELATED]: { title: s('İlgili satır'), [PROPS.puan.id]: n(4) },
};

function ctx(): EvalCtx {
  const rows = new Map<string, EvalRow>(Object.keys(VALUES).map((id) => [id, { id, db: DB }]));
  return {
    row: rows.get(ROW)!,
    now: Date.UTC(2026, 10, 30, 9),
    tz: 'Europe/Istanbul',
    page: (id) => rows.get(id) ?? null,
    user: (id) => (id === USER ? { name: 'Ayşe Deneme', email: 'ayse@ornek.test' } : null),
    propValue: (row, propId) => VALUES[row.id]?.[propId] ?? EMPTY,
  };
}

const registry = createRegistry();
registerFormulaFunctions(registry);
const env = createTypeEnv(DB, SCHEMAS, registry);

function compile(src: string) {
  return compileFormula(src, env, registry);
}
function run(src: string): Computed {
  const c = compile(src);
  if (!c.ok) throw new Error(`${src}: ${JSON.stringify(c.error)}`);
  return c.formula.run(ctx());
}
function table(cases: [string, Computed][]) {
  for (const [src, expected] of cases) expect(run(src), src).toEqual(expected);
}

describe('formula functions', () => {
  it('text', () => {
    table([
      ['length("Merhaba")', n(7)],
      ['substring("Merhaba", 0, 3)', s('Mer')],
      ['substring("Merhaba", 3)', s('haba')],
      ['contains("abc", "b")', b(true)],
      ['replace("aXbX", "X", "-")', s('a-bX')],
      ['replaceAll("aXbX", "X", "-")', s('a-b-')],
      ['lower("ABC")', s('abc')],
      ['upper("abc")', s('ABC')],
      ['repeat("ab", 3)', s('ababab')],
      ['trim("  a ")', s('a')],
      ['split("a,b", ",")', list(s('a'), s('b'))],
      ['["a","b"].join(", ")', s('a, b')],
      ['format(12)', s('12')],
      ['toNumber("42")', n(42)],
      ['toNumber("x")', EMPTY],
      ['test("abc", "b.")', b(true)],
      [String.raw`match("a1b22", "\\d+")`, list(s('1'), s('22'))],
      ['length([1, 2])', n(2)],
      ['"Merhaba".length()', n(7)],
    ]);
  });

  // if, ifs, and() and or() are lazy checker nodes (Task 2), not registry functions.
  it('logic and operator forms', () => {
    table([
      ['if(true, 1, 2)', n(1)],
      ['ifs(false, 1, true, 2, 3)', n(2)],
      ['and(true, false)', b(false)],
      ['or(false, true)', b(true)],
      ['true.not()', b(false)],
      ['empty("")', b(true)],
      ['empty(0)', b(true)],
      ['empty([])', b(true)],
      ['empty("a")', b(false)],
      ['equal(1, 1)', b(true)],
      ['unequal(1, 2)', b(true)],
      ['add(1, 2)', n(3)],
      ['add("a", 1)', s('a1')],
      ['subtract(5, 2)', n(3)],
      ['multiply(2, 3)', n(6)],
      ['divide(6, 3)', n(2)],
      ['divide(1, 0)', EMPTY],
      ['pow(2, 10)', n(1024)],
      ['mod(7, 3)', n(1)],
      ['unaryMinus(2)', n(-2)],
      ['unaryPlus(2)', n(2)],
      ['larger(2, 1)', b(true)],
      ['largerEq(1, 1)', b(true)],
      ['smaller("a", "b")', b(true)],
      ['smallerEq(2, 1)', b(false)],
    ]);
  });

  it('number', () => {
    table([
      ['round(2.5)', n(3)],
      ['round(-2.5)', n(-3)],
      ['ceil(1.2)', n(2)],
      ['floor(-1.2)', n(-2)],
      ['abs(-3)', n(3)],
      ['sign(-3)', n(-1)],
      ['sqrt(16)', n(4)],
      ['cbrt(27)', n(3)],
      ['exp(0)', n(1)],
      ['ln(e())', n(1)],
      ['log10(1000)', n(3)],
      ['log2(8)', n(3)],
      ['min(3, 1, 2)', n(1)],
      ['max([1, 5, 2])', n(5)],
      ['sum(1, 2, 3)', n(6)],
      ['mean(1, 2, 3)', n(2)],
      ['median(3, 1, 2)', n(2)],
      ['median(4, 1, 2, 3)', n(2.5)],
      ['formatNumber(1234.5)', s('1,234.5')],
      ['formatNumber(1234.5678)', s('1,234.57')],
      ['sqrt(-1)', EMPTY],
    ]);
    expect(run('pi()')).toEqual(n(Math.PI));
  });

  it('date (now 2026-11-30T09:00Z, Europe/Istanbul)', () => {
    table([
      ['dateBetween(parseDate("2026-12-31"), parseDate("2026-12-01"), "days")', n(30)],
      ['dateBetween(parseDate("2026-12-01"), parseDate("2026-12-31"), "days")', n(-30)],
      ['dateBetween(parseDate("2027-03-01"), parseDate("2026-01-31"), "months")', n(13)],
      ['dateAdd(parseDate("2026-01-31"), 1, "months")', day('2026-02-28')],
      ['dateSubtract(parseDate("2026-03-31"), 1, "months")', day('2026-02-28')],
      ['dateAdd(parseDate("2026-12-31"), 1, "days")', day('2027-01-01')],
      ['year(parseDate("2026-12-01"))', n(2026)],
      ['month(parseDate("2026-12-01"))', n(12)],
      ['date(parseDate("2026-12-01"))', n(1)],
      ['day(parseDate("2026-11-30"))', n(1)],
      ['day(parseDate("2026-12-06"))', n(7)],
      ['week(parseDate("2026-12-31"))', n(53)],
      ['formatDate(parseDate("2026-12-01"), "YYYY-MM-DD")', s('2026-12-01')],
      ['formatDate(parseDate("2026-12-01"), "MMMM D, YYYY")', s('December 1, 2026')],
      ['formatDate(parseDate("2026-12-01T14:05"), "dddd Do MMM, h:mm A [Q]Q")', s('Tuesday 1st Dec, 2:05 PM Q4')],
      ['timestamp(parseDate("1970-01-02"))', n(86_400_000)],
      ['today()', day('2026-11-30')],
      ['dateStart(dateRange(parseDate("2026-12-01"), parseDate("2026-12-03")))', day('2026-12-01')],
      ['dateEnd(dateRange(parseDate("2026-12-01"), parseDate("2026-12-03")))', day('2026-12-03')],
      ['hour(now())', n(12)],
      ['dateBetween(now(), today(), "hours")', n(12)],
      ['minute(now())', n(0)],
      ['fromTimestamp(0)', { t: 'date', v: { start: '1970-01-01T00:00', end: null, tz: null } }],
      ['timestamp(now())', n(Date.UTC(2026, 10, 30, 9))],
      ['parseDate("x")', EMPTY],
    ]);
    expect(run('dateRange(parseDate("2026-12-01"), parseDate("2026-12-03"))')).toEqual({
      t: 'date',
      v: { start: '2026-12-01', end: '2026-12-03', tz: null },
    });
    // A wall time without an offset is read in the formula's zone.
    expect(run('parseDate("2026-12-01T10:30")')).toEqual({ t: 'date', v: { start: '2026-12-01T10:30', end: null, tz: 'Europe/Istanbul' } });
    expect(run('hour(dateAdd(parseDate("2026-12-01T10:30"), 90, "minutes"))')).toEqual(n(12));
  });

  it('now() and today() are volatile; other functions are not', () => {
    const vol = (src: string) => {
      const c = compile(src);
      if (!c.ok) throw new Error(src);
      return c.formula.deps.volatile;
    };
    expect(vol('now()')).toBe(true);
    expect(vol('dateBetween(today(), parseDate("2026-01-01"), "days")')).toBe(true);
    expect(vol('dateAdd(parseDate("2026-01-01"), 1, "days")')).toBe(false);
  });

  it('list', () => {
    table([
      ['at([1,2,3], 1)', n(2)],
      ['at([1,2,3], -1)', n(3)],
      ['at([1,2,3], 5)', EMPTY],
      ['first([1,2,3])', n(1)],
      ['last([1,2,3])', n(3)],
      ['slice([1,2,3,4], 1, 3)', list(n(2), n(3))],
      ['concat([1], [2, 3])', list(n(1), n(2), n(3))],
      ['flat([[1], [2, [3]]])', list(n(1), n(2), list(n(3)))],
      ['sort([3, 1, 2])', list(n(1), n(2), n(3))],
      ['sort(["b", "a", "C"])', list(s('C'), s('a'), s('b'))],
      ['[3, 1, 2].sort(0 - current)', list(n(3), n(2), n(1))],
      ['reverse([1,2])', list(n(2), n(1))],
      ['unique([1, 1, 2])', list(n(1), n(2))],
      ['includes([1, 2], 2)', b(true)],
      ['find([1,2,3], current > 1)', n(2)],
      ['findIndex([1,2,3], current > 1)', n(1)],
      ['findIndex([1,2,3], current > 5)', n(-1)],
      ['filter([1,2,3], current > 1)', list(n(2), n(3))],
      ['some([1,2,3], current > 2)', b(true)],
      ['every([1,2,3], current > 0)', b(true)],
      ['[1,2,3].filter(index > 0)', list(n(2), n(3))],
    ]);
  });

  it('people and pages', () => {
    table([
      ['name(prop("Sorumlu").first())', s('Ayşe Deneme')],
      ['email(prop("Sorumlu").first())', s('ayse@ornek.test')],
      ['id(prop("İlgili").first())', s(RELATED)],
      ['id()', s(ROW)],
      ['prop("İlgili").first().prop("Ad")', s('İlgili satır')],
      ['prop("İlgili").map(current.prop("Puan")).sum()', n(4)],
    ]);
  });

  it('a related page found through a list function reports its dependency', () => {
    const c = compile('prop("İlgili").filter(current.prop("Puan") > 1).first().prop("Ad")');
    if (!c.ok) throw new Error(JSON.stringify(c.error));
    expect(c.formula.deps.via).toEqual([{ path: [{ relation: PROPS.ilgili.id, db: DB }], props: [PROPS.puan.id, 'title'] }]);
  });

  it('style', () => {
    table([
      ['style("Uyarı", "b", "red")', { t: 'text', v: 'Uyarı', s: [{ type: 'text', text: 'Uyarı', styles: { bold: true, textColor: 'red' } }] }],
      [
        'style("a", "i", "u", "s", "c", "blue_background")',
        { t: 'text', v: 'a', s: [{ type: 'text', text: 'a', styles: { italic: true, underline: true, strike: true, code: true, backgroundColor: 'blue' } }] },
      ],
      ['unstyle(style("a", "b"))', s('a')],
      [
        'link("ErNation", "https://ernation.test")',
        { t: 'text', v: 'ErNation', s: [{ type: 'link', href: 'https://ernation.test', content: [{ type: 'text', text: 'ErNation', styles: {} }] }] },
      ],
      ['link("x", "javascript:alert(1)")', s('x')],
    ]);
  });

  it('errors', () => {
    expect(compile('length(1)')).toEqual({ ok: false, error: { code: 'type', params: { name: 'length', expected: 'text', got: 'number' } } });
    expect(compile('substring("a")')).toMatchObject({ ok: false, error: { code: 'type', params: { name: 'substring' } } });
    expect(compile('dateAdd(1, 1, "days")')).toMatchObject({ ok: false, error: { code: 'type' } });
    expect(run('repeat("a", 10000000)')).toEqual({ t: 'error', code: 'too_complex' });
    expect(run('dateAdd(today(), 1, "fortnights")')).toMatchObject({ t: 'error', code: 'type' });
    expect(run('test("a", "(")')).toMatchObject({ t: 'error', code: 'regex_unsupported' });
  });

  it('a nested-quantifier pattern is refused with regex_unsupported in under 50 ms', () => {
    const started = performance.now();
    expect(run('test("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!", "(a+)+$")')).toMatchObject({ t: 'error', code: 'regex_unsupported' });
    expect(performance.now() - started).toBeLessThan(50);
    for (const p of ['(a*)*', '(a|aa)+', '(?:x+y?)*', '((a)+)+', '(a{1,3}){2,}']) {
      expect(run(`test("a", "${p}")`), p).toMatchObject({ t: 'error', code: 'regex_unsupported' });
    }
    for (const p of ['(ab)+', '(foo|bar)+', '[a+]+', String.raw`\\(a+\\)+`, '(a+)?']) {
      expect(run(`test("ab", "${p}")`).t, p).toBe('boolean');
    }
    expect(run(`test("a", "${'a'.repeat(201)}")`)).toMatchObject({ t: 'error', code: 'regex_unsupported' });
    expect(run(`test(repeat("a", 10001), "a")`)).toEqual({ t: 'error', code: 'too_complex' });
  });

  it('patterns match as JavaScript regular expressions do', () => {
    const PATTERNS: [string, string[]][] = [
      [String.raw`\d+`, ['a1b22', 'none', '']],
      [String.raw`(\d+)-(\d+)-(\d+)`, ['2026-12-01', 'x 1-2-3 y 4-5-6']],
      [String.raw`\bkedi\b`, ['kedi', 'kediler', 'bir kedi var']],
      ['a.c', ['abc', 'a\nc', 'aXcaYc']],
      ['[^a-c]+', ['abcdefabc', 'ççş']],
      [String.raw`[\w.-]+@[\w-]+\.test`, ['yaz ayse@ornek.test bana', 'yok']],
      ['a+?', ['aaa']],
      ['a{2,3}', ['aaaaaaa', 'a']],
      ['a{2,3}?', ['aaaaaaa']],
      ['(?:ab)+', ['ababab abx']],
      ['(foo|bar|baz)', ['a baz and a foo']],
      [String.raw`(\w)\1`, ['hello aabb', 'abc']],
      ['x(?=y)', ['xz xy']],
      ['x(?!y)', ['xy xz']],
      ['^$', ['', 'a']],
      ['^ab|cd$', ['abcd', 'xcd', 'abx']],
      ['(?<yil>\\d{4})', ['yıl 2026']],
      ['', ['abc']],
      ['b*', ['abbc']],
      [String.raw`\s+`, ['a \t b c']],
      [String.raw`[\]a]`, ['x]a']],
      ['a{,2}', ['a{,2}']],
      [String.raw`\x41B`, ['xABx']],
      ['İ|ı', ['Iİıi']],
    ];
    const REPLACEMENTS = ['-', '[$&]', '$1', '$2$1', '$$', "<$`|$'>", '$<yil>!', '$9'];
    const q = (x: string) => JSON.stringify(x);
    for (const [pattern, inputs] of PATTERNS) {
      const re = new RegExp(pattern);
      const g = new RegExp(pattern, 'g');
      for (const input of inputs) {
        const where = `${pattern} on ${q(input)}`;
        expect(run(`test(${q(input)}, ${q(pattern)})`), where).toEqual(b(re.test(input)));
        expect(run(`match(${q(input)}, ${q(pattern)})`), where).toEqual(list(...(input.match(g) ?? []).map(s)));
        for (const by of REPLACEMENTS) {
          expect(run(`replace(${q(input)}, ${q(pattern)}, ${q(by)})`), `${where} → ${by}`).toEqual(s(input.replace(re, by)));
          expect(run(`replaceAll(${q(input)}, ${q(pattern)}, ${q(by)})`), `${where} →→ ${by}`).toEqual(s(input.replace(g, by)));
        }
      }
    }
  });

  it('a pattern that backtracks polynomially ends with too_complex instead of stalling', () => {
    const started = performance.now();
    expect(run('test(repeat("a", 10000), "a*a*a*b")')).toEqual({ t: 'error', code: 'too_complex' });
    expect(performance.now() - started).toBeLessThan(1000);
    // The budget belongs to the run: one call of about 1.5 M steps passes, two in one run do not.
    expect(run('test(repeat("ab", 500), "(ab)*c")')).toEqual(b(false));
    expect(run('[1, 2].map(test(repeat("ab", 500), "(ab)*c"))')).toEqual({ t: 'error', code: 'too_complex' });
    // Lookbehind is not supported.
    expect(run('test("ab", "(?<=a)b")')).toMatchObject({ t: 'error', code: 'regex_unsupported' });
  });

  it('defaultRegistry holds the library', () => {
    for (const name of ['length', 'test', 'style', 'round', 'now', 'sort', 'name', 'map']) expect(defaultRegistry.get(name), name).toBeDefined();
    expect(defaultRegistry.get('now')!.volatile).toBe(true);
    expect(defaultRegistry.get('today')!.volatile).toBe(true);
  });
});
