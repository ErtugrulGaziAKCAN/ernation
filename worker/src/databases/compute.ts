import {
  compileFormula,
  createTypeEnv,
  FORMULA_STEP_BUDGET,
  inlineText,
  newEvalCtx,
  pageRefsOf,
  refsOfHref,
  parseDateValue,
  rollup,
  zonedValue,
  type Compiled,
  type Computed,
  type EvalRow,
  type FType,
  type Hop,
  type PropertyDef,
  type Schema,
  type TypeEnv,
} from '@ernation/shared';
import { emailEntry, refEntry, type CachedRow, type DbCache, type DbCacheStore } from './cache';

// Formulas and rollups at write time (spec §4, §5; Plan 4 Task 6), inside the Workspace DO. A
// write hands `recompute` the rows whose values changed; it evaluates every formula and rollup of
// those rows, then of the rows whose relations (or page-valued formulas and rollups) lead to rows
// whose values or computed values changed, walking each dependency path backwards, round after
// round until nothing changes. Only results that differ from what is stored go to D1.
//
// Cycles are decided per property: a formula or rollup that can reach itself through the
// properties it reads (in any database) is a `cycle` error in every row, so rounds never chase a
// loop. Compiled formulas are cached per (database, property, expression, schema revisions of
// every database it can read). Each run gets its own step budget (`newEvalCtx`, P4-R51), and every
// call of the DO shares one total across all its runs (FORMULA_CALL_STEPS, P4-R83).

/** The workspace's time zone when `WORKSPACE_TZ` is unset or not an IANA zone (P4-R60; a settings UI comes later). */
export const DEFAULT_TZ = 'Europe/Istanbul';

/** Whether `tz` is an IANA zone Intl knows (the query's `tz`, the workspace's). */
export function isZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** `tz` when it is an IANA zone Intl knows, else DEFAULT_TZ. */
export function workspaceZone(tz: unknown): string {
  return typeof tz === 'string' && tz.trim() !== '' && isZone(tz) ? tz : DEFAULT_TZ;
}
/**
 * Formula steps one Workspace DO call may spend across all its rows and formulas (P4-R83 I1): a
 * run gets min(FORMULA_STEP_BUDGET, what is left), and a run past it is too_complex without being
 * evaluated. Measured in workerd (worker/test/formula-budget.test.ts, spec §12): the final review's
 * regex-compile-heavy probe spends 5 M steps in ~2.5 s (~0.5 µs a step), an ordinary list formula in
 * ~0.15 s (~0.03 µs a step). 15 M (P4-R84) keeps that worst case at ~7.5 s, inside the DO's 30 s CPU
 * limit, and leaves a 3,000-row table ~5,000 steps a row on a cold load and ~2,500 on a schema save
 * (every row evaluated twice); at 5 M an ordinary ~775-step list formula already hit the limit on save.
 */
export const FORMULA_CALL_STEPS = 15_000_000;
/** Rounds of one recompute; past it the rest waits for the next write (logged as DB_RECOMPUTE_ROUNDS). */
export const MAX_ROUNDS = 10;
/** Compiled formulas kept; past it the cache starts over. */
const MAX_COMPILED = 4000;

const EMPTY: Computed = { t: 'empty' };
const CYCLE: Computed = { t: 'error', code: 'cycle' };
const TOO_COMPLEX: Computed = { t: 'error', code: 'too_complex' };

/** A row a write is about to change or create, before D1 has it (rowId → its database and the row as it will be). */
export type Overlay = Map<string, { db: string; row: CachedRow }>;

/** rowId → propId → the other rows that value's evaluation read (P4-R24), and the people whose emails it read (cache.ts `emailEntry`, P4-R67). */
export type Touched = Map<string, Map<string, Set<string>>>;

export type Recomputed = {
  /** Per database, the rows whose computed values differ from what is stored, with all of their computed values. */
  computed: Map<string, Map<string, Record<string, Computed>>>;
  /** The touched sets of every row evaluated (to keep once the write is in D1). */
  touched: Touched;
};

/** How a computed property is evaluated, and the paths along which other rows' changes reach it. */
type Plan = {
  prop: PropertyDef;
  /** A compile error or a cycle: every row gets this value. */
  fixed: Computed | null;
  compiled: Compiled | null;
  /** Each a path from this database: hop i is a page-valued property of the database before it (hop 0: this one). */
  paths: Hop[][];
  /** Computed properties this one reads, as `${db}\0${prop}`. */
  reads: string[];
  volatile: boolean;
  /** The formula calls email() (static, P4-R70). */
  emails: boolean;
};

