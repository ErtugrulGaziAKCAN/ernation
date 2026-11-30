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
    user: (id) => (id === USER ? { name: 'Ayşe Deneme', email: 'ayse@ornek.test' } : null),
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
      ['fromTimestamp(0)', { t: 'date', v: { start: '1970-01-01T00:00', end: null, tz: null } }],
      ['timestamp(now())', n(Date.UTC(2026, 10, 30, 9))],
      ['parseDate("x")', EMPTY],
      // Offsets run to ±14:00 with minutes under 60; times must exist.
      ['parseDate("2026-12-01T10:30+14:00")', { t: 'date', v: { start: '2026-11-30T20:30', end: null, tz: null } }],
      ['parseDate("2026-12-01T10:30-03:30")', { t: 'date', v: { start: '2026-12-01T14:00', end: null, tz: null } }],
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
    ]) {
      expect(run(`test("${input}", "${pattern}")`), pattern).toMatchObject({ t: 'error', code: 'regex_unsupported' });
    }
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
      ['(a*)*', ['b', 'aab']],
      ['(a|)*b', ['aab']],
      ['(?:a?)*?b', ['aab']],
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
    const [v, used] = runSteps('test(repeat("a", 9999), "a{0,3000}b")');
    expect(v).toEqual({ t: 'error', code: 'too_complex' });
    expect(used).toBeLessThan(FORMULA_STEP_BUDGET + 5_000);
    // The budget belongs to the run: calls in one run share it.
    const [once, onceUsed] = runSteps('test(repeat("a", 9999), "a{0,10}b")');
    expect(once).toEqual(b(false));
    expect(onceUsed).toBeGreaterThan(FORMULA_STEP_BUDGET / 4);
    expect(run('repeat("a", 4).split("").map(test(repeat("a", 9999), "a{0,10}b"))')).toEqual({ t: 'error', code: 'too_complex' });
  });

  it('the program cache is bounded by instructions, least recently used out', () => {
    for (let i = 0; i < 30; i++) expect(run(`test("a", "a{${19_000 + i}}")`)).toEqual(b(false));
    expect(regexCacheSize()).toBeLessThanOrEqual(REGEX_CACHE_INSTRUCTIONS);
    expect(regexCacheSize()).toBeGreaterThan(REGEX_CACHE_INSTRUCTIONS - 20_000);
    // A program over the cap is refused, and refusals are not kept.
    expect(run('test("a", "a{20000}")')).toMatchObject({ t: 'error', code: 'regex_unsupported' });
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

  it('defaultRegistry holds the library', () => {
    for (const name of ['length', 'test', 'style', 'round', 'now', 'sort', 'name', 'map']) expect(defaultRegistry.get(name), name).toBeDefined();
    expect(defaultRegistry.get('now')!.volatile).toBe(true);
    expect(defaultRegistry.get('today')!.volatile).toBe(true);
  });
});
