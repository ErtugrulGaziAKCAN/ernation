// Walks the typed tree (no eval, no new Function: the CSP forbids both, and this also runs in the
// browser). Every node costs one step of the run's budget (ctx.budget, FORMULA_STEP_BUDGET); a
// text or list past its limit, or a budget overrun, ends the run with too_complex. Error values pass through operators and calls.
// Empty acts as 0, "", [] and false; division by zero is empty.
import type { InlineContent } from '../blocks/types';
import type { Computed, DateValue } from '../database';
import { formatDateValue, partsIn, utcMs } from '../database/display';
import type { TNode } from './check';
import { FORMULA_MAX_LIST, FORMULA_MAX_TEXT, FORMULA_STEP_BUDGET, type EvalCtx, type StepBudget } from './types';

/** Thrown to end a run with too_complex; library functions may throw it too. */
export class TooComplex {}

/** Spends `n` steps of the run's budget; past zero the run ends with too_complex. */
export function spend(budget: StepBudget, n = 1): void {
  if ((budget.left -= n) < 0) throw new TooComplex();
}

/** Characters of text per step: building, copying or comparing text spends 1 step per 64 (P4-R54). */
export const TEXT_CHARS_PER_STEP = 64;

/** Spends the steps for `chars` characters of text built, copied or compared. */
export function spendText(budget: StepBudget, chars: number): void {
  spend(budget, chars / TEXT_CHARS_PER_STEP);
}

/** A text result: past FORMULA_MAX_TEXT the run ends with too_complex; its length is spent. */
export function textOut(budget: StepBudget, v: string): string {
  if (v.length > FORMULA_MAX_TEXT) throw new TooComplex();
  spendText(budget, v.length);
  return v;
}

/**
 * The context of one formula run, with a fresh step budget (P4-R51: one budget per run). `steps`:
 * a smaller budget for this run (the Workspace DO's per-call total, P4-R83), never a larger one.
 */
export function newEvalCtx(world: Omit<EvalCtx, 'budget'>, steps: number = FORMULA_STEP_BUDGET): EvalCtx {
  return { ...world, budget: { left: Math.min(FORMULA_STEP_BUDGET, steps) } };
}

/**
 * A host stack overflow: V8 and JavaScriptCore throw RangeError "Maximum call stack size
 * exceeded", Firefox InternalError "too much recursion". Other RangeErrors are bugs and surface.
 */
export function isStackOverflow(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return (e instanceof RangeError && /call stack/i.test(e.message)) || (e.name === 'InternalError' && /too much recursion/i.test(e.message));
}

const EMPTY: Computed = { t: 'empty' };
const typeError = (expected: string, got: Computed): Computed => ({ t: 'error', code: 'type', params: { expected, got: got.t } });

/** Checks a value against the text and list limits. */
export function withinLimits(v: Computed): Computed {
  if ((v.t === 'text' && v.v.length > FORMULA_MAX_TEXT) || (v.t === 'list' && v.v.length > FORMULA_MAX_LIST)) throw new TooComplex();
  return v;
}

/**
 * Epoch ms of a stored date point: a date-only day at UTC midnight, a wall time in its zone, and a
 * floating wall time (zone null, P5-R75) in `floating`: the formula's zone (the workspace's at
 * write time), UTC when the caller has none.
 */
export function pointMs(s: string, tz: string | null, floating = 'UTC'): number {
  const [date, time] = s.split('T') as [string, string | undefined];
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = time ? (time.split(':').map(Number) as [number, number]) : [0, 0];
  const wall = utcMs(y, m, d, h, mi);
  const zone = tz ?? floating;
  if (!time || zone === 'UTC') return wall;
  tz = zone;
  // The zone's offset at that wall time, refined once for a change of offset in between.
  let ms = wall;
  for (let i = 0; i < 2; i++) {
    const p = partsIn(ms, tz);
    ms += wall - utcMs(p.y, p.m, p.d, p.h, p.mi);
  }
  return ms;
}

/**
 * A value as text, as `+` and `format()` show it (dates in English, like Notion's output). Each
 * value visited costs a step, and every text it builds its length (a text as itself is free).
 */
export function formatValue(v: Computed, ctx: EvalCtx): string {
  spend(ctx.budget);
  if (v.t === 'text') return v.v;
  let out: string;
  switch (v.t) {
    case 'number':
      out = String(v.v);
      break;
    case 'boolean':
      out = v.v ? 'true' : 'false';
      break;
    case 'date':
      out = formatDateValue(v.v, { date_format: 'full', time_format: '12' }, { locale: 'en', tz: ctx.tz, now: ctx.now });
      break;
    case 'person':
      out = ctx.user(v.v)?.name ?? '';
      break;
    case 'page': {
      const row = ctx.page(v.v);
      const title = row ? ctx.propValue(row, 'title') : EMPTY;
      out = title.t === 'text' ? title.v : '';
      break;
    }
    case 'list': {
      const parts: string[] = [];
      let size = 0;
      for (const item of v.v) {
        const s = formatValue(item, ctx);
        size += s.length + 2;
        if (size > FORMULA_MAX_TEXT + 2) throw new TooComplex();
        parts.push(s);
      }
      out = parts.join(', ');
      break;
    }
    case 'groups':
      out = v.v.map((g) => `${g.key}: ${g.n}`).join(', ');
      break;
    default:
      out = ''; // empty, error
  }
  return textOut(ctx.budget, out);
}