type CompiledEntry = { ok: true; formula: Compiled } | { ok: false; error: Computed };
/** The plans of a set of databases: by `${db}\0${prop}`, and per database in schema order. */
type PlanSet = { plans: Map<string, Plan>; byDb: Map<string, Plan[]> };

const key = (db: string, prop: string) => `${db}\u0000${prop}`;
const isComputedType = (p: PropertyDef) => p.type === 'formula' || p.type === 'rollup';

/** Computed values are equal (key sets and each value). */
export function sameComputed(a: Record<string, Computed> | undefined, b: Record<string, Computed> | undefined): boolean {
  const ka = Object.keys(a ?? {});
  const kb = Object.keys(b ?? {});
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (!Object.hasOwn(b!, k) || JSON.stringify(a![k]) !== JSON.stringify(b![k])) return false;
  return true;
}

/** Touched sets are equal (property keys and each set's members). */
function sameTouched(a: Map<string, Set<string>>, b: Map<string, Set<string>> | undefined): boolean {
  const bb = b ?? new Map<string, Set<string>>();
  if (a.size !== bb.size) return false;
  for (const [k, s] of a) {
    const t = bb.get(k);
    if (!t || t.size !== s.size) return false;
    for (const x of s) if (!t.has(x)) return false;
  }
  return true;
}

/** The page ids a computed value holds (lists flattened). */
/** A link's own origin (the DO knows no workspace origin: every absolute link may name a page here; fail-closed). */
function hrefOrigin(href: string): string {
  try {
    const u = new URL(href);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : '';
  } catch {
    return '';
  }
}

/**
 * The pages a stored value of `prop` names by reference, as touched entries (P7-R103): a rich text's
 * page mentions and links, a url, the files' addresses. What a formula or rollup reading the value
 * would show of a page its reader may not see (a mention's label, an address with its id).
 */
function refsIn(prop: PropertyDef, value: unknown, out: Set<string>): void {
  const add = (href: unknown) => {
    if (typeof href === 'string' && href !== '') for (const id of refsOfHref(href, hrefOrigin(href))) out.add(refEntry(id));
  };
  if (prop.type === 'rich_text' && Array.isArray(value)) {
    for (const id of pageRefsOf(value, '')) out.add(refEntry(id));
    for (const i of value) if (i && typeof i === 'object' && (i as { type?: unknown }).type === 'link') add((i as { href?: unknown }).href);
  } else if (prop.type === 'url') add(value);
  else if (prop.type === 'files' && Array.isArray(value)) for (const f of value) if (f && typeof f === 'object') add((f as { url?: unknown }).url);
}

function pagesIn(c: Computed | undefined, out: Set<string>): void {
  if (!c) return;
  if (c.t === 'page') out.add(c.v);
  else if (c.t === 'list') for (const x of c.v) pagesIn(x, out);
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []);

/**
 * The Workspace DO's formula engine over its cache. One instance per DO; `recompute` is called
 * inside the DO's lock.
 */
export class Computer {
  private compiled = new Map<string, CompiledEntry>();
  /** Account names for `name()` / `email()` (the DO refreshes them now and then). */
  users: ReadonlyMap<string, { name: string; email: string }> = new Map();
  /** The plans of the cached databases, kept while no schema revision changes. */
  private planCache: { key: string; set: PlanSet } | null = null;
  /** The formula steps the current DO call may still spend (beginCall), shared by every run of the call. */
  readonly call = { left: FORMULA_CALL_STEPS, spent: 0 };

  /** A DO call starts: its formulas share `steps` (FORMULA_CALL_STEPS; tests lower it). */
  beginCall(steps: number = FORMULA_CALL_STEPS): void {
    this.call.left = steps;
    this.call.spent = 0;
  }

  /** Steps the formulas of the current (or last) DO call spent. */
  get callSpent(): number {
    return this.call.spent;
  }

  /** `tz`: the workspace's zone, which write-time formulas and rollups use (volatile ones are recomputed at read in the reader's zone, Task 7). */
  constructor(
    private readonly store: DbCacheStore,
    readonly tz: string = DEFAULT_TZ,
  ) {}

  /** The plans of every cached database, with cycles and volatility decided (rebuilt when a schema revision changes). */
  planSet(): PlanSet {
    const dbs = [...this.store.all()];
    const cacheKey = dbs.map((d) => `${d.id}:${d.schemaRev}`).sort().join(',');
    if (this.planCache?.key === cacheKey) return this.planCache.set;
    const schemas = new Map(dbs.map((d) => [d.id, d.schema]));
    const envs = new Map<string, TypeEnv>();
    const envOf = (db: string) => {
      let env = envs.get(db);
      if (!env) envs.set(db, (env = createTypeEnv(db, schemas)));
      return env;
    };
    const revsOf = (db: string) =>
      [db, ...this.store.forward(db)].sort().map((id) => `${id}:${this.store.get(id)?.schemaRev ?? 'x'}`).join(',');
    const set = buildPlans(schemas, (db, p) => this.compile(db, p, () => envOf(db), revsOf(db)));
    this.planCache = { key: cacheKey, set };
    return set;
  }

