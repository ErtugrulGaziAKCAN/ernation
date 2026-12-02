// Formulas: Notion's expression tokens rewritten to ErNation's `prop("…")` (F13), and the strict
// check every rewritten formula passes before any load (F14). A refusal names the database, the
// property and the construct ErNation cannot run, never the formula's text.
import { createTypeEnv, defaultRegistry, type Schema } from '@ernation/shared';
import { check } from '@ernation/shared/src/formula/check';
import { compileRegex, RegexUnsupported } from '@ernation/shared/src/formula/functions/regex-engine';
import { REGEX_MAX_PATTERN, REGEX_MAX_PROGRAM, REGEX_MAX_REPEAT } from '@ernation/shared/src/formula/functions/regex';
import { lex, SyntaxFail } from '@ernation/shared/src/formula/lexer';
import { parse, type Node } from '@ernation/shared/src/formula/parser';
import type { TransformCtx } from './context';

/** `{{notion:block_property:<propId>:<dataSourceId>:…}}`: the data source is all zeros for the formula's own. */
const TOKEN = /\{\{notion:block_property:([^:}]+):([0-9a-fA-F-]{32,36})(?::[^}]*)?\}\}/g;
export const OWN_DATA_SOURCE = '00000000-0000-0000-0000-000000000000';

