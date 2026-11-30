import { describe, expect, it } from 'vitest';
import { compileFormula, createRegistry, createTypeEnv, FORMULA_MAX_CHARS, FORMULA_MAX_HEIGHT, type FormulaError } from '../src/formula';
import { OWN, SCHEMAS, evalCtx } from './fixtures/formula';

const registry = createRegistry();
const env = createTypeEnv(OWN, SCHEMAS, registry);

function value(src: string) {
  const c = compileFormula(src, env, registry);
  if (!c.ok) throw new Error(`${src}: ${JSON.stringify(c.error)}`);
  return c.formula.run(evalCtx());
}
function error(src: string): FormulaError {
  const c = compileFormula(src, env, registry);
  if (c.ok) throw new Error(`${src} compiled to ${JSON.stringify(c.formula.type)}`);
  return c.error;
}

describe('formula syntax and operators', () => {
  it.each([
    ['1 + 2 * 3 ^ 2', 19],
    ['2 ^ 3 ^ 2', 512],
    ['-2 ^ 2', -4],
    ['10 % 3', 1],
    ['7 / 2', 3.5],
    ['/* not */ 1', 1],
    ['1 +\n\t2 *\n\t\t3', 7],
    ['(1 + 2) * 3', 9],
    ['1.5e2 - +1', 149],
  ])('%s = %s', (src, v) => {
    expect(value(src)).toEqual({ t: 'number', v });
  });

  it.each([
    ['1 < 2 and 2 >= 2', true],
    ['!false && not false', true],
    ['true || false and false', true],
    ['(1 == 1) != false', true],
    ['"a" < "b"', true],
  ])('%s = %s', (src, v) => {
    expect(value(src)).toEqual({ t: 'boolean', v });
  });

  it('ternary picks a branch and nests to the right', () => {
    expect(value('true ? "a" : "b"')).toEqual({ t: 'text', v: 'a' });
    expect(value('false ? 1 : true ? 2 : 3')).toEqual({ t: 'number', v: 2 });
  });

  it('text literals unescape \\" \\\\ and \\n', () => {
    expect(value('"a\\"b\\\\c\\nd"')).toEqual({ t: 'text', v: 'a"b\\c\nd' });
  });

  it('list literals', () => {
    expect(value('[1, 2 + 1, []]')).toEqual({ t: 'list', v: [{ t: 'number', v: 1 }, { t: 'number', v: 3 }, { t: 'list', v: [] }] });
  });
});

describe('formula compile errors', () => {
  it('a syntax error names its position', () => {
    expect(error('1 +')).toEqual({ code: 'syntax', params: { at: 3 } });
    expect(error('1 2')).toEqual({ code: 'syntax', params: { at: 2 } });
    expect(error('"abc')).toEqual({ code: 'syntax', params: { at: 0 } });
    expect(error('1 /* x')).toEqual({ code: 'syntax', params: { at: 2 } });
    expect(error('1 # 2')).toEqual({ code: 'syntax', params: { at: 2 } });
    expect(error('')).toEqual({ code: 'syntax', params: { at: 0 } });
  });

  it('comparisons and equalities do not chain (parentheses allow it)', () => {
    expect(error('1 == 1 != false')).toEqual({ code: 'syntax', params: { at: 7 } });
    expect(error('1 < 2 == true')).toEqual({ code: 'syntax', params: { at: 6 } });
    expect(error('1 == 2 < 3')).toEqual({ code: 'syntax', params: { at: 7 } });
    expect(error('1 < 2 < 3')).toEqual({ code: 'syntax', params: { at: 6 } });
    expect(value('(1 < 2) == (2 > 1)')).toEqual({ t: 'boolean', v: true });
  });

  it('unknown names', () => {
    expect(error('foo(1)')).toEqual({ code: 'unknown_function', params: { name: 'foo' } });
    expect(error('1.foo()')).toEqual({ code: 'unknown_function', params: { name: 'foo' } });
    expect(error('prop("Yok")')).toEqual({ code: 'unknown_property', params: { name: 'Yok' } });
    expect(error('1 + current')).toEqual({ code: 'syntax', params: { name: 'current', at: 4 } });
  });

  it('type errors', () => {
    expect(error('1 + true')).toEqual({ code: 'type', params: { expected: 'number', got: 'boolean' } });
    expect(error('1 == "1"')).toEqual({ code: 'type', params: { expected: 'number', got: 'text' } });
    expect(error('not 1')).toEqual({ code: 'type', params: { expected: 'boolean', got: 'number' } });
    expect(error('[1].map()')).toEqual({ code: 'type', params: { name: 'map', expected: '2', got: '1' } });
    expect(error('map(1, current)')).toEqual({ code: 'type', params: { name: 'map', expected: 'list', got: 'number' } });
  });

  it('65 nested parentheses and over-long text are too_complex', () => {
    expect(value(`${'('.repeat(64)}1${')'.repeat(64)}`)).toEqual({ t: 'number', v: 1 });
    expect(error(`${'('.repeat(65)}1${')'.repeat(65)}`)).toEqual({ code: 'too_complex' });
    expect(error('1'.padEnd(FORMULA_MAX_CHARS + 1, ' '))).toEqual({ code: 'too_complex' });
  });

  it('a tree taller than FORMULA_MAX_HEIGHT is too_complex, whatever the host stack', () => {
    // n terms of a + chain are n nodes tall; n method calls on a literal are n + 1.
    const sum = (terms: number) => Array<string>(terms).fill('1').join('+');
    expect(value(sum(FORMULA_MAX_HEIGHT))).toEqual({ t: 'number', v: FORMULA_MAX_HEIGHT });
    expect(error(sum(FORMULA_MAX_HEIGHT + 1))).toEqual({ code: 'too_complex' });
    expect(value(`[1]${'.map(1)'.repeat(FORMULA_MAX_HEIGHT - 2)}`)).toEqual({ t: 'list', v: [{ t: 'number', v: 1 }] });
    expect(error(`[1]${'.map(1)'.repeat(FORMULA_MAX_HEIGHT)}`)).toEqual({ code: 'too_complex' });
  });
});