  /** Whether any cached database in `ids` has a formula or rollup. */
  hasComputed(ids: Iterable<string>): boolean {
    for (const id of ids) if (this.store.get(id)?.schema.properties.some(isComputedType)) return true;
    return false;
  }

  /** Whether formula `prop` of database `db` reads a time-dependent function, itself or through what it reads (Task 7 recomputes these at read). */
  isVolatile(db: string, prop: string): boolean {
    return this.planSet().plans.get(key(db, prop))?.volatile ?? false;
  }

  /**
   * Whether a formula or rollup of cached database `db` reads computed values of rows of `db` itself
   * through a relation (a self relation): the import's settle then passes over its rows again after
   * a pass changed values (import/settle.ts).
   */
  readsOwnRows(db: string): boolean {
    return (this.planSet().byDb.get(db) ?? []).some((p) => p.paths.some((path) => path.some((h) => h.db === db)) && p.reads.some((r) => r.startsWith(`${db}\u0000`)));
  }

  /** The volatile formulas of a cached database (recomputed at read with the reader's clock and zone). */
  volatileProps(db: string): Set<string> {
    return new Set((this.planSet().byDb.get(db) ?? []).filter((p) => p.volatile && !p.fixed).map((p) => p.prop.id));
  }

  /**
   * What computed property `prop` of cached database `db` can read, from the schemas alone (P4-R70):
   * the databases its dependency paths reach, through every formula and rollup it reads and every
   * relation it reads, and whether any of those formulas calls email(). Never looks at a value.
   */
  reach(db: string, prop: string): { dbs: Set<string>; emails: boolean } {
    const { plans } = this.planSet();
    const dbs = new Set<string>();
    let emails = false;
    const seen = new Set<string>();
    const walk = (k: string) => {
      if (seen.has(k)) return;
      seen.add(k);
      const [d, pid] = k.split('\u0000') as [string, string];
      const def = this.store.get(d)?.schema.properties.find((p) => p.id === pid);
      if (def?.type === 'relation') dbs.add(def.config.target);
      const plan = plans.get(k);
      if (!plan) return;
      if (plan.emails) emails = true;
      for (const path of plan.paths) for (const hop of path) dbs.add(hop.db);
      for (const r of plan.reads) walk(r);
    };
    walk(key(db, prop));
    return { dbs, emails };
  }

  /** Each formula's result type in a cached database (validateQuery checks formula conditions against it, P4-R53). */
  formulaTypes(db: string): Map<string, FType> {
    const out = new Map<string, FType>();
    for (const p of this.planSet().byDb.get(db) ?? []) if (p.compiled) out.set(p.prop.id, p.compiled.type);
    return out;
  }

  /**
   * The computed values of `row` (a cached row, or one outside the cache such as a row in the trash)
   * evaluated now, with what each one read; `only`: just these properties. Stores nothing.
   */
  evaluate(db: string, row: CachedRow, opts: { now: number; tz: string; only?: ReadonlySet<string>; cut?: Set<string> }): { computed: Record<string, Computed>; touched: Map<string, Set<string>> } {
    // `cut` (the import's settle): collects the values the call's budget cut, so the row is computed again later instead of stored too_complex.
    const run = new Run(this, this.store, new Map([[row.id, { db, row }]]), opts.now, opts.tz, undefined, opts.cut);
    return run.evalRow(db, row, opts.only);
  }

