// P8-R100 (data hygiene): no string literal in the repository's tests may carry the owner's Notion
// content. `findRealLiterals` compares every string literal of the given source files with the texts
// and formulas of a private run folder's extract and answers only `file:line` and the kind of match,
// never the text itself. The public repository never holds a run folder, so the check runs only on
// the owner's machine (no-real-literals.test.ts skips without one).
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { FormulaSyntaxFail, lexFormula } from '@ernation/shared';

export type Literal = { file: string; line: number; text: string };
export type Hit = { at: string; kind: 'text' | 'contains' | 'formula' };

/** The digest a reviewed text is listed under in real-literals-known.json (never the text). */
export const digest = (text: string) => createHash('sha256').update(text.trim()).digest('hex');

/** Texts shorter than this are ordinary words, not anyone's content. */
export const EXACT_MIN = 8;
/** A real text at least this long found inside a literal is a hit. */
export const CONTAINED_MIN = 16;
/** A formula literal needs this many tokens before its skeleton is compared. */
const SKELETON_MIN = 12;
const SKELETON_SIMILAR = 0.85;
/** Shared distinctive string literals (not colours or style codes) with one real formula. */
const SHARED_LITERALS = 3;
const STYLE_WORDS = new Set(
  ['b', 'i', 'u', 's', 'c', 'default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']
    .flatMap((c) => [c, `${c}_background`]),
);

/**
 * The string literals of TypeScript/JavaScript source: '…', "…" and `…` (a `${…}` part read as `0`).
 * Comments and regular expression literals are skipped. Escapes are kept as written except \" \' \` \\.
 */
export function literalsOf(file: string, src: string): Literal[] {
  const out: Literal[] = [];
  let i = 0;
  let line = 1;
  let prev = '';
  const n = src.length;
  const eat = (c: string) => {
    if (c === '\n') line++;
  };
  const readQuoted = (q: string): string => {
    let v = '';
    i++;
    while (i < n && src[i] !== q) {
      if (src[i] === '\\' && i + 1 < n) {
        const e = src[i + 1]!;
        v += e === q || e === '\\' ? e : e === 'n' ? '\n' : e === 't' ? '\t' : `\\${e}`;
        eat(e);
        i += 2;
        continue;
      }
      if (q === '`' && src[i] === '$' && src[i + 1] === '{') {
        // A substitution: skipped to its closing brace (nested braces and strings counted).
        let depth = 1;
        i += 2;
        while (i < n && depth > 0) {
          const c = src[i]!;
          if (c === '{') depth++;
          else if (c === '}') depth--;
          else if (c === '"' || c === "'" || c === '`') {
            const at = line;
            const inner = readQuoted(c);
            out.push({ file, line: at, text: inner });
            continue;
          }
          eat(c);
          i++;
        }
        v += '0';
        continue;
      }
      eat(src[i]!);
      v += src[i];
      i++;
    }
    i++;
    return v;
  };
  while (i < n) {
    const c = src[i]!;
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end < 0 ? n : end + 2;
      for (let k = i; k < stop; k++) eat(src[k]!);
      i = stop;
      continue;
    }
    if (c === '/' && (prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev))) {
      // A regular expression literal.
      i++;
      let cls = false;
      while (i < n && src[i] !== '\n' && (cls || src[i] !== '/')) {
        if (src[i] === '\\') i++;
        else if (src[i] === '[') cls = true;
        else if (src[i] === ']') cls = false;
        i++;
      }
      i++;
      while (i < n && /[a-z]/i.test(src[i]!)) i++;
      prev = ')';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const at = line;
      out.push({ file, line: at, text: readQuoted(c) });
      prev = ')';
      continue;
    }
    eat(c);
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return out;
}

type Skeleton = { tokens: string[]; strings: Set<string> };

/** A formula's shape: string literals as S, numbers as N, the rest as written. Null when it does not lex. */
export function skeletonOf(src: string): Skeleton | null {
  let toks;
  try {
    toks = lexFormula(src);
  } catch (e) {
    if (e instanceof FormulaSyntaxFail) return null;
    throw e;
  }
  const tokens: string[] = [];
  const strings = new Set<string>();
  for (const t of toks) {
    if (t.k === 'eof') break;
    if (t.k === 'str') {
      tokens.push('S');
      if (t.v.trim().length >= 2 && !STYLE_WORDS.has(t.v)) strings.add(t.v);
    } else if (t.k === 'num') tokens.push('N');
    else tokens.push(String(t.v));
  }
  return { tokens, strings };
}