/** `name` as a formula text literal. */
const literal = (name: string) => `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export type RewriteResult = { ok: true; text: string } | { ok: false; unknown: { dataSourceId: string; propId: string }[] };

/**
 * Each Notion property token → `prop("<name>")`, the name from `resolve(dataSourceId, propId)`
 * (a token after `.` reads a related page's property, so `current.prop("…")` comes out); text
 * outside tokens is copied unchanged. Any pair `resolve` does not know → `ok: false` with every
 * such pair.
 */
export function rewriteFormula(expression: string, resolve: (dataSourceId: string, propId: string) => string | null): RewriteResult {
  const unknown: { dataSourceId: string; propId: string }[] = [];
  const text = expression.replace(TOKEN, (_m, propId: string, dataSourceId: string) => {
    const name = resolve(dataSourceId.toLowerCase(), propId);
    if (name === null) {
      if (!unknown.some((u) => u.dataSourceId === dataSourceId && u.propId === propId)) unknown.push({ dataSourceId, propId });
      return '';
    }
    return `prop(${literal(name)})`;
  });
  return unknown.length > 0 ? { ok: false, unknown } : { ok: true, text };
}

/** The pairs a Notion expression reads (its tokens), the own data source as `ownDs`. */
export function formulaTokens(expression: string, ownDs: string): { dataSourceId: string; propId: string }[] {
  return [...expression.matchAll(TOKEN)].map((m) => {
    const ds = m[2]!.toLowerCase();
    return { dataSourceId: ds === OWN_DATA_SOURCE ? ownDs : ds, propId: m[1]! };
  });
}

/** A property id as written in a token, or its other URL encoding (Notion ids are URL-encoded). */
function idForms(id: string): string[] {
  const forms = [id];
  try {
    const decoded = decodeURIComponent(id);
    if (decoded !== id) forms.push(decoded);
    const encoded = encodeURIComponent(id);
    if (encoded !== id) forms.push(encoded);
  } catch {
    // Not URL-encoded.
  }
  return forms;
}

/** Names through `ctx.dataSources`: the zero data source is `ownDs`; only properties ErNation keeps resolve. */
export function resolverFor(ctx: TransformCtx, ownDs: string): (dataSourceId: string, propId: string) => string | null {
  return (dataSourceId, propId) => {
    const ds = ctx.dataSources.get(dataSourceId === OWN_DATA_SOURCE ? ownDs : dataSourceId);
    if (!ds) return null;
    for (const id of idForms(propId)) {
      const name = ds.props.get(id);
      if (name !== undefined) return name;
    }
    return null;
  };
}

export type FormulaConstruct = 'syntax' | 'unknown_function' | 'regex_unsupported' | 'chained_comparison' | 'unknown_property' | 'type' | 'too_complex';

const COMPARISONS = new Set(['==', '!=', '<', '<=', '>', '>=']);
/** Functions whose second argument is a pattern. */
const REGEX_FUNCTIONS = new Set(['test', 'match', 'replace', 'replaceAll']);

/** A syntax error at a comparison operator that follows an operand: `a < b < c` (no chaining, as in Notion's parser). */
function chainedAt(src: string, at: number): boolean {
  let toks;
  try {
    toks = lex(src);
  } catch (e) {
    if (e instanceof SyntaxFail) return false;
    throw e;
  }
  const i = toks.findIndex((t) => t.start === at);
  if (i <= 0) return false;
  const t = toks[i]!;
  const prev = toks[i - 1]!;
  const operand = prev.k === 'num' || prev.k === 'str' || prev.k === 'ident' || (prev.k === 'op' && (prev.v === ')' || prev.v === ']'));
  return t.k === 'op' && COMPARISONS.has(t.v) && operand;
}

/** The first literal pattern of a regex call that ErNation's engine refuses (back-references, lookaround, …). */
function refusedPattern(node: Node): boolean {
  const stack: Node[] = [node];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.k === 'call') {
      const pattern = n.args[1];
      if (REGEX_FUNCTIONS.has(n.name) && pattern?.k === 'str') {
        if (pattern.v.length > REGEX_MAX_PATTERN) return true;
        try {
          compileRegex(pattern.v, { maxProgram: REGEX_MAX_PROGRAM, maxRepeat: REGEX_MAX_REPEAT }, () => {});
        } catch (e) {
          if (e instanceof RegexUnsupported) return true;
          throw e;
        }
      }
      stack.push(...n.args);
    } else if (n.k === 'list') stack.push(...n.items);
    else if (n.k === 'unary') stack.push(n.arg);
    else if (n.k === 'binary') stack.push(n.left, n.right);
    else if (n.k === 'cond') stack.push(n.test, n.then, n.else);
  }
  return false;
}

/**
 * The shared formula parser and type checker, strict (not the rename's lenient mode), plus a
 * compile of every literal regex pattern: what a formula would show as a cell error in ErNation is
 * refused here with its construct. `env`: the formula's database and every schema it may read
 * through relations (default: `schema` alone).
 */
export function checkFormula(
  text: string,
  schema: Schema,
  env?: { db: string; schemas: ReadonlyMap<string, Schema> },
): { ok: true } | { ok: false; construct: FormulaConstruct } {
  const parsed = parse(text);
  if (!parsed.ok) {
    const { code, params } = parsed.error;
    if (code === 'syntax' && params?.at !== undefined && chainedAt(text, params.at)) return { ok: false, construct: 'chained_comparison' };
    return { ok: false, construct: code === 'too_complex' ? 'too_complex' : 'syntax' };
  }
  if (refusedPattern(parsed.node)) return { ok: false, construct: 'regex_unsupported' };
  const db = env?.db ?? 'self';
  const schemas = env?.schemas ?? new Map([[db, schema]]);
  const checked = check(parsed.node, createTypeEnv(db, schemas), defaultRegistry);
  if (checked.ok) return { ok: true };
  const code = checked.error.code;
  const construct: FormulaConstruct =
    code === 'unknown_function' || code === 'unknown_property' || code === 'type' || code === 'too_complex' || code === 'regex_unsupported' ? code : 'syntax';
  return { ok: false, construct };
}

/**
 * Checks every formula of the extract against all its schemas (relations read across databases)
 * and reports each refusal as `formula:unsupported` (database, property and construct; never the
 * text). Preflight lists them before any load. A formula already reported with an empty
 * expression (it read a property the extract drops) is skipped.
 */
export function checkExtractFormulas(schemas: ReadonlyMap<string, Schema>, ctx: TransformCtx): { db: string; property: string; construct: FormulaConstruct }[] {
  const refused: { db: string; property: string; construct: FormulaConstruct }[] = [];
  for (const [db, schema] of schemas) {
    for (const p of schema.properties) {
      if (p.type !== 'formula' || p.config.expression === '') continue;
      const r = checkFormula(p.config.expression, schema, { db, schemas });
      if (r.ok) continue;
      refused.push({ db, property: p.id, construct: r.construct });
      ctx.report.add({ kind: 'dropped', object: db, what: 'formula:unsupported', detail: `${p.id}:${r.construct}` });
    }
  }
  return refused;
}
