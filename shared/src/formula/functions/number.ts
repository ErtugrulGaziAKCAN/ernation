// Numbers: rounding and math, the constants pi() and e(), aggregates over numbers and lists of
// numbers (min, max, sum, mean, median), formatNumber, and the arithmetic operators as functions.
// A non-finite result (sqrt(-1), ln(0)) is empty, as with the operators.
import type { Computed, FType } from '../../database';
import { arith, concatText, spend } from '../eval';
import type { Registry, StepBudget } from '../types';
import { ArgType, define, EMPTY, finite, isList, loose, num } from './util';

/** Half away from zero (round(2.5) = 3, round(-2.5) = -3), to `places` decimals. */
export function roundHalfAway(x: number, places = 0): number {
  const p = Math.trunc(places);
  const abs = Math.abs(x);
  let r: number;
  if (p === 0) r = Math.round(abs);
  else if (/e/i.test(String(abs))) r = Math.round(abs * 10 ** p) / 10 ** p;
  // Shifting by the exponent in text avoids 1.005 * 100 = 100.49999…
  else r = Number(`${Math.round(Number(`${abs}e${p}`))}e${-p}`);
  return x < 0 ? -r : r;
}

/**
 * Numbers of the arguments, lists flattened; empty items skipped. Each node visited costs a step:
 * nested lists can share items, so a small formula can build N³ nodes (P4-R51).
 */
function numbers(args: Computed[], budget: StepBudget): number[] {
  const out: number[] = [];
  const add = (v: Computed) => {
    spend(budget);
    if (v.t === 'number') out.push(v.v);
    else if (v.t === 'list') v.v.forEach(add);
    else if (v.t !== 'empty') throw new ArgType('number', v.t);
  };
  args.forEach(add);
  return out;
}

const numberish = (t: FType): boolean => t === 'number' || loose(t) || (isList(t) && numberish(t.list));

function aggregate(r: Registry, name: string, f: (xs: number[]) => Computed): void {
  define(r, name, {
    params: ['any'],
    rest: 'any',
    returns: (args, fail) => {
      const bad = args.find((t) => !numberish(t));
      return bad === undefined ? 'number' : fail('number', bad);
    },
    run: (args, ctx) => f(numbers(args, ctx.budget)),
  });
}

const median = (xs: number[]): Computed => {
  if (!xs.length) return EMPTY;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return finite(s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2);
};

let en: Intl.NumberFormat | undefined;

export function registerNumber(r: Registry): void {
  const unary = (name: string, f: (x: number) => number) =>
    define(r, name, { params: ['number'], returns: 'number', run: ([x]) => finite(f(num(x!))) });
  unary('ceil', Math.ceil);
  unary('floor', Math.floor);
  unary('abs', Math.abs);
  unary('sign', Math.sign);
  unary('sqrt', Math.sqrt);
  unary('cbrt', Math.cbrt);
  unary('exp', Math.exp);
  unary('ln', Math.log);
  unary('log10', Math.log10);
  unary('log2', Math.log2);
  unary('unaryMinus', (x) => -x);
  unary('unaryPlus', (x) => x);
  define(r, 'round', { params: ['number'], optional: ['number'], returns: 'number', run: ([x, p]) => finite(roundHalfAway(num(x!), p ? num(p) : 0)) });
  define(r, 'pi', { params: [], returns: 'number', run: () => ({ t: 'number', v: Math.PI }) });
  define(r, 'e', { params: [], returns: 'number', run: () => ({ t: 'number', v: Math.E }) });

  aggregate(r, 'sum', (xs) => finite(xs.reduce((a, b) => a + b, 0)));
  aggregate(r, 'min', (xs) => (xs.length ? finite(xs.reduce((a, b) => Math.min(a, b))) : EMPTY));
  aggregate(r, 'max', (xs) => (xs.length ? finite(xs.reduce((a, b) => Math.max(a, b))) : EMPTY));
  aggregate(r, 'mean', (xs) => (xs.length ? finite(xs.reduce((a, b) => a + b, 0) / xs.length) : EMPTY));
  aggregate(r, 'median', median);

  // en-US grouping with up to 2 decimals: formatNumber(1234.5) = "1,234.5". A value that rounds
  // to zero prints "0", never "-0".
  define(r, 'formatNumber', {
    params: ['number'],
    returns: 'text',
    run: ([x]) => {
      const v = (en ??= new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })).format(num(x!));
      return { t: 'text', v: v === '-0' ? '0' : v };
    },
  });

  // `add` is `+`: text on either side concatenates.
  define(r, 'add', {
    params: ['any', 'any'],
    returns: ([a, b], fail) => {
      if (a === 'text' || b === 'text') return 'text';
      if ((a === 'number' || loose(a!)) && (b === 'number' || loose(b!))) return a === 'any' || b === 'any' ? 'any' : 'number';
      return fail('number', a === 'number' || loose(a!) ? b! : a!);
    },
    run: ([a, b], ctx) => (a!.t === 'text' || b!.t === 'text' ? concatText(a!, b!, ctx) : arith('+', num(a!), num(b!))),
  });
  const binary = (name: string, op: '-' | '*' | '/' | '%' | '^') =>
    define(r, name, { params: ['number', 'number'], returns: 'number', run: ([a, b]) => arith(op, num(a!), num(b!)) });
  binary('subtract', '-');
  binary('multiply', '*');
  binary('divide', '/');
  binary('mod', '%');
  binary('pow', '^');
}
