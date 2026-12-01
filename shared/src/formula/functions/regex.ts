// Patterns: test, match, replace, replaceAll, on the linear-time engine of regex-engine.ts (P4-R50;
// JavaScript's engine backtracks and cannot be interrupted). Limits (P4-R54):
//  - a pattern over 200 characters, a repeat count over 1,000, a program over 5,000
//    instructions, or a pattern the engine refuses (back-references, lookaround, a quantified
//    body that can match empty, invalid syntax) → regex_unsupported;
//  - input over 10,000 characters, or output over FORMULA_MAX_TEXT → too_complex;
//  - all engine work (compiling, search setup, thread steps, copied captures) and replacement
//    work is spent from the run's step budget as it happens (P4-R51), REGEX_WORK_PER_STEP units
//    of engine work per step, replacement text at 1 step per 64 characters.
// Compiled programs are cached by pattern, least recently used first out, up to
// REGEX_CACHE_INSTRUCTIONS instructions in all; refusals are not cached.
import type { Computed } from '../../database';
import { spend, spendText, TooComplex } from '../eval';
import { FORMULA_MAX_TEXT, type EvalCtx, type Registry } from '../types';
import {
  compileRegex,
  expandReplacement,
  parseReplacement,
  RegexUnsupported,
  replacementLength,
  Searcher,
  type Charge,
  type Regex,
} from './regex-engine';
import { define, text } from './util';

export const REGEX_MAX_INPUT = 10_000;
export const REGEX_MAX_PATTERN = 200;
export const REGEX_MAX_REPEAT = 1_000;
export const REGEX_MAX_PROGRAM = 5_000;
export const REGEX_CACHE_INSTRUCTIONS = 100_000;
/** Engine work (thread steps, copied capture slots, compiled instructions) per budget step. */
export const REGEX_WORK_PER_STEP = 16;
/** Replacement pieces (literal runs, group references) per budget step. */
const PIECES_PER_STEP = 8;

const UNSUPPORTED: Computed = { t: 'error', code: 'regex_unsupported' };

const cache = new Map<string, Regex>();
let cached = 0;

const charge = (ctx: EvalCtx): Charge => (work) => spend(ctx.budget, work / REGEX_WORK_PER_STEP);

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
    re = compileRegex(pattern, { maxProgram: REGEX_MAX_PROGRAM, maxRepeat: REGEX_MAX_REPEAT }, charge(ctx));
  } catch (e) {
    if (e instanceof RegexUnsupported) return null;
    throw e;
  }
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
      return re ? { t: 'boolean', v: new Searcher(re, input(s!), charge(ctx)).search(0) !== null } : UNSUPPORTED;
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
      for (const m of new Searcher(re, t, charge(ctx)).all()) {
        spendText(ctx.budget, m.end - m.start);
        out.push({ t: 'text', v: t.slice(m.start, m.end) });
      }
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
        spendText(ctx.budget, by.length + t.length);
        const pieces = parseReplacement(by, re);
        // Output is charged and capped before it is built.
        let size = t.length;
        const parts: string[] = [];
        let last = 0;
        for (const m of new Searcher(re, t, charge(ctx)).all()) {
          const len = replacementLength(pieces, t, m);
          spend(ctx.budget, pieces.length / PIECES_PER_STEP);
          spendText(ctx.budget, len);
          size += len - (m.end - m.start);
          if (size > FORMULA_MAX_TEXT) throw new TooComplex();
          parts.push(t.slice(last, m.start), expandReplacement(pieces, t, m));
          last = m.end;
          if (!all) break;
        }
        parts.push(t.slice(last));
        return { t: 'text', v: parts.join('') };
      },
    });
  replace('replace', false);
  replace('replaceAll', true);
}
