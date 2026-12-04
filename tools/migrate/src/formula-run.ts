// Every formula of the extract run on its rows with the shared formula engine (Plan 8 Task 12 review
// round 1, P8-R97 F4): the strict check finds what ErNation refuses to run; this finds what runs and
// fails on real values (a date divided by text, a list where a number is read), which only showed as
// error cells at verify, after the load spent its writes. The host mirrors the Workspace DO's
// (worker/src/databases/compute.ts `storedValue`, `rollupValue`, rollups and formulas read on demand),
// over the values the load would write (transformValues). Counts only: never a value or the formula.
import {
  compileFormula,
  createTypeEnv,
  inlineText,
  newEvalCtx,
  parseDateValue,
  rollup,
  zonedValue,
  type Computed,
  type PropertyDef,
  type Schema,
  type TypeEnv,
} from '@ernation/shared';
import type { RowResult } from './transform/values';

export type FormulaFailure = { db: string; property: string; code: string; cells: number };

const EMPTY: Computed = { t: 'empty' };
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []);
const isComputed = (p: PropertyDef) => p.type === 'formula' || p.type === 'rollup';

/**
 * Runs every formula of `schemas` on up to `sample` rows of its database (every row of every database
 * is readable through relations) and counts error cells per database, property and error code.
 */
