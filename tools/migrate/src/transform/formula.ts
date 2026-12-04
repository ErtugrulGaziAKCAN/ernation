// Formulas: Notion's expression tokens rewritten to ErNation's `prop("…")` (F13), and the strict
// check every rewritten formula passes before any load (F14). A refusal names the database, the
// property and the construct ErNation cannot run, never the formula's text.
import { cleanName, FormulaSyntaxFail, lexFormula, strictFormulaCheck, type FormulaConstruct, type Schema, type StrictCheck } from '@ernation/shared';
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
  return unknown.length > 0 ? { ok: false, unknown } : { ok: true, text: cleanPropNames(text) };
}

/**
 * Every `prop("<name>")` literal (own row or through `current`/a relation) whose name ErNation's
 * name cleaning changes → the cleaned name: the API gives formulas with Notion's names as typed,
 * while the schema keeps cleaned names (F12). Cleaning depends on the name alone, so the scope of
 * the call does not matter. Text that does not lex is returned unchanged (the strict check names it).
 */
function cleanPropNames(text: string): string {
  let toks;
  try {
    toks = lexFormula(text);
  } catch (e) {
    if (e instanceof FormulaSyntaxFail) return text;
    throw e;
  }
  const spans: { start: number; end: number; name: string }[] = [];
  for (let i = 0; i + 3 < toks.length; i++) {
    const [p, open, name, close] = [toks[i]!, toks[i + 1]!, toks[i + 2]!, toks[i + 3]!];
    if (p.k !== 'ident' || p.v !== 'prop' || open.k !== 'op' || open.v !== '(' || name.k !== 'str' || close.k !== 'op' || close.v !== ')') continue;
    const cleaned = cleanName(name.v);
    if (cleaned !== null && cleaned !== name.v) spans.push({ start: name.start, end: name.end, name: cleaned });
  }
  let out = text;
  for (const s of spans.reverse()) out = out.slice(0, s.start) + literal(s.name) + out.slice(s.end);
  return out;
}

/**
 * The pairs a Notion expression reads, the own data source as `ownDs`: its tokens, and (the API's
 * plain form) every `prop("<name>")` on the formula's own row whose name is one of `ownNames`
 * (Notion name → property id). A `prop` call after `.` reads a related page, whose data source
 * the text does not say: not listed.
 */
export function formulaTokens(expression: string, ownDs: string, ownNames?: ReadonlyMap<string, string>): { dataSourceId: string; propId: string }[] {
  const out = [...expression.matchAll(TOKEN)].map((m) => {
    const ds = m[2]!.toLowerCase();
    return { dataSourceId: ds === OWN_DATA_SOURCE ? ownDs : ds, propId: m[1]! };
  });
  if (!ownNames || ownNames.size === 0) return out;
  let toks;
  try {
    toks = lexFormula(expression.replace(TOKEN, '0'));
  } catch (e) {
    if (e instanceof FormulaSyntaxFail) return out;
    throw e;
  }
  for (let i = 0; i + 3 < toks.length; i++) {
    const [p, open, name, close] = [toks[i]!, toks[i + 1]!, toks[i + 2]!, toks[i + 3]!];
    if (p.k !== 'ident' || p.v !== 'prop' || open.k !== 'op' || open.v !== '(' || name.k !== 'str' || close.k !== 'op' || close.v !== ')') continue;
    const before = toks[i - 1];
    if (before?.k === 'op' && before.v === '.') continue;
    const id = ownNames.get(name.v);
    if (id !== undefined && !out.some((t) => t.dataSourceId === ownDs && t.propId === id)) out.push({ dataSourceId: ownDs, propId: id });
  }
  return out;
}

/** A data source's Notion property names → ids (what plain `prop("…")` formulas name). */
export function propertyNames(properties: Readonly<Record<string, { id: string; name?: string }>>): Map<string, string> {
  return new Map(Object.entries(properties).map(([key, p]) => [p.name ?? key, p.id]));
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

/**
 * The shared strict formula check (`strictFormulaCheck`): what a formula would show as a cell
 * error in ErNation is refused here with its construct. `env`: the formula's database and every
 * schema it may read through relations (default: `schema` alone).
 */
export function checkFormula(text: string, schema: Schema, env?: { db: string; schemas: ReadonlyMap<string, Schema> }): StrictCheck {
  return strictFormulaCheck(text, env ?? { db: 'self', schemas: new Map([['self', schema]]) });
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