/** Dice similarity of two token sequences over their bigrams (multisets). */
export function similarity(a: string[], b: string[]): number {
  const grams = (xs: string[]) => {
    const m = new Map<string, number>();
    for (let k = 0; k + 1 < xs.length; k++) {
      const g = `${xs[k]}\u0000${xs[k + 1]}`;
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const ga = grams(a);
  const gb = grams(b);
  let both = 0;
  let total = 0;
  for (const v of ga.values()) total += v;
  for (const v of gb.values()) total += v;
  for (const [g, v] of ga) both += Math.min(v, gb.get(g) ?? 0);
  return total === 0 ? 0 : (2 * both) / total;
}

export type RealData = { texts: Set<string>; formulas: Skeleton[] };

/** Texts (titles, rich text, names, addresses, formula results) and formulas of one run's extract. */
export function readRealData(runDir: string): RealData {
  const texts = new Set<string>();
  const formulas: Skeleton[] = [];
  const keys = new Set(['plain_text', 'content', 'name', 'string', 'url', 'email', 'expression']);
  const walk = (v: unknown, key: string | null) => {
    if (typeof v === 'string') {
      if (key !== null && keys.has(key) && v.trim().length >= EXACT_MIN) texts.add(v.trim());
      if (key === 'expression') {
        const s = skeletonOf(v);
        if (s) formulas.push(s);
      }
      return;
    }
    if (Array.isArray(v)) for (const x of v) walk(x, key);
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  const extract = join(runDir, 'extract');
  for (const kind of existsSync(extract) ? readdirSync(extract) : []) {
    const dir = join(extract, kind);
    if (!statSync(dir).isDirectory()) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        walk(JSON.parse(readFileSync(join(dir, f), 'utf8')), null);
      } catch {
        // A file being written: not read.
      }
    }
  }
  return { texts, formulas };
}

/** Every literal of `literals` that matches `real`, as `file:line` and the kind only. */
export function findRealLiterals(literals: Literal[], real: RealData, root = '', known: ReadonlySet<string> = new Set()): Hit[] {
  const hits: Hit[] = [];
  const window = new Map<string, string[]>();
  for (const t of real.texts) {
    if (t.length < CONTAINED_MIN || known.has(digest(t))) continue;
    const k = t.slice(0, CONTAINED_MIN);
    window.set(k, [...(window.get(k) ?? []), t]);
  }
  for (const l of literals) {
    const at = `${root ? relative(root, l.file) : l.file}:${l.line}`;
    const text = l.text.trim();
    if (text.length >= EXACT_MIN && real.texts.has(text) && !known.has(digest(text))) {
      hits.push({ at, kind: 'text' });
      continue;
    }
    let contained = false;
    for (let k = 0; !contained && k + CONTAINED_MIN <= l.text.length; k++) {
      for (const t of window.get(l.text.slice(k, k + CONTAINED_MIN)) ?? []) {
        if (l.text.startsWith(t, k)) {
          contained = true;
          break;
        }
      }
    }
    if (contained) {
      hits.push({ at, kind: 'contains' });
      continue;
    }
    if (!l.text.includes('(')) continue;
    const s = skeletonOf(l.text);
    if (!s) continue;
    const near = real.formulas.some((f) => {
      const shared = [...s.strings].filter((x) => f.strings.has(x)).length;
      if (shared >= SHARED_LITERALS) return true;
      return s.tokens.length >= SKELETON_MIN && f.tokens.length >= SKELETON_MIN && similarity(s.tokens, f.tokens) >= SKELETON_SIMILAR;
    });
    if (near) hits.push({ at, kind: 'formula' });
  }
  return hits;
}

/** The test sources of the repository (`*.ts`, `*.tsx`, `*.mjs` under the test folders). */
export function testSources(root: string): string[] {
  const dirs = ['shared/test', 'worker/test', 'web/test', 'tools/migrate/test', 'e2e', 'desktop/test'].map((d) => join(root, d));
  const out: string[] = [];
  const visit = (d: string) => {
    if (!existsSync(d)) return;
    for (const f of readdirSync(d)) {
      if (f === 'node_modules' || f.startsWith('.')) continue;
      const p = join(d, f);
      if (statSync(p).isDirectory()) visit(p);
      else if (/\.(ts|tsx|mjs|js)$/.test(f)) out.push(p);
    }
  };
  for (const d of dirs) visit(d);
  return out;
}