export function evaluateFormulas(
  schemas: ReadonlyMap<string, Schema>,
  rowsByDb: ReadonlyMap<string, RowResult[]>,
  o: { tz: string; now: number; users: ReadonlyMap<string, { name: string; email: string }>; sample?: number },
): FormulaFailure[] {
  const sample = o.sample ?? 1000;
  const index = new Map<string, { db: string; row: RowResult }>();
  for (const [db, rows] of rowsByDb) for (const row of rows) index.set(row.id, { db, row });
  const envs = new Map<string, TypeEnv>();
  const envOf = (db: string) => {
    let env = envs.get(db);
    if (!env) envs.set(db, (env = createTypeEnv(db, schemas)));
    return env;
  };
  const compiled = new Map<string, ReturnType<typeof compileFormula>>();
  const propOf = (db: string, pid: string) => schemas.get(db)?.properties.find((p) => p.id === pid);
  const memo = new Map<string, Computed>();
  const busy = new Set<string>();

  const stored = (prop: PropertyDef, row: RowResult): Computed => {
    const v = row.values[prop.id];
    const text = (s: unknown): Computed => (typeof s === 'string' && s !== '' ? { t: 'text', v: s } : EMPTY);
    switch (prop.type) {
      case 'title': return text(typeof row.values.title === 'string' ? row.values.title : inlineText(row.values.title));
      case 'rich_text': return text(inlineText(v));
      case 'number': return typeof v === 'number' && Number.isFinite(v) ? { t: 'number', v } : EMPTY;
      case 'select':
      case 'status': return text(prop.config.options.find((x) => x.id === v)?.name);
      case 'multi_select':
        return { t: 'list', v: strings(v).flatMap((id) => { const n = prop.config.options.find((x) => x.id === id)?.name; return n ? [{ t: 'text', v: n } as Computed] : []; }) };
      case 'people': return { t: 'list', v: strings(v).map((id): Computed => ({ t: 'person', v: id })) };
      case 'relation': return { t: 'list', v: strings(v).filter((id) => index.get(id)?.db === prop.config.target).map((id): Computed => ({ t: 'page', v: id })) };
      case 'files': return { t: 'list', v: Array.isArray(v) ? v.flatMap((f) => (f && typeof f.name === 'string' ? [{ t: 'text', v: f.name } as Computed] : [])) : [] };
      case 'checkbox': return { t: 'boolean', v: v === true };
      case 'date': {
        const d = parseDateValue(v);
        return d ? { t: 'date', v: d } : EMPTY;
      }
      case 'url':
      case 'email':
      case 'phone': return text(v);
      case 'place': return v && typeof v === 'object' ? text((v as { name?: string }).name || (v as { address?: string }).address) : EMPTY;
      case 'unique_id': return row.meta.unique_num === null ? EMPTY : { t: 'number', v: row.meta.unique_num };
      case 'created_time': return { t: 'date', v: zonedValue(row.meta.created_at, o.tz) };
      case 'last_edited_time': return { t: 'date', v: zonedValue(row.meta.edited_at, o.tz) };
      case 'created_by': return { t: 'person', v: row.meta.created_by };
      case 'last_edited_by': return { t: 'person', v: row.meta.edited_by };
      default: return EMPTY;
    }
  };

  /** A related row's value of a rollup's target, in the shape rollup() reads. */
  const rollupValue = (target: PropertyDef, at: { db: string; row: RowResult }): unknown => {
    switch (target.type) {
      case 'title': return typeof at.row.values.title === 'string' ? at.row.values.title : inlineText(at.row.values.title);
      case 'unique_id': return at.row.meta.unique_num;
      case 'created_time': return at.row.meta.created_at;
      case 'last_edited_time': return at.row.meta.edited_at;
      case 'created_by': return at.row.meta.created_by;
      case 'last_edited_by': return at.row.meta.edited_by;
      case 'formula': return computed(at.db, at.row, target);
      case 'relation': return strings(at.row.values[target.id]).filter((id) => index.has(id));
      default: return at.row.values[target.id];
    }
  };

  function computed(db: string, row: RowResult, prop: PropertyDef): Computed {
    const k = `${row.id}\u0000${prop.id}`;
    const have = memo.get(k);
    if (have) return have;
    if (busy.has(k)) return { t: 'error', code: 'cycle' };
    busy.add(k);
    try {
      let v: Computed;
      if (prop.type === 'rollup') {
        const rel = propOf(db, prop.config.relation);
        const target = rel?.type === 'relation' ? propOf(rel.config.target, prop.config.target) : undefined;
        if (rel?.type !== 'relation' || !target) v = { t: 'error', code: 'type' };
        else {
          const values: unknown[] = [];
          for (const id of strings(row.values[rel.id])) {
            const at = index.get(id);
            if (at && at.db === rel.config.target) values.push(rollupValue(target, at));
          }
          v = rollup(prop.config.function, target, values, { tz: o.tz });
        }
      } else if (prop.type === 'formula') {
        const ck = `${db}\u0000${prop.id}`;
        let c = compiled.get(ck);
        if (!c) compiled.set(ck, (c = compileFormula(prop.config.expression, envOf(db))));
        if (!c.ok) v = { t: 'error', code: c.error.code };
        else {
          const ctx = newEvalCtx({
            row: { id: row.id, db },
            now: o.now,
            tz: o.tz,
            page: (id) => {
              const at = index.get(id);
              return at ? { id, db: at.db } : null;
            },
            user: (id) => o.users.get(id) ?? null,
            email: (id) => o.users.get(id)?.email ?? null,
            propValue: (r, pid) => {
              const at = r.id === row.id ? { db, row } : index.get(r.id);
              if (!at) return EMPTY;
              const def = propOf(at.db, pid);
              if (!def) return EMPTY;
              return isComputed(def) ? computed(at.db, at.row, def) : stored(def, at.row);
            },
          });
          v = c.formula.run(ctx);
        }
      } else v = stored(prop, row);
      memo.set(k, v);
      return v;
    } finally {
      busy.delete(k);
    }
  }

  const counts = new Map<string, FormulaFailure>();
  for (const [db, schema] of schemas) {
    const formulas = schema.properties.filter((p): p is PropertyDef & { type: 'formula' } => p.type === 'formula' && p.config.expression !== '');
    if (formulas.length === 0) continue;
    for (const row of (rowsByDb.get(db) ?? []).slice(0, sample)) {
      for (const prop of formulas) {
        const v = computed(db, row, prop);
        if (v.t !== 'error') continue;
        const k = `${db}\u0000${prop.id}\u0000${v.code}`;
        const f = counts.get(k) ?? { db, property: prop.id, code: v.code, cells: 0 };
        f.cells++;
        counts.set(k, f);
      }
    }
  }
  return [...counts.values()].sort((a, b) => (a.db + a.property + a.code < b.db + b.property + b.code ? -1 : 1));
}