  /**
   * Makes the touched sets of every row of these cached databases known (P4-R24): they live in
   * memory only, so a database read in has none until its rows are evaluated. Evaluates every row
   * of each database not yet ready once (CPU only; nothing is stored: what is stale is the
   * reconcile's job), recording for each value the rows it read and the other computed values it
   * read (of its own row or another). Each value's set is then the transitive union over those
   * (P4-R62 C1), memoised, so it is complete whatever order the rows were evaluated in. The values
   * a value reads form no cycle (a property that can reach itself is a fixed `cycle` error that
   * reads nothing), and a guard ends the walk on one anyway.
   */
  touchAll(ids: Iterable<string>): void {
    const todo: [string, CachedRow[]][] = [];
    for (const id of ids) {
      const db = this.store.get(id);
      if (!db || db.touchedReady) continue;
      // Templates are no rows (F10): nothing reads their computed values, so they are never evaluated (review M2).
      const rows = [...db.rows.values()].filter((r) => !r.template);
      if (this.hasComputed([id]) && rows.length > 0) todo.push([id, rows]);
      else db.touchedReady = true;
    }
    if (todo.length === 0) return;
    const reads = new Map<string, Set<string>>();
    // Values whose run the call's budget cut (P4-R83): what they read is not known.
    const cut = new Set<string>();
    const run = new Run(this, this.store, new Map(), Date.now(), this.tz, reads, cut);
    const direct = new Map<string, Map<string, Set<string>>>();
    for (const [db, rows] of todo) for (const row of rows) direct.set(row.id, run.evalRow(db, row).touched);
    const NONE: ReadonlySet<string> = new Set();
    const full = new Map<string, Set<string>>();
    const busy = new Set<string>();
    const closure = (k: string): ReadonlySet<string> => {
      const known = full.get(k);
      if (known) return known;
      const [row, prop] = k.split('\u0000') as [string, string];
      const mine = direct.get(row);
      // A value outside this pass: its database is ready, its set already complete.
      if (!mine) return this.store.touched.get(row)?.get(prop) ?? NONE;
      const out = new Set(mine.get(prop) ?? NONE);
      if (busy.has(k)) return out;
      busy.add(k);
      for (const r of reads.get(k) ?? []) for (const id of closure(r)) out.add(id);
      busy.delete(k);
      full.set(k, out);
      return out;
    };
    // A cut value, and every value that read one (of its own row or another), may hold what rows
    // the reader cannot see made of it: it reads as too_complex until a write computes it again.
    const tainted = new Map<string, boolean>();
    const taint = (k: string): boolean => {
      const known = tainted.get(k);
      if (known !== undefined) return known;
      tainted.set(k, false);
      let out = cut.has(k);
      for (const r of reads.get(k) ?? []) if (!out && taint(r)) out = true;
      tainted.set(k, out);
      return out;
    };
    const { byDb } = this.planSet();
    for (const [db, rows] of todo) {
      const props = (byDb.get(db) ?? []).map((p) => p.prop.id);
      const cache = this.store.get(db)!;
      for (const row of rows) {
        const m = new Map<string, Set<string>>();
        let cutHere: Record<string, Computed> | null = null;
        for (const prop of props) {
          if (cut.size > 0 && taint(key(row.id, prop))) {
            (cutHere ??= { ...row.computed })[prop] = TOO_COMPLEX;
            continue;
          }
          const set = closure(key(row.id, prop));
          if (set.size > 0) m.set(prop, set as Set<string>);
        }
        if (cutHere) this.store.cutRow(cache, row, cutHere);
        this.store.setTouched(row.id, m);
      }
      cache.touchedReady = true;
    }
  }

  /** The compiled formula of `prop` (cached per expression and the schema revisions it can see). */
  compile(db: string, prop: PropertyDef & { type: 'formula' }, env: () => TypeEnv, revs: string): CompiledEntry {
    const k = `${key(db, prop.id)}\u0000${prop.config.expression}\u0000${revs}`;
    let e = this.compiled.get(k);
    if (!e) {
      const r = compileFormula(prop.config.expression, env());
      e = r.ok ? { ok: true, formula: r.formula } : { ok: false, error: { t: 'error', code: r.error.code, ...(r.error.params ? { params: r.error.params as Record<string, string | number> } : {}) } };
      if (this.compiled.size >= MAX_COMPILED) this.compiled.clear();
      this.compiled.set(k, e);
    }
    return e;
  }

