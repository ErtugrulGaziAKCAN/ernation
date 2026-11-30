// Patterns: test, match, replace, replaceAll, on the linear-time engine of regex-engine.ts (P4-R50;
// JavaScript's engine backtracks and cannot be interrupted). Limits:
//  - a pattern over 200 characters, or one the engine refuses (back-references, lookaround,
//    invalid syntax, a program over REGEX_MAX_PROGRAM instructions) → regex_unsupported;
//  - input over 10,000 characters → too_complex;
//  - the engine's work is spent from the run's step budget (P4-R51), REGEX_WORK_PER_STEP units
//    of engine work per step, so a run that keeps matching ends with too_complex.
// Compiled programs are cached by pattern, least recently used first out, up to
// REGEX_CACHE_INSTRUCTIONS instructions in all; refusals are not cached.
import type { Computed } from '../../database';
import { spend, TooComplex } from '../eval';
import { FORMULA_MAX_TEXT, type EvalCtx, type Registry } from '../types';
import { allMatches, compileRegex, RegexUnsupported, searchRegex, substitute, type Charge, type Regex } from './regex-engine';
import { define, text } from './util';

export const REGEX_MAX_INPUT = 10_000;
export const REGEX_MAX_PATTERN = 200;
export const REGEX_MAX_PROGRAM = 20_000;
export const REGEX_CACHE_INSTRUCTIONS = 200_000;
/** Engine work (thread steps, copied capture slots, compiled instructions) per budget step. */
export const REGEX_WORK_PER_STEP = 16;

const UNSUPPORTED: Computed = { t: 'error', code: 'regex_unsupported' };

const cache = new Map<string, Regex>();
let cached = 0;

/** The compiled pattern, or null when it is refused. Compiling spends from the run's budget. */
function program(pattern: string, ctx: EvalCtx): Regex | null {
  if (pattern.length > REGEX_MAX_PATTERN) return null;
  const known = cache.get(pattern);
  if (known) {
    // Most recently used goes last.
    cache.delete(pattern);
    cache.set(pattern, known);
    return known;
  }
  let re: Regex;
  try {
    re = compileRegex(pattern, REGEX_MAX_PROGRAM);
  } catch (e) {
    if (!(e instanceof RegexUnsupported)) throw e;
    // A refusal may come after building a program up to the cap: charge as if it had.
    spend(ctx.budget, REGEX_MAX_PROGRAM / REGEX_WORK_PER_STEP);
    return null;
  }
  spend(ctx.budget, re.size / REGEX_WORK_PER_STEP);
  cache.set(pattern, re);
  cached += re.size;
  for (const [key, old] of cache) {
    if (cached <= REGEX_CACHE_INSTRUCTIONS) break;
    cache.delete(key);
    cached -= old.size;
  }
  return re;
}

/** Instructions held by the program cache (for tests). */
export const regexCacheSize = () => cached;

const charge = (ctx: EvalCtx): Charge => (work) => spend(ctx.budget, work / REGEX_WORK_PER_STEP);

function input(v: Computed): string {
  const s = text(v);
  if (s.length > REGEX_MAX_INPUT) throw new TooComplex();
  return s;
}

export function registerRegex(r: Registry): void {
  define(r, 'test', {
    params: ['text', 'text'],
    returns: 'boolean',
    run: ([s, p], ctx) => {
      const re = program(text(p!), ctx);
      return re ? { t: 'boolean', v: searchRegex(re, input(s!), 0, charge(ctx)) !== null } : UNSUPPORTED;
    },
  });
  define(r, 'match', {
    params: ['text', 'text'],
    returns: { list: 'text' },
    run: ([s, p], ctx) => {
      const re = program(text(p!), ctx);
      if (!re) return UNSUPPORTED;
      const t = input(s!);
      const out: Computed[] = [];
      for (const m of allMatches(re, t, charge(ctx))) out.push({ t: 'text', v: t.slice(m.start, m.end) });
      return { t: 'list', v: out };
    },
  });
  const replace = (name: string, all: boolean) =>
    define(r, name, {
      params: ['text', 'text', 'text'],
      returns: 'text',
      run: ([s, p, w], ctx) => {
        const re = program(text(p!), ctx);
        if (!re) return UNSUPPORTED;
        const t = input(s!);
        const by = text(w!);
        let out = '';
        let last = 0;
        for (const m of allMatches(re, t, charge(ctx))) {
          out += t.slice(last, m.start) + substitute(by, t, m, re);
          if (out.length > FORMULA_MAX_TEXT) throw new TooComplex();
          last = m.end;
          if (!all) break;
        }
        out += t.slice(last);
        if (out.length > FORMULA_MAX_TEXT) throw new TooComplex();
        return { t: 'text', v: out };
      },
    });
  replace('replace', false);
  replace('replaceAll', true);
}
