import { describe, expect, it } from 'vitest';
import type { Computed, PropertyDef, Schema } from '../src/database';
import {
  compileFormula,
  createRegistry,
  createTypeEnv,
  defaultRegistry,
  FORMULA_STEP_BUDGET,
  newEvalCtx,
  registerFormulaFunctions,
  type EvalCtx,
  type EvalRow,
} from '../src/formula';
import { REGEX_CACHE_INSTRUCTIONS, regexCacheSize } from '../src/formula/functions/regex';
import { compileRegex, RegexUnsupported, Searcher, type Regex } from '../src/formula/functions/regex-engine';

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
  return newEvalCtx({
    row: rows.get(ROW)!,
    now: Date.UTC(2026, 10, 30, 9),
    tz: 'Europe/Istanbul',
    page: (id) => rows.get(id) ?? null,
    user: (id) => (id === USER ? { name: 'Ayşe Deneme' } : null),
    email: (id) => (id === USER ? 'ayse@ornek.test' : null),
    propValue: (row, propId) => VALUES[row.id]?.[propId] ?? EMPTY,
  });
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
/** The value and the steps the run spent from its budget. */
function runSteps(src: string): [Computed, number] {
  const c = compile(src);
  if (!c.ok) throw new Error(`${src.slice(0, 200)}: ${JSON.stringify(c.error)}`);
  const x = ctx();
  const v = c.formula.run(x);
  return [v, FORMULA_STEP_BUDGET - x.budget.left];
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
      ['formatNumber(-0.001)', s('0')],
      ['formatNumber(-1.5)', s('-1.5')],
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
      // Instants keep the formula's zone (P5-R75), never a zone-less UTC time.
      ['fromTimestamp(0)', { t: 'date', v: { start: '1970-01-01T02:00', end: null, tz: 'Europe/Istanbul' } }],
      ['now()', { t: 'date', v: { start: '2026-11-30T12:00', end: null, tz: 'Europe/Istanbul' } }],
      ['timestamp(now())', n(Date.UTC(2026, 10, 30, 9))],
      ['parseDate("x")', EMPTY],
      // Offsets run to ±14:00 with minutes under 60; times must exist.
      ['parseDate("2026-12-01T10:30+14:00")', { t: 'date', v: { start: '2026-11-30T23:30', end: null, tz: 'Europe/Istanbul' } }],
      ['parseDate("2026-12-01T10:30-03:30")', { t: 'date', v: { start: '2026-12-01T17:00', end: null, tz: 'Europe/Istanbul' } }],
      ['parseDate("2026-12-01T10:30+14:30")', EMPTY],
      ['parseDate("2026-12-01T10:30+99:99")', EMPTY],
      ['parseDate("2026-12-01T10:30+01:60")', EMPTY],
      ['parseDate("2026-12-01T24:00")', EMPTY],
      ['parseDate("2026-12-01T10:60")', EMPTY],
      ['parseDate("2026-12-01T10:30:60")', EMPTY],
      // Fractional amounts as day.js's add(): days and weeks round, months and years truncate.
      ['dateAdd(parseDate("2026-12-01"), 1.6, "days")', day('2026-12-03')],
      ['dateAdd(parseDate("2026-12-01"), 1.4, "days")', day('2026-12-02')],
      ['dateAdd(parseDate("2026-12-01"), -1.5, "days")', day('2026-11-30')],
      ['dateAdd(parseDate("2026-12-01"), 1.5, "weeks")', day('2026-12-12')],
      ['dateSubtract(parseDate("2026-12-01"), 1.6, "days")', day('2026-11-29')],
      ['dateAdd(parseDate("2026-01-31"), 1.6, "months")', day('2026-02-28')],
      // day.js sets the month to trunc(5 - 1.5) = 3 (April): two months back.
      ['dateAdd(parseDate("2026-06-15"), -1.5, "months")', day('2026-04-15')],
      ['dateAdd(parseDate("2026-06-15"), 0.5, "years")', day('2026-06-15')],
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

  it('email() asks the host for the email, so it knows whose it read; name() and format() never do (P4-R67)', () => {
    for (const [src, asked] of [
      ['email(prop("Sorumlu").first())', [USER]],
      ['prop("Sorumlu").map(current.email()).join(",")', [USER]],
      ['name(prop("Sorumlu").first())', []],
      ['format(prop("Sorumlu"))', []],
      ['prop("Sorumlu").first() + ""', []],
    ] as const) {
      const c = compile(src);
      if (!c.ok) throw new Error(`${src}: ${JSON.stringify(c.error)}`);
      const seen: string[] = [];
      const x = ctx();
      const real = x.email;
      x.email = (id) => (seen.push(id), real(id));
      c.formula.run(x);
      expect(seen, src).toEqual(asked);
    }
  });

  it('deps.emails marks a formula that calls email() anywhere, statically (P4-R70)', () => {
    for (const [src, emails] of [
      ['email(prop("Sorumlu").first())', true],
      ['prop("Sorumlu").map(current.email()).join(",")', true],
      ['if(false, prop("Sorumlu").first().email(), "")', true],
      ['name(prop("Sorumlu").first())', undefined],
      ['format(prop("Sorumlu"))', undefined],
    ] as const) {
      const c = compile(src);
      if (!c.ok) throw new Error(`${src}: ${JSON.stringify(c.error)}`);
      expect(c.formula.deps.emails, src).toBe(emails);
    }
  });

  it('length(), format() and join() of related pages read their titles and existence (P4-R60)', () => {
    for (const src of ['prop("İlgili").length()', 'format(prop("İlgili"))', 'prop("İlgili").map(current.format()).join(", ")']) {
      const c = compile(src);
      if (!c.ok) throw new Error(`${src}: ${JSON.stringify(c.error)}`);
      expect(c.formula.deps.via, src).toEqual([{ path: [{ relation: PROPS.ilgili.id, db: DB }], props: ['title'] }]);
    }
  });

  it('a related page found through a list function reports its dependency', () => {
    const c = compile('prop("İlgili").filter(current.prop("Puan") > 1).first().prop("Ad")');
    if (!c.ok) throw new Error(JSON.stringify(c.error));
    expect(c.formula.deps.via).toEqual([{ path: [{ relation: PROPS.ilgili.id, db: DB }], props: ['title', PROPS.puan.id] }]);
  });

  // Task 11b: a `let` with three pairs whose body joins plain and styled text with `+`: `format`
  // first, then `repeat` styled with a colour picked by an `if` inside an `if`.
  it('let with three pairs feeding format, repeat and a style coloured by nested if', () => {
    const gauge = (k: number) => run(`let(k, ${k}, w, k * 2, tag, "Yük", tag + " " + style(format(k * 10) + " birim", "i") + style(repeat("=", w), if(k > 4, "red", if(w >= 6, "purple", "yellow"))))`);
    expect(gauge(3)).toMatchObject({
      t: 'text',
      v: 'Yük 30 birim======',
      s: [
        { type: 'text', text: 'Yük ', styles: {} },
        { type: 'text', text: '30 birim', styles: { italic: true } },
        { type: 'text', text: '======', styles: { textColor: 'purple' } },
      ],
    });
    expect(gauge(5)).toMatchObject({ v: 'Yük 50 birim==========', s: [{}, {}, { styles: { textColor: 'red' } }] });
    expect(gauge(1)).toMatchObject({ v: 'Yük 10 birim==', s: [{}, {}, { styles: { textColor: 'yellow' } }] });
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

  it('patterns are bounded: caps, refusals, and no catastrophic backtracking', () => {
    // The brief's nested-quantifier refusal is superseded by P4-R50: the linear engine runs it.
    const [v, used] = runSteps('test("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!", "(a+)+$")');
    expect(v).toEqual(b(false));
    expect(used).toBeLessThan(500);
    expect(run(`test("a", "${'a'.repeat(201)}")`)).toMatchObject({ t: 'error', code: 'regex_unsupported' });
    expect(run(`test(repeat("a", 10001), "a")`)).toEqual({ t: 'error', code: 'too_complex' });
    // Back-references, lookaround and legacy octal escapes cannot run in linear time: refused,
    // never answered wrongly (review Important 3).
    for (const [input, pattern] of [
      ['aa', '(?<x>a)\\k<x>'],
      ['ak<x>', '(?<x>a)\\k<x>'],
      ['abcabc', '(?:(a\\1b)c)*'],
      ['aab', '(?=(a+))\\1b'],
      ['hello', '(l)\\1'],
      ['xy', 'x(?=y)'],
      ['xz', 'x(?!y)'],
      ['ab', '(?<=a)b'],
      ['ab', '(?<!a)b'],
      ['a', '\\01'],
      ['a', '[\\1]'],
      // A quantified body that can match empty (re-review New 4: these gave wrong answers).
      ['aa', '(?:a*?)*'],
      ['aa', '(?:a*?)+'],
      ['aa', '(?:x|a*?)+'],
      ['ab', '(?:a*(?:|b))*'],
      ['ab', '([ab]*?|)*'],
      [' a1_ ', '\\d(\\w*(-{0,2}|[^a]+))*'],
      ['b', '(a*)*'],
      ['aab', '(a|)*b'],
      ['aab', '(?:a?)*?b'],
      ['ab', '(?:\\b)*'],
      ['a', '(x?)+'],
      ['a', '(?:a?){2}'],
      // Repeat counts over 1,000, read in full (re-review New 1, New 5, Minor 7).
      ['a', '(?:a?a?a?a?a?a?a?a?a?a?){499}'],
      ['a', '(?:a?a?a?a?a?){999}'],
      ['b', '|a{19990}'],
      ['a', 'a{1001}'],
      ['a', 'a{0,1001}'],
      ['a', 'a{1001,}'],
      ['a', 'a{99999999999999999999999999}'],
      // A program over 5,000 instructions.
      ['a', '(?:[ab]{1000}){6}'],
    ]) {
      const [v, used] = runSteps(`test("${input}", "${pattern}")`);
      expect(v, pattern).toMatchObject({ t: 'error', code: 'regex_unsupported' });
      expect(used, pattern).toBeLessThan(500);
    }
    expect(run('test(repeat("a", 1000), "^a{1000}$")')).toEqual(b(true));
    expect(run('test(repeat("a", 1001), "^a{1000,}$")')).toEqual(b(true));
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
      // Annex B escapes (review Minor 4): \c without a letter is a backslash; \u{41} is u × 41.
      [String.raw`\c1`, ['\\c1', 'c1']],
      [String.raw`[\c1]+`, ['xc1\\']],
      [String.raw`[\c_]`, ['a_']],
      [String.raw`\cJ`, ['a\nb']],
      [String.raw`\u{2}`, ['uu', 'u{2}']],
      [String.raw`\k`, ['k<x>']],
      // Repeated groups: alternatives that overlap, nested quantifiers, captures reset per iteration.
      [String.raw`(\d|-)+`, ['tel 0-212-555']],
      ['([a-z]|_)+', ['ad_soyad 1']],
      [String.raw`(\d+,)*\d+`, ['1,22,333 ve 4']],
      ['(a+)+$', ['aaaa!', 'aaa']],
      ['a{000000000000000000000002}', ['aa', 'a{000000000000000000000002}']],
      ['((a)|b)+', ['ab', 'ba']],
      ['(z)((a+)?(b+)?(c))*', ['zaacbbbcac']],
      ['(a|ab)(c|bcd)(d*)', ['abcd']],
      ['(.*?)-(.*)', ['a-b-c']],
      ['(x)?y', ['y', 'xy']],
      [String.raw`\b`, ['ab cd']],
      [String.raw`\B`, ['ab']],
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

  it('common patterns run on 10,000 characters; a worst case ends in bounded steps', () => {
    const long = 'repeat("kedi ve köpek ", 712)'; // 9,968 characters; with the address below, 10,000
    const cases: [string, Computed][] = [
      [`test(${long}, ".*foo")`, b(false)],
      [`test(${long} + "foo", ".*foo")`, b(true)],
      [`test(${long}, "\\\\w+@")`, b(false)],
      [`test(${long}, "\\\\s+$")`, b(true)],
      [`test(${long} + "ayse.deneme+test@ornek-alan.test", "[\\\\w.+-]+@[\\\\w-]+(\\\\.[\\\\w-]+)*\\\\.[a-z]{2,}$")`, b(true)],
      // \w is ASCII, as in JavaScript: "köpek" is two words, "k" and "pek".
      [`match(${long}, "\\\\w+").length()`, n(4 * 712)],
      ['test(repeat("a", 9999), "a*a*a*a*b")', b(false)],
    ];
    for (const [src, expected] of cases) {
      const [v, used] = runSteps(src);
      expect(v, src).toEqual(expected);
      expect(used, src).toBeLessThan(FORMULA_STEP_BUDGET / 2);
    }
    // A program near the size cap over 10,000 characters: the run's budget ends it, a bounded
    // number of steps past zero (at most one text position's work).
    const [v, used] = runSteps('test(repeat("a", 9999), "a{0,1000}b{0,1000}x")');
    expect(v).toEqual({ t: 'error', code: 'too_complex' });
    expect(used).toBeLessThan(FORMULA_STEP_BUDGET + 100);
    // Many matches: each search's setup is charged (re-review New 5).
    // The search arrays are reused, so 10,000 searches of a 1,000-instruction program are cheap.
    const [many, manyUsed] = runSteps('match(repeat("b", 9999), "|a{1000}").length()');
    expect(many).toEqual(n(10_000));
    expect(manyUsed).toBeLessThan(20_000);
    expect(run('match(repeat("b", 999), "|a").length()')).toEqual(n(1000));
    // The budget belongs to the run: calls in one run share it.
    const [once, onceUsed] = runSteps('test(repeat("a", 9999), "a{0,10}b")');
    expect(once).toEqual(b(false));
    expect(onceUsed).toBeGreaterThan(FORMULA_STEP_BUDGET / 4);
    expect(run('repeat("a", 4).split("").map(test(repeat("a", 9999), "a{0,10}b"))')).toEqual({ t: 'error', code: 'too_complex' });
  });

  it('the program cache is bounded by instructions, least recently used out', () => {
    for (let i = 0; i < 40; i++) expect(run(`test("a", "a{1000}b{1000}c{1000}d{${900 + i}}")`)).toEqual(b(false));
    expect(REGEX_CACHE_INSTRUCTIONS).toBe(100_000);
    expect(regexCacheSize()).toBeLessThanOrEqual(REGEX_CACHE_INSTRUCTIONS);
    expect(regexCacheSize()).toBeGreaterThan(REGEX_CACHE_INSTRUCTIONS - 5_000);
  });

  it('walks over shared nested lists spend the run budget instead of taking N³ time (P4-R51)', () => {
    // b and c hold the same inner list N times: N³ nodes from about 3N evaluated steps.
    const shared = (n: number, use: string) => `let(a, repeat("a", ${n}).split("").map([]), let(b, a.map(a), let(c, b.map(b), ${use})))`;
    for (const [n, use] of [
      [2000, 'sum(c)'],
      [2000, 'max(c)'],
      [300, 'unique(c).length()'],
      [300, 'c == c'],
      [300, 'includes([c], c)'],
      [300, 'format(c)'],
      [300, 'c.join(",")'],
    ] as const) {
      const [v, used] = runSteps(shared(n, use));
      expect(v, use).toEqual({ t: 'error', code: 'too_complex' });
      expect(used, use).toBeLessThanOrEqual(FORMULA_STEP_BUDGET + 1);
    }
    // Small shared lists still work.
    expect(run(shared(10, 'sum(c)'))).toEqual(n(0));
    expect(run(shared(10, 'unique(c).length()'))).toEqual(n(1));
  });

  it('random patterns either match as V8 does or are refused (differential fuzz)', () => {
    // A seeded generator over the supported grammar; compares every match's span and groups.
    let seed = 20261201;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const pick = <T,>(xs: readonly T[]): T => xs[rnd(xs.length)]!;
    const ATOMS = ['a', 'b', 'x', '.', '[ab]', '[^a]', String.raw`\d`, String.raw`\w`, String.raw`\s`, '-', ' '];
    const ASSERTS = ['^', '$', String.raw`\b`, String.raw`\B`];
    const QUANTS = ['', '', '', '*', '+', '?', '{0,2}', '{1,3}', '{2}', '{1,}'];
    const gen = (depth: number): string => {
      const parts: string[] = [];
      const len = 1 + rnd(3);
      for (let i = 0; i < len; i++) {
        const r = rnd(10);
        let atom: string;
        if (r < 2 && depth < 3) atom = `${pick(['(', '(?:', '(?<g' + depth + i + '>'])}${gen(depth + 1)}${rnd(3) ? '' : '|' + gen(depth + 1)})`;
        else if (r === 2) {
          parts.push(pick(ASSERTS));
          continue;
        } else atom = pick(ATOMS);
        const q = pick(QUANTS);
        parts.push(atom + q + (q && rnd(3) === 0 ? '?' : ''));
      }
      return parts.join('') + (rnd(6) === 0 ? '|' + pick(ATOMS) : '');
    };
    const TEXTS = ['', 'a', 'ab', 'aab', 'abab', 'b a', 'xax', 'a1 b2', 'aaa bbb', 'x-1-ab', 'ba ab\nab'];
    let ran = 0;
    let refused = 0;
    for (let k = 0; k < 3000; k++) {
      const pattern = gen(0);
      let native: RegExp | null = null;
      try {
        native = new RegExp(pattern, 'g');
      } catch {
        native = null;
      }
      let re: Regex;
      try {
        re = compileRegex(pattern, { maxProgram: 5000, maxRepeat: 1000 }, () => {});
      } catch (e) {
        expect(e, pattern).toBeInstanceOf(RegexUnsupported);
        refused++;
        continue;
      }
      expect(native, `${pattern} compiles here but not in V8`).not.toBeNull();
      ran++;
      for (const t of TEXTS) {
        const ours = [...new Searcher(re, t, () => {}).all()].map((m) => {
          const groups: (string | undefined)[] = [];
          for (let g = 1; g <= re.groups; g++) {
            const a = m.caps[g * 2]!;
            const z = m.caps[g * 2 + 1]!;
            groups.push(a < 0 || z < 0 ? undefined : t.slice(a, z));
          }
          return [m.start, t.slice(m.start, m.end), ...groups];
        });
        const theirs = [...t.matchAll(native!)].map((m) => [m.index, ...m]);
        expect(ours, `${pattern} on ${JSON.stringify(t)}`).toEqual(theirs);
      }
    }
    expect(ran).toBeGreaterThan(1000);
    expect(refused).toBeGreaterThan(100);
  });

  it('replacement work and output are charged (re-review New 2)', () => {
    for (const src of [
      'replaceAll(repeat("a", 9999), "(x)?", repeat("$1", 5000))',
      'replaceAll(repeat("a", 999), "(x)?", repeat("$1", 49999))',
      'replaceAll(repeat("a", 9999), "a", repeat("b", 11))',
    ]) {
      const [v, used] = runSteps(src);
      expect(v, src).toEqual({ t: 'error', code: 'too_complex' });
      // One call's charge for its parsed replacement may pass zero by at most 100,000 / 8 steps.
      expect(used, src).toBeLessThan(FORMULA_STEP_BUDGET + 12_500);
    }
    // Output past the text limit is refused before it is built.
    expect(runSteps('replaceAll(repeat("a", 9999), "a", repeat("b", 10))')[1]).toBeLessThan(FORMULA_STEP_BUDGET);
    expect(run('replaceAll(repeat("a", 9999), "a", repeat("b", 10))')).toMatchObject({ t: 'text' });
  });

  it('text built, copied or compared spends 1 step per 64 characters (P4-R54)', () => {
    const big = 'let(t, repeat("x", 99998), let(l, repeat("a", 9999).split("").map(t + "y"), ';
    for (const src of [
      big + 'includes(l, t + "z")))',
      big + 'unique(l).length()))',
      big + 'l == l))',
      'let(t, repeat("x", 99999), unique(repeat("a", 9999).split("").map(t)).length())',
      'let(t, repeat("x", 99999), sort(repeat("a", 9999).split("").map(t)).length())',
      'let(t, repeat("x", 99999), repeat("a", 9999).split("").map(t).join("").length())',
      'let(t, repeat("x", 50000), repeat("a", 9999).split("").map(substring(t, 1)).length())',
      'let(t, repeat("x", 50000), repeat("a", 9999).split("").map(upper(t)).length())',
      'let(t, repeat("x", 50000), repeat("a", 9999).split("").map(format(t + 1)).length())',
      'let(t, repeat("x", 50000), repeat("a", 9999).split("").map(style(t, "b")).length())',
    ]) {
      const [v, used] = runSteps(src);
      expect(v, src).toEqual({ t: 'error', code: 'too_complex' });
      expect(used, src).toBeLessThan(FORMULA_STEP_BUDGET + 2_000);
    }
    // A single text value is capped at 100,000 characters.
    expect(run('repeat("x", 100000) + "y"')).toEqual({ t: 'error', code: 'too_complex' });
    expect(run('repeat("x", 99999) + "y"')).toMatchObject({ t: 'text' });
    expect(run('[repeat("x", 99999), "y"].join(",")')).toEqual({ t: 'error', code: 'too_complex' });
    // Charged by length: 64,000 characters built by `+` cost 1,000 steps.
    const [, used] = runSteps('length(repeat("x", 63999) + "y")');
    expect(used).toBeGreaterThanOrEqual(2_000);
    expect(used).toBeLessThan(2_100);
  });

  it('fix round 3: class width, nested keys and text ordering are charged by size (P4-R55)', () => {
    const steps = (src: string) => {
      const [v, used] = runSteps(src);
      return { v, used };
    };
    // N1: a class of 94 negated escapes costs one lookup per character, not 94 range scans.
    const wide = `[^${'\\S'.repeat(94)}]{0,1000}x`;
    expect(wide.length).toBe(200);
    const n1 = steps(`test(repeat("\uFEFF", 9999), "${wide}")`);
    expect(n1.v).toEqual({ t: 'error', code: 'too_complex' });
    expect(n1.used).toBeLessThan(FORMULA_STEP_BUDGET + 100);
    expect(run(`test("a \uFEFF", "[^${'\\S'.repeat(94)}]")`)).toEqual(b(true));
    expect(run(`match("a\u00a0b c", "[^\\S\\D]|\\S")`)).toEqual(list(s('a'), s('b'), s('c')));
    // N2: a key 450 levels deep around one 99,999-character text is built once and charged by size.
    const deep = `[repeat("x", 99999)]${'.map([current, 1])'.repeat(450)}`;
    const once = steps(`let(l, ${deep}, unique(l).length())`);
    expect(once.v).toEqual(n(1));
    expect(once.used).toBeGreaterThan(4_000);
    expect(once.used).toBeLessThan(12_000);
    const sixty = steps(`let(l, ${deep}, repeat("a", 60).split("").map(unique(l).length()).sum())`);
    expect(sixty.v).toEqual({ t: 'error', code: 'too_complex' });
    expect(sixty.used).toBeLessThan(FORMULA_STEP_BUDGET + 2_000);
    // < <= > >= between texts read them: charged like ==.
    for (const op of ['a < b', 'a <= b', 'a > b', 'a >= b', 'larger(a, b)', 'smallerEq(a, b)']) {
      const r = steps(`let(a, repeat("x", 99999) + "y", let(b, repeat("x", 99999) + "z", repeat("a", 9999).split("").map(${op}).length()))`);
      expect(r.v, op).toEqual({ t: 'error', code: 'too_complex' });
      expect(r.used, op).toBeLessThan(FORMULA_STEP_BUDGET + 2_000);
    }
    expect(run('"abc" < "abd"')).toEqual(b(true));
    // Other readers: trim scans what it drops; long units, dates and style names are not read.
    expect(steps('let(t, repeat(" ", 99999), repeat("a", 9999).split("").map(trim(t)).length())').v).toEqual({ t: 'error', code: 'too_complex' });
    const unit = steps('dateAdd(today(), 1, repeat("x", 99999))');
    expect(unit.v).toMatchObject({ t: 'error', code: 'type' });
    expect(unit.used).toBeLessThan(2_000);
    const date = steps('parseDate(repeat("2", 99999))');
    expect(date.v).toEqual(EMPTY);
    expect(date.used).toBeLessThan(2_000);
    const name = steps('style("a", repeat("x", 99999))');
    expect(name.v).toEqual({ t: 'text', v: 'a', s: [{ type: 'text', text: 'a', styles: {} }] });
    expect(name.used).toBeLessThan(2_000);
    expect(run('style("a", "toString", "b")')).toEqual({ t: 'text', v: 'a', s: [{ type: 'text', text: 'a', styles: { bold: true } }] });
  });

  it('fix round 4: building a class, `.` or an escape is charged by its ranges (re-review 3)', () => {
    /** Engine work units charged for compiling `pattern` (instructions plus construction). */
    const units = (pattern: string) => {
      let work = 0;
      compileRegex(pattern, { maxProgram: 5000, maxRepeat: 1000 }, (w) => {
        work += w;
      });
      return work;
    };
    const S93 = '\\S'.repeat(93);
    // A literal costs its instructions only: 190 characters, SAVE, SAVE, MATCH.
    expect(units('a'.repeat(190))).toBe(193);
    // `.` (4 ranges) and \w (4 ranges) are charged by their ranges on top of their instruction.
    expect(units('.'.repeat(190))).toBe(193 + 190 * 4);
    expect(units('\\w'.repeat(95))).toBe(98 + 95 * 4);
    // A class: every range read (\S is 11), the merge of the distinct ones, its complement, and a
    // 128-entry table with the result's bounds.
    expect(units(`[^${S93}xy]`)).toBeGreaterThanOrEqual(4 + 93 * 11 + 128);
    expect(units('[a]')).toBe(4 + 1 + 1 + 128 + 1);
    // `.` and the escapes are built once, not per pattern.
    for (const p of ['.', '\\d', '\\D', '\\w', '\\W', '\\s', '\\S']) {
      const [a, z] = [compileRegex(p, { maxProgram: 10, maxRepeat: 10 }, () => {}), compileRegex(`x${p}`, { maxProgram: 10, maxRepeat: 10 }, () => {})];
      expect(a.code[1]!.test, p).toBe(z.code[2]!.test);
    }
    // The review's probes, mapped over distinct patterns so the program cache never hits: each
    // ends with too_complex, and each row's compile now spends at least what it builds.
    const probes = [
      ['negated \\S class', `"[^" + repeat("\\S", 93) + "]" + key`, 93 * 11 + 128],
      ['191-character literal', `"[^${S93}xy]" + key`, 93 * 11 + 128],
      ['190 dots', 'repeat(".", 190) + key', 190 * 5],
      ['95 \\w', 'repeat("\\w", 95) + key', 95 * 5],
    ] as const;
    expect(`[^${S93}xy]`.length).toBe(191);
    for (const [name, pattern, perCompile] of probes) {
      // `key` makes each row's pattern one no earlier run has cached.
      const map = (rows: number, from: number) => `repeat("a", ${rows}).split("").map(let(key, index + ${from}, test("a", ${pattern})))`;
      const [v, used] = runSteps(map(9999, 10_000));
      expect(v, name).toEqual({ t: 'error', code: 'too_complex' });
      expect(used, name).toBeLessThan(FORMULA_STEP_BUDGET + 1_000);
      const [ten, tenUsed] = runSteps(map(10, 0));
      expect(ten, name).toMatchObject({ t: 'list' });
      expect(tenUsed / 10, name).toBeGreaterThanOrEqual(perCompile / 16);
    }
  });

  it('defaultRegistry holds the library', () => {
    for (const name of ['length', 'test', 'style', 'round', 'now', 'sort', 'name', 'map']) expect(defaultRegistry.get(name), name).toBeDefined();
    expect(defaultRegistry.get('now')!.volatile).toBe(true);
    expect(defaultRegistry.get('today')!.volatile).toBe(true);
  });
});