  /**
   * Evaluates the formulas and rollups of `changed` rows (their values changed: their dependants
   * follow) and `stale` rows (only themselves), and of every row that reads a row whose values or
   * computed values changed, until nothing changes. The cache is not modified: `overlay` holds the
   * rows the write is about to store.
   */
  recompute(changed: Map<string, Set<string>>, overlay: Overlay, stale: Map<string, Set<string>> = new Map(), now = Date.now()): Recomputed {
    const run = new Run(this, this.store, overlay, now, this.tz);
    const dirty = new Map<string, Set<string>>();
    const add = (into: Map<string, Set<string>>, db: string, ids: Iterable<string>) => {
      let s = into.get(db);
      if (!s) into.set(db, (s = new Set()));
      for (const id of ids) s.add(id);
    };
    for (const [db, ids] of changed) add(dirty, db, ids);
    for (const [db, ids] of stale) add(dirty, db, ids);
    for (const [db, ids] of run.dependants(changed)) add(dirty, db, ids);
    let round = 0;
    while (dirty.size > 0) {
      if (++round > MAX_ROUNDS) {
        console.log(JSON.stringify({ event: 'DB_RECOMPUTE_ROUNDS', rounds: MAX_ROUNDS, left: [...dirty.values()].reduce((n, s) => n + s.size, 0) }));
        break;
      }
      run.newRound();
      const delta = new Map<string, Set<string>>();
      for (const [db, ids] of dirty) {
        if (!run.hasPlans(db)) continue;
        for (const id of ids) {
          const at = run.row(id);
          if (!at || at.db !== db) continue;
          const out = run.evalRow(db, at.row);
          const before = run.touched.get(id) ?? this.store.touched.get(id);
          run.touched.set(id, out.touched);
          const valueMoved = !sameComputed(out.computed, run.computedOf(at.row));
          // A row the budget cut in the cache (P4-R83) is written whatever it now is: D1 still holds its old values.
          if (valueMoved || this.store.cutStored.has(id)) run.working.set(id, out.computed);
          // A value that now reads other rows (the same value read from another row, say) is a
          // change for every value that read it: their touched sets inherit this one (P4-R62 I1).
          if (valueMoved || !sameTouched(out.touched, before)) add(delta, db, [id]);
        }
      }
      dirty.clear();
      for (const [db, ids] of run.dependants(delta)) add(dirty, db, ids);
    }
    const computed = new Map<string, Map<string, Record<string, Computed>>>();
    for (const [id, c] of run.working) {
      const at = run.row(id);
      if (!at || sameComputed(c, this.store.storedComputed(at.row))) continue;
      let m = computed.get(at.db);
      if (!m) computed.set(at.db, (m = new Map()));
      m.set(id, c);
    }
    return { computed, touched: run.touched };
  }
}

/** One recompute: the plans of every cached database, the results so far and the reverse indexes of a round. */
class Run {
  readonly working = new Map<string, Record<string, Computed>>();
  readonly touched: Touched = new Map();
  private set: PlanSet | null = null;
  private index = new Map<string, Map<string, string[]>>();

  constructor(
    private readonly computer: Computer,
    private readonly store: DbCacheStore,
    private readonly overlay: Overlay,
    private readonly now: number,
    /** The zone dates are evaluated in: the workspace's at write time, the reader's for volatile formulas at read. */
    private readonly tz: string,
    /** When given (touchAll): for each evaluated value, `${row}\0${prop}`, the computed values (of any row) it read. */
    private readonly reads?: Map<string, Set<string>>,
    /** When given (touchAll): `${row}\0${prop}` of every formula run the call's budget cut. */
    private readonly cut?: Set<string>,
  ) {}

  newRound(): void {
    this.index.clear();
  }

  /** A live row of a cached database (the overlay's version first); a template is none, so no rollup or formula reads one (F10). */
  row(id: string): { db: string; row: CachedRow } | null {
    const o = this.overlay.get(id);
    if (o) return o.row.template ? null : o;
    const f = this.store.findRow(id);
    return f && !f.row.template ? { db: f.db.id, row: f.row } : null;
  }

  computedOf(row: CachedRow): Record<string, Computed> {
    return this.working.get(row.id) ?? row.computed;
  }

  /** Every row of a database, the overlay's versions and new rows included (templates are none: they are never recomputed, review M2). */
  private *rowsOf(db: string): Generator<CachedRow> {
    const d = this.store.get(db);
    if (d) for (const r of d.rows.values()) if (!r.template) yield this.overlay.get(r.id)?.row ?? r;
    for (const [id, o] of this.overlay) if (o.db === db && !d?.rows.has(id)) yield o.row;
  }

  private get byDb(): Map<string, Plan[]> {
    this.set ??= this.computer.planSet();
    return this.set.byDb;
  }

  hasPlans(db: string): boolean {
    return (this.byDb.get(db)?.length ?? 0) > 0;
  }