const pieces = (t: { v: string; s?: InlineContent[] }): InlineContent[] => t.s ?? (t.v ? [{ type: 'text', text: t.v, styles: {} }] : []);

/** `a + b` with a text side: the other side formatted, styled pieces kept. */
export function concatText(a: Computed, b: Computed, ctx: EvalCtx): Computed {
  const l = a.t === 'text' ? a : { v: formatValue(a, ctx) };
  const r = b.t === 'text' ? b : { v: formatValue(b, ctx) };
  if (l.v.length + r.v.length > FORMULA_MAX_TEXT) throw new TooComplex();
  const v = textOut(ctx.budget, l.v + r.v);
  if (!('s' in l && l.s) && !('s' in r && r.s)) return { t: 'text', v };
  const s = [...pieces(l), ...pieces(r)];
  spend(ctx.budget, s.length / 8);
  return { t: 'text', v, s };
}

function sameDate(a: DateValue, b: DateValue): boolean {
  return a.start === b.start && (a.end ?? null) === (b.end ?? null) && (a.tz ?? null) === (b.tz ?? null);
}

/** Deep equality of two values of one type (text ignores styles). Each pair visited costs a step. */
export function sameValue(a: Computed, b: Computed, budget: StepBudget): boolean {
  spend(budget);
  if (a.t !== b.t) return false;
  switch (a.t) {
    case 'list': {
      const bv = (b as typeof a).v;
      return a.v.length === bv.length && a.v.every((x, i) => sameValue(x, bv[i]!, budget));
    }
    case 'date':
      return sameDate(a.v, (b as typeof a).v);
    case 'groups':
      return JSON.stringify(a.v) === JSON.stringify((b as typeof a).v);
    case 'empty':
      return true;
    case 'error':
      return a.code === (b as typeof a).code;
    case 'text': {
      // Comparing (and flattening a text built by `+`) reads its characters.
      const bv = (b as typeof a).v;
      if (a.v.length === bv.length) spendText(budget, a.v.length);
      return a.v === bv;
    }
    default:
      return a.v === (b as typeof a).v;
  }
}

/**
 * Order of two values of one ordered type (number, text by code unit, boolean, date start); null
 * otherwise. A text comparison spends the characters it may read: the shorter text's length.
 */
export function compareValues(a: Computed, b: Computed, budget: StepBudget, zone = 'UTC'): number | null {
  if (a.t === 'number' && b.t === 'number') return a.v - b.v;
  if (a.t === 'text' && b.t === 'text') {
    spendText(budget, Math.min(a.v.length, b.v.length));
    return a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
  }
  if (a.t === 'boolean' && b.t === 'boolean') return Number(a.v) - Number(b.v);
  if (a.t === 'date' && b.t === 'date') return pointMs(a.v.start, a.v.tz, zone) - pointMs(b.v.start, b.v.tz, zone);
  return null;
}

/** What empty stands for next to a value of `like`'s type, or null when it has no zero (dates, people, pages). */
function zeroLike(like: Computed): Computed | null {
  switch (like.t) {
    case 'number':
      return { t: 'number', v: 0 };
    case 'text':
      return { t: 'text', v: '' };
    case 'boolean':
      return { t: 'boolean', v: false };
    case 'list':
      return { t: 'list', v: [] };
    default:
      return null;
  }
}

/** A comparison operator over two values, with empty taking the zero of the other side's type. */
export function compare(op: '==' | '!=' | '<' | '<=' | '>' | '>=', a: Computed, b: Computed, budget: StepBudget, zone = 'UTC'): Computed {
  let l = a;
  let r = b;
  if (l.t === 'empty' && r.t === 'empty') {
    l = r = { t: 'number', v: 0 };
  } else if (l.t === 'empty' || r.t === 'empty') {
    const zero = zeroLike(l.t === 'empty' ? r : l);
    if (!zero) return { t: 'boolean', v: op === '!=' };
    if (l.t === 'empty') l = zero;
    else r = zero;
  }
  if (l.t !== r.t) return typeError(l.t, r);
  if (op === '==' || op === '!=') return { t: 'boolean', v: sameValue(l, r, budget) === (op === '==') };
  const c = compareValues(l, r, budget, zone);
  if (c === null) return typeError('number', l);
  const v = op === '<' ? c < 0 : op === '<=' ? c <= 0 : op === '>' ? c > 0 : c >= 0;
  return { t: 'boolean', v };
}