  /** The rows of each database whose computed values read a row of `delta`, walking each dependency path backwards. */
  dependants(delta: Map<string, Set<string>>): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    if (delta.size === 0) return out;
    for (const [db, list] of this.byDb) {
      for (const plan of list) {
        if (plan.fixed) continue;
        for (const path of plan.paths) {
          // A change in a row of the database after hop i reaches this property through hops i..0.
          for (let i = path.length; i >= 1; i--) {
            const start = delta.get(path[i - 1]!.db);
            if (!start || start.size === 0) continue;
            let s: Set<string> = start;
            for (let j = i; j >= 1 && s.size > 0; j--) s = this.referencing(j === 1 ? db : path[j - 2]!.db, path[j - 1]!.relation, s);
            if (s.size === 0) continue;
            let set = out.get(db);
            if (!set) out.set(db, (set = new Set()));
            for (const id of s) set.add(id);
          }
        }
      }
    }
    return out;
  }

  /** Rows of `db` whose page-valued property `prop` holds any of `targets`. */
  private referencing(db: string, prop: string, targets: Set<string>): Set<string> {
    const k = key(db, prop);
    let idx = this.index.get(k);
    if (!idx) {
      idx = new Map();
      const def = this.store.get(db)?.schema.properties.find((p) => p.id === prop);
      for (const r of this.rowsOf(db)) {
        const ids = new Set<string>();
        if (def?.type === 'relation') for (const id of strings(r.values[prop])) ids.add(id);
        else pagesIn(this.computedOf(r)[prop], ids);
        for (const id of ids) {
          const list = idx.get(id);
          if (list) list.push(r.id);
          else idx.set(id, [r.id]);
        }
      }
      this.index.set(k, idx);
    }
    const out = new Set<string>();
    for (const t of targets) for (const id of idx.get(t) ?? []) out.add(id);
    return out;
  }

  /** Every computed property of one row (`only`: just these), with the rows each one read. */
  evalRow(db: string, row: CachedRow, only?: ReadonlySet<string>): { computed: Record<string, Computed>; touched: Map<string, Set<string>> } {
    const plans = this.byDb.get(db) ?? [];
    const memo = new Map<string, { v: Computed; touched: Set<string> }>();
    const busy = new Set<string>();
    const evalProp = (plan: Plan): { v: Computed; touched: Set<string> } => {
      const id = plan.prop.id;
      const known = memo.get(id);
      if (known) return known;
      if (busy.has(id)) return { v: CYCLE, touched: new Set() };
      busy.add(id);
      try {
        const out = this.evalPlan(db, row, plan, (pid) => {
          const p = plans.find((x) => x.prop.id === pid);
          return p ? evalProp(p) : null;
        });
        memo.set(id, out);
        return out;
      } finally {
        busy.delete(id);
      }
    };
    const computed: Record<string, Computed> = {};
    const touched = new Map<string, Set<string>>();
    for (const plan of plans) {
      if (only && !only.has(plan.prop.id)) continue;
      const out = evalProp(plan);
      computed[plan.prop.id] = out.v;
      if (out.touched.size > 0) touched.set(plan.prop.id, out.touched);
    }
    return { computed, touched };
  }

  /** One computed property of `row`; `own` evaluates another computed property of the same row. */
  private evalPlan(
    db: string,
    row: CachedRow,
    plan: Plan,
    own: (prop: string) => { v: Computed; touched: Set<string> } | null,
  ): { v: Computed; touched: Set<string> } {
    const touched = new Set<string>();
    if (plan.fixed) return { v: plan.fixed, touched };
    const prop = plan.prop;
    const here = key(row.id, prop.id);
    const readComputed = (rowId: string, pid: string) => {
      if (!this.reads) return;
      let s = this.reads.get(here);
      if (!s) this.reads.set(here, (s = new Set()));
      s.add(key(rowId, pid));
    };
    if (prop.type === 'rollup') {
      const schema = this.store.get(db)!.schema;
      const rel = schema.properties.find((p) => p.id === prop.config.relation);
      if (rel?.type !== 'relation') return { v: { t: 'error', code: 'type' }, touched };
      const tdb = this.store.get(rel.config.target);
      const target = tdb?.schema.properties.find((p) => p.id === prop.config.target);
      if (!tdb || !target) return { v: { t: 'error', code: 'type' }, touched };
      const values: unknown[] = [];
      for (const id of strings(row.values[rel.id])) {
        const at = this.row(id);
        if (!at || at.db !== tdb.id) continue;
        touched.add(id);
        if (target.type === 'formula') readComputed(id, target.id);
        values.push(this.rollupValue(target, at.row, touched));
        refsIn(target, at.row.values[target.id], touched);
      }
      const v = rollup(prop.config.function, target, values, { tz: this.tz });
      pagesIn(v, touched);
      return { v, touched };
    }
    if (!plan.compiled) return { v: { t: 'error', code: 'type' }, touched };
    // The call's budget (P4-R83): past it a run is too_complex without being evaluated; a run that
    // gets less than its own budget and ends too_complex was cut by the call, not by itself.
    const call = this.computer.call;
    if (call.left <= 0) {
      this.cut?.add(here);
      return { v: TOO_COMPLEX, touched };
    }
    const grant = Math.min(FORMULA_STEP_BUDGET, call.left);
    const self: EvalRow = { id: row.id, db };
    const ctx = newEvalCtx({
      row: self,
      now: this.now,
      tz: this.tz,
      page: (id) => {
        const at = this.row(id);
        return at ? { id, db: at.db } : null;
      },
      user: (id) => this.computer.users.get(id) ?? null,
      // Whose email the run read joins its touched set, unknown ids too (P4-R67): a reader who may
      // not list one of them gets `restricted`, so a hidden person reads as an unknown one.
      email: (id) => {
        touched.add(emailEntry(id));
        return this.computer.users.get(id)?.email ?? null;
      },
      propValue: (r, pid) => {
        if (r.id === row.id) {
          const mine = own(pid);
          if (mine) {
            readComputed(row.id, pid);
            for (const t of mine.touched) touched.add(t);
            return mine.v;
          }
          const def = this.store.get(db)?.schema.properties.find((p) => p.id === pid);
          const v = def ? this.storedValue(def, row) : EMPTY;
          if (def) refsIn(def, row.values[pid], touched);
          pagesIn(v, touched);
          return v;
        }
        const at = this.row(r.id);
        if (!at) return EMPTY;
        touched.add(r.id);
        const def = this.store.get(at.db)?.schema.properties.find((p) => p.id === pid);
        if (!def) return EMPTY;
        let v: Computed;
        if (isComputedType(def)) {
          v = this.computedOf(at.row)[pid] ?? EMPTY;
          readComputed(r.id, pid);
          for (const t of this.touchedOf(r.id, pid)) touched.add(t);
        } else {
          v = this.storedValue(def, at.row);
          refsIn(def, at.row.values[pid], touched);
        }
        pagesIn(v, touched);
        return v;
      },
    }, grant);
    const v = plan.compiled.run(ctx);
    const used = grant - Math.max(0, ctx.budget.left);
    call.left -= used;
    call.spent += used;
    if (grant < FORMULA_STEP_BUDGET && v.t === 'error' && v.code === 'too_complex') this.cut?.add(here);
    pagesIn(v, touched);
    return { v, touched };
  }

  /** What a row's computed value already read (this run's, else the cache's). */
  private touchedOf(rowId: string, prop: string): Set<string> {
    return this.touched.get(rowId)?.get(prop) ?? this.store.touched.get(rowId)?.get(prop) ?? new Set();
  }

  /** A related row's value of a rollup's target in the shape rollup() reads (stored value, page column, or Computed). */
  private rollupValue(target: PropertyDef, r: CachedRow, touched: Set<string>): unknown {
    switch (target.type) {
      case 'title': return r.title;
      case 'unique_id': return r.unique_num;
      case 'created_time': return r.created_at;
      case 'last_edited_time': return r.edited_at;
      case 'created_by': return r.created_by;
      case 'last_edited_by': return r.edited_by;
      case 'formula':
        for (const t of this.touchedOf(r.id, target.id)) touched.add(t);
        return this.computedOf(r)[target.id];
      case 'relation': {
        const live = strings(r.values[target.id]).filter((id) => this.row(id) !== null);
        for (const id of live) touched.add(id);
        return live;
      }
      default: return r.values[target.id];
    }
  }

  /** A stored property of a row as a formula reads it (spec §5 types). */
  storedValue(prop: PropertyDef, r: CachedRow): Computed {
    const v = r.values[prop.id];
    const text = (s: unknown): Computed => (typeof s === 'string' && s !== '' ? { t: 'text', v: s } : EMPTY);
    switch (prop.type) {
      case 'title': return text(r.title);
      case 'rich_text': return text(inlineText(v));
      case 'number': return typeof v === 'number' && Number.isFinite(v) ? { t: 'number', v } : EMPTY;
      case 'select':
      case 'status': return text(prop.config.options.find((o) => o.id === v)?.name);
      case 'multi_select':
        return { t: 'list', v: strings(v).flatMap((id) => { const n = prop.config.options.find((o) => o.id === id)?.name; return n ? [{ t: 'text', v: n } as Computed] : []; }) };
      case 'people': return { t: 'list', v: strings(v).map((id): Computed => ({ t: 'person', v: id })) };
      case 'relation': return { t: 'list', v: strings(v).filter((id) => this.row(id)?.db === prop.config.target).map((id): Computed => ({ t: 'page', v: id })) };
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
      case 'unique_id': return r.unique_num === null ? EMPTY : { t: 'number', v: r.unique_num };
      // Instants keep a zone (P5-R75): the formula's (the workspace's at write time).
      case 'created_time': return { t: 'date', v: zonedValue(r.created_at, this.tz) };
      case 'last_edited_time': return { t: 'date', v: zonedValue(r.edited_at, this.tz) };
      case 'created_by': return { t: 'person', v: r.created_by };
      case 'last_edited_by': return { t: 'person', v: r.edited_by };
      case 'formula':
      case 'rollup': return this.computedOf(r)[prop.id] ?? EMPTY;
    }
  }
}

/**
 * The plans of every computed property of `schemas`: compiled formulas, the paths along which
 * other rows' changes reach them, what they read; cycles and volatility decided.
 */
function buildPlans(schemas: ReadonlyMap<string, Schema>, compile: (db: string, p: PropertyDef & { type: 'formula' }) => CompiledEntry): PlanSet {
  const plans = new Map<string, Plan>();
  const byDb = new Map<string, Plan[]>();
  for (const [db, schema] of schemas) {
    const list: Plan[] = [];
    for (const p of schema.properties) {
      if (!isComputedType(p)) continue;
      const plan: Plan = { prop: p, fixed: null, compiled: null, paths: [], reads: [], volatile: false, emails: false };
      if (p.type === 'formula') {
        const c = compile(db, p);
        if (!c.ok) plan.fixed = c.error;
        else {
          plan.compiled = c.formula;
          const { deps } = c.formula;
          plan.volatile = deps.volatile;
          plan.emails = deps.emails === true;
          for (const id of deps.props) plan.reads.push(key(db, id));
          for (const v of deps.via) {
            plan.paths.push(v.path);
            const end = v.path[v.path.length - 1]!.db;
            for (const id of v.props) plan.reads.push(key(end, id));
          }
        }
      } else if (p.type === 'rollup') {
        const rel = schema.properties.find((x) => x.id === p.config.relation);
        if (rel?.type === 'relation') {
          const hop = { relation: rel.id, db: rel.config.target };
          plan.paths.push([hop]);
          plan.reads.push(key(rel.config.target, p.config.target));
          // A rollup over a relation shows the third database's pages: their existence reaches it too (P4-R60 M9).
          const target = schemas.get(rel.config.target)?.properties.find((x) => x.id === p.config.target);
          if (target?.type === 'relation') plan.paths.push([hop, { relation: target.id, db: target.config.target }]);
        } else plan.fixed = { t: 'error', code: 'type' };
      }
      plans.set(key(db, p.id), plan);
      list.push(plan);
    }
    byDb.set(db, list);
  }
  markCycles(plans);
  markVolatile(plans);
  return { plans, byDb };
}