/** An arithmetic operator; division by zero and non-finite results are empty. */
export function arith(op: '+' | '-' | '*' | '/' | '%' | '^', a: number, b: number): Computed {
  if ((op === '/' || op === '%') && b === 0) return EMPTY;
  const v = op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : op === '/' ? a / b : op === '%' ? a % b : a ** b;
  return Number.isFinite(v) ? { t: 'number', v } : EMPTY;
}

/** Runs a checked tree. Throws TooComplex (or a stack overflow); compileFormula's run turns both into too_complex. */
export function evaluate(tree: TNode, slotCount: number, ctx: EvalCtx): Computed {
  const slots: Computed[] = new Array<Computed>(slotCount).fill(EMPTY);
  const { budget } = ctx;

  const num = (v: Computed): number | Computed => (v.t === 'number' ? v.v : v.t === 'empty' ? 0 : typeError('number', v));
  const truth = (v: Computed): boolean | Computed => (v.t === 'boolean' ? v.v : v.t === 'empty' ? false : typeError('boolean', v));

  function ev(n: TNode): Computed {
    spend(budget);
    return withinLimits(step(n));
  }

  function step(n: TNode): Computed {
    switch (n.k) {
      case 'const':
        return n.v;
      case 'slot':
        return slots[n.slot]!;
      case 'list': {
        const v: Computed[] = [];
        for (const item of n.items) {
          const x = ev(item);
          if (x.t === 'error') return x;
          v.push(x);
        }
        return { t: 'list', v };
      }
      case 'let':
        n.slots.forEach((slot, i) => (slots[slot] = ev(n.values[i]!)));
        return ev(n.body);
      case 'prop': {
        if (!n.recv) return ctx.propValue(ctx.row, n.id);
        const page = ev(n.recv);
        if (page.t === 'error' || page.t === 'empty') return page;
        if (page.t !== 'page') return typeError('page', page);
        const row = ctx.page(page.v);
        return row ? ctx.propValue(row, n.id) : EMPTY;
      }
      case 'call': {
        const { lambda } = n;
        const args: Computed[] = [];
        for (let i = 0; i < n.args.length; i++) {
          if (i === lambda?.arg) {
            args.push(EMPTY);
            continue;
          }
          const v = ev(n.args[i]!);
          if (v.t === 'error') return v;
          args.push(v);
        }
        if (!lambda) return n.fn.run(args, ctx);
        const body = n.args[lambda.arg]!;
        return n.fn.run(args, ctx, (current, index) => {
          slots[lambda.current] = current;
          slots[lambda.index] = { t: 'number', v: index };
          return ev(body);
        });
      }
      case 'unary': {
        const v = ev(n.arg);
        if (v.t === 'error') return v;
        if (n.op === '!') {
          const b = truth(v);
          return typeof b === 'boolean' ? { t: 'boolean', v: !b } : b;
        }
        const x = num(v);
        return typeof x === 'number' ? { t: 'number', v: n.op === '-' ? -x : x } : x;
      }
      case 'add':
      case 'arith': {
        const l = ev(n.left);
        if (l.t === 'error') return l;
        const r = ev(n.right);
        if (r.t === 'error') return r;
        if (n.k === 'add' && (n.mode === 'text' || (n.mode === 'dyn' && (l.t === 'text' || r.t === 'text')))) return concatText(l, r, ctx);
        const a = num(l);
        if (typeof a !== 'number') return a;
        const b = num(r);
        if (typeof b !== 'number') return b;
        return arith(n.k === 'add' ? '+' : n.op, a, b);
      }
      case 'cmp': {
        const l = ev(n.left);
        if (l.t === 'error') return l;
        const r = ev(n.right);
        if (r.t === 'error') return r;
        return compare(n.op, l, r, budget, ctx.tz);
      }
      case 'logic': {
        const l = ev(n.left);
        if (l.t === 'error') return l;
        const a = truth(l);
        if (typeof a !== 'boolean') return a;
        // Short-circuit: `false and …` and `true or …` do not evaluate their right side.
        if (a === (n.op === '||')) return { t: 'boolean', v: a };
        const r = ev(n.right);
        if (r.t === 'error') return r;
        const b = truth(r);
        return typeof b === 'boolean' ? { t: 'boolean', v: b } : b;
      }
      case 'cond': {
        const t = ev(n.test);
        if (t.t === 'error') return t;
        const c = truth(t);
        if (typeof c !== 'boolean') return c;
        return ev(c ? n.then : n.else);
      }
    }
  }

  return ev(tree);
}