/**
 * The formulas and rollups of `schemas` that can reach themselves through what they read, as
 * `{ db, prop }` (schema-time refusal, `formula_cycle`, P4-R60 M8).
 */
export function formulaCycles(schemas: ReadonlyMap<string, Schema>): { db: string; prop: string }[] {
  const envs = new Map<string, TypeEnv>();
  const { plans } = buildPlans(schemas, (db, p) => {
    let env = envs.get(db);
    if (!env) envs.set(db, (env = createTypeEnv(db, schemas)));
    const r = compileFormula(p.config.expression, env);
    return r.ok ? { ok: true, formula: r.formula } : { ok: false, error: { t: 'error', code: r.error.code } };
  });
  const out: { db: string; prop: string }[] = [];
  for (const [k, plan] of plans) {
    if (plan.fixed !== CYCLE) continue;
    const [db, prop] = k.split('\u0000') as [string, string];
    out.push({ db, prop });
  }
  return out;
}

/** Marks every property that can reach itself through what it reads (Tarjan's strongly connected components). */
function markCycles(plans: Map<string, Plan>): void {
  let next = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const on = new Set<string>();
  const visit = (v: string) => {
    index.set(v, next);
    low.set(v, next++);
    stack.push(v);
    on.add(v);
    for (const w of plans.get(v)!.reads) {
      if (!plans.has(w)) continue;
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) === index.get(v)) {
      const scc: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        on.delete(w);
        scc.push(w);
      } while (w !== v);
      if (scc.length > 1 || plans.get(v)!.reads.includes(v)) for (const n of scc) plans.get(n)!.fixed = CYCLE;
    }
  };
  for (const v of plans.keys()) if (!index.has(v)) visit(v);
}

/** A formula that reads a volatile formula (or a rollup over one) is volatile too. */
function markVolatile(plans: Map<string, Plan>): void {
  const seen = new Map<string, boolean>();
  const walk = (v: string): boolean => {
    const known = seen.get(v);
    if (known !== undefined) return known;
    seen.set(v, false);
    const plan = plans.get(v)!;
    const out = plan.volatile || plan.reads.some((w) => plans.has(w) && walk(w));
    seen.set(v, out);
    plan.volatile = out;
    return out;
  };
  for (const v of plans.keys()) walk(v);
}
