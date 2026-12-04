// AST → typed tree, bottom-up over the signatures of the registry it is given. Resolves
// `prop("…")` (by name, on the formula's own row or on a page of a related database), names
// bound by `let`/`lets` and lambdas, builds `if`/`ifs`/`and()`/`or()` as lazy nodes like `?:`
// and `&&`, and collects the formula's dependencies.
import { rollupResultType, type Computed, type FType, type PropertyDef, type Schema } from '../database';
import { isStackOverflow } from './eval';
import { parse, type BinaryOp, type Node } from './parser';
import { defaultRegistry, type Deps, type FnSpec, type FormulaError, type Hop, type Registry, type TypeEnv } from './types';

/** The tree eval.ts walks. Variables live in numbered slots (`let` names, `current`, `index`). */
export type TNode =
  | { k: 'const'; v: Computed }
  | { k: 'list'; items: TNode[] }
  | { k: 'slot'; slot: number }
  | { k: 'let'; slots: number[]; values: TNode[]; body: TNode }
  /** A property of the formula's own row (`recv` null) or of the page `recv` evaluates to. */
  | { k: 'prop'; recv: TNode | null; id: string }
  | { k: 'call'; name: string; fn: FnSpec; args: TNode[]; lambda: { arg: number; current: number; index: number } | null }
  | { k: 'unary'; op: '-' | '+' | '!'; arg: TNode }
  /** `+`: 'num' adds, 'text' concatenates, 'dyn' decides from the values (an operand typed any). */
  | { k: 'add'; mode: 'num' | 'text' | 'dyn'; left: TNode; right: TNode }
  | { k: 'arith'; op: '-' | '*' | '/' | '%' | '^'; left: TNode; right: TNode }
  | { k: 'cmp'; op: '==' | '!=' | '<' | '<=' | '>' | '>='; left: TNode; right: TNode }
  /** `&&`, `||`, `and(…)`, `or(…)`: the right side runs only when the left does not decide. */
  | { k: 'logic'; op: '&&' | '||'; left: TNode; right: TNode }
  /** `?:`, `if(…)`, `ifs(…)`: only the taken branch runs. */
  | { k: 'cond'; test: TNode; then: TNode; else: TNode };

export type Checked = { type: FType; deps: Deps; tree: TNode; slots: number };
export type CheckResult = ({ ok: true } & Checked) | { ok: false; error: FormulaError };

/** Called for every `prop("…")` the checker resolves: its name literal and the database of its row. */
export type PropSeen = (nameNode: Node, db: string) => void;
export type CheckOptions = {
  seen?: PropSeen;
  /**
   * Keep going after errors (rename only): a mismatched operator keeps its result type, an
   * unknown name or property is any with its arguments still checked, and `.prop()` on a
   * receiver whose database is unknown is skipped. The result is never run.
   */
  lenient?: boolean;
};

class CheckFail {
  constructor(readonly error: FormulaError) {}
}

/**
 * Where the pages of a value came from: each path starts at a page-typed property of the
 * formula's own database, and each later hop is a page-typed property of the previous hop's
 * database. Keyed by `pathKey`.
 */
type Origin = ReadonlyMap<string, Hop[]>;
type Typed = { t: FType; origin: Origin; node: TNode };
type Scope = { name: string; slot: number; t: FType; origin: Origin; up: Scope | null } | null;

const NO_ORIGIN: Origin = new Map();
const pathKey = (path: Hop[]) => path.map((h) => `${h.relation}\u0000${h.db}`).join('\u0001');

export function typeName(t: FType): string {
  return typeof t === 'string' ? t : 'page' in t ? 'page' : 'list';
}

const isFormulaError = (r: FType | FormulaError): r is FormulaError => typeof r === 'object' && 'code' in r;
const loose = (t: FType) => t === 'any' || t === 'empty';
const numeric = (t: FType) => t === 'number' || loose(t);
const boolish = (t: FType) => t === 'boolean' || loose(t);
/** The database of the pages a value of type `t` holds, if it holds pages. */
const pageDb = (t: FType): string | null => (typeof t !== 'object' ? null : 'page' in t ? t.page : pageDb(t.list));

/** `actual` can be passed where `expected` is asked for. */
export function assignable(actual: FType, expected: FType): boolean {
  if (expected === 'any' || loose(actual)) return true;
  if (typeof expected === 'string' || typeof actual === 'string') return expected === actual;
  if ('page' in expected) return 'page' in actual;
  return 'list' in actual && assignable(actual.list, expected.list);
}

/** Both sides of a comparison have one type (or one is any/empty). */
export function sameKind(a: FType, b: FType): boolean {
  if (loose(a) || loose(b)) return true;
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  return 'page' in a ? 'page' in b : 'list' in b;
}

/** The type of a value that is one of `a` or `b`. */
export function unify(a: FType, b: FType): FType {
  if (a === 'empty') return b;
  if (b === 'empty') return a;
  if (typeof a === 'string' || typeof b === 'string') return a === b ? a : 'any';
  if ('page' in a) return 'page' in b && a.page === b.page ? a : 'any';
  return 'list' in b ? { list: unify(a.list, b.list) } : 'any';
}

function mergeOrigins(parts: Origin[]): Origin {
  const nonEmpty = parts.filter((o) => o.size > 0);
  if (nonEmpty.length <= 1) return nonEmpty[0] ?? NO_ORIGIN;
  return new Map(nonEmpty.flatMap((o) => [...o]));
}

const EMPTY_NODE: TNode = { k: 'const', v: { t: 'empty' } };
const anyTyped = (): Typed => ({ t: 'any', origin: NO_ORIGIN, node: EMPTY_NODE });

class Checker {
  private slots = 0;
  private readonly props: string[] = [];
  private readonly via = new Map<string, { path: Hop[]; props: string[] }>();
  private volatile = false;
  private emails = false;

  constructor(
    private readonly env: TypeEnv,
    private readonly registry: Registry,
    private readonly opts: CheckOptions,
  ) {}

  run(node: Node): Checked {
    const r = this.check(node, null);
    return {
      type: r.t,
      deps: { props: this.props, via: [...this.via.values()], volatile: this.volatile, ...(this.emails ? { emails: true as const } : {}) },
      tree: r.node,
      slots: this.slots,
    };
  }

  /** Reports an error: ends the check, or (lenient) lets the caller go on with a fallback. */
  private fail(error: FormulaError): void {
    if (!this.opts.lenient) throw new CheckFail(error);
  }

  private mismatch(expected: string, got: FType, name?: string): void {
    this.fail({ code: 'type', params: { ...(name === undefined ? {} : { name }), expected, got: typeName(got) } });
  }

  /** Lenient only: checks arguments of a call that failed, so the properties inside are still seen. */
  private checkAll(args: Node[], scope: Scope): Typed {
    for (const a of args) this.check(a, scope);
    return anyTyped();
  }

  private check(n: Node, scope: Scope): Typed {
    switch (n.k) {
      case 'num':
        return { t: 'number', origin: NO_ORIGIN, node: { k: 'const', v: { t: 'number', v: n.v } } };
      case 'str':
        return { t: 'text', origin: NO_ORIGIN, node: { k: 'const', v: { t: 'text', v: n.v } } };
      case 'bool':
        return { t: 'boolean', origin: NO_ORIGIN, node: { k: 'const', v: { t: 'boolean', v: n.v } } };
      case 'list': {
        const items = n.items.map((i) => this.check(i, scope));
        // `[]` is a list of empty, so `c ? prop("Rel") : []` keeps the relation's page type.
        const t: FType = { list: items.length ? items.map((i) => i.t).reduce(unify) : 'empty' };
        return { t, origin: mergeOrigins(items.map((i) => i.origin)), node: { k: 'list', items: items.map((i) => i.node) } };
      }
      case 'ident': {
        for (let s = scope; s; s = s.up) if (s.name === n.name) return { t: s.t, origin: s.origin, node: { k: 'slot', slot: s.slot } };
        this.fail({ code: 'syntax', params: { name: n.name, at: n.start } });
        return anyTyped();
      }
      case 'unary': {
        const a = this.check(n.arg, scope);
        if (n.op === '!') {
          if (!boolish(a.t)) this.mismatch('boolean', a.t);
          return { t: 'boolean', origin: NO_ORIGIN, node: { k: 'unary', op: '!', arg: a.node } };
        }
        if (!numeric(a.t)) this.mismatch('number', a.t);
        return { t: 'number', origin: NO_ORIGIN, node: { k: 'unary', op: n.op, arg: a.node } };
      }
      case 'binary':
        return this.binary(n.op, this.check(n.left, scope), this.check(n.right, scope));
      case 'cond': {
        const test = this.check(n.test, scope);
        if (!boolish(test.t)) this.mismatch('boolean', test.t);
        const yes = this.check(n.then, scope);
        const no = this.check(n.else, scope);
        return { t: unify(yes.t, no.t), origin: mergeOrigins([yes.origin, no.origin]), node: { k: 'cond', test: test.node, then: yes.node, else: no.node } };
      }
      case 'call':
        switch (n.name) {
          case 'prop':
            return this.prop(n, scope);
          case 'let':
          case 'lets':
            return this.let(n, scope);
          case 'if':
          case 'ifs':
            return this.ifs(n, scope);
          case 'and':
          case 'or':
            return this.andOr(n, scope);
          default:
            return this.call(n, scope);
        }
    }
  }

  private binary(op: BinaryOp, l: Typed, r: Typed): Typed {
    const out = (t: FType, node: TNode): Typed => ({ t, origin: NO_ORIGIN, node });
    switch (op) {
      case '+': {
        if (l.t === 'text' || r.t === 'text') return out('text', { k: 'add', mode: 'text', left: l.node, right: r.node });
        if (numeric(l.t) && numeric(r.t)) {
          const dyn = l.t === 'any' || r.t === 'any';
          return out(dyn ? 'any' : 'number', { k: 'add', mode: dyn ? 'dyn' : 'num', left: l.node, right: r.node });
        }
        if (l.t === 'any' || r.t === 'any') return out('any', { k: 'add', mode: 'dyn', left: l.node, right: r.node });
        this.mismatch('number', numeric(l.t) ? r.t : l.t);
        return out('number', { k: 'add', mode: 'dyn', left: l.node, right: r.node });
      }
      case '-':
      case '*':
      case '/':
      case '%':
      case '^':
        if (!numeric(l.t)) this.mismatch('number', l.t);
        else if (!numeric(r.t)) this.mismatch('number', r.t);
        return out('number', { k: 'arith', op, left: l.node, right: r.node });
      case '&&':
      case '||':
        if (!boolish(l.t)) this.mismatch('boolean', l.t);
        else if (!boolish(r.t)) this.mismatch('boolean', r.t);
        return out('boolean', { k: 'logic', op, left: l.node, right: r.node });
      case '==':
      case '!=':
        if (!sameKind(l.t, r.t)) this.mismatch(typeName(l.t), r.t);
        return out('boolean', { k: 'cmp', op, left: l.node, right: r.node });
      default: {
        // < <= > >=: numbers, text, dates or booleans of one type.
        const ordered = (t: FType) => loose(t) || t === 'number' || t === 'text' || t === 'date' || t === 'boolean';
        if (!ordered(l.t)) this.mismatch('number', l.t);
        else if (!ordered(r.t)) this.mismatch('number', r.t);
        else if (!sameKind(l.t, r.t)) this.mismatch(typeName(l.t), r.t);
        return out('boolean', { k: 'cmp', op, left: l.node, right: r.node });
      }
    }
  }

  /**
   * `prop("Name")` on the own row, or `page.prop("Name")` on a page of a related database. A
   * property whose type holds pages (relation, a show_original rollup, a formula returning pages)
   * starts or extends the origin paths of its value.
   */
  private prop(n: Node & { k: 'call' }, scope: Scope): Typed {
    if (n.args.length !== (n.method ? 2 : 1)) {
      this.fail({ code: 'syntax', params: { at: n.start } });
      return this.checkAll(n.args, scope);
    }
    const nameNode = n.args[n.method ? 1 : 0]!;
    if (nameNode.k !== 'str') {
      this.fail({ code: 'syntax', params: { at: nameNode.start } });
      return this.checkAll(n.args, scope);
    }
    let recv: Typed | null = null;
    let db = this.env.db;
    if (n.method) {
      recv = this.check(n.args[0]!, scope);
      if (typeof recv.t !== 'object' || !('page' in recv.t)) {
        this.mismatch('page', recv.t, 'prop');
        return anyTyped();
      }
      db = recv.t.page;
    }
    const prop = this.env.schemas.get(db)?.properties.find((p) => p.name === nameNode.v);
    if (!prop) {
      this.fail({ code: 'unknown_property', params: { name: nameNode.v } });
      return anyTyped();
    }
    this.opts.seen?.(nameNode, db);
    const t = this.env.propType(db, prop);
    const target = pageDb(t);
    let origin: Origin = NO_ORIGIN;
    if (!recv) {
      if (!this.props.includes(prop.id)) this.props.push(prop.id);
      if (target !== null) {
        const path = [{ relation: prop.id, db: target }];
        origin = new Map([[pathKey(path), path]]);
        this.readsPages(path);
      }
    } else {
      const extended = new Map<string, Hop[]>();
      for (const [key, path] of recv.origin) {
        if (path[path.length - 1]!.db !== db) continue;
        this.viaEntry(key, path, prop.id);
        if (target !== null) {
          const longer = [...path, { relation: prop.id, db: target }];
          extended.set(pathKey(longer), longer);
          this.readsPages(longer);
        }
      }
      if (extended.size) origin = extended;
    }
    return { t, origin, node: { k: 'prop', recv: recv?.node ?? null, id: prop.id } };
  }

  /** Records that the formula reads property `prop` of the pages at the end of `path`. */
  private viaEntry(key: string, path: Hop[], prop: string): void {
    let entry = this.via.get(key);
    if (!entry) this.via.set(key, (entry = { path, props: [] }));
    if (!entry.props.includes(prop)) entry.props.push(prop);
  }

  /**
   * A page-valued value is used (a relation list, a show_original rollup, a formula returning
   * pages): what it shows depends on the pages at the end of `path` existing and on their titles
   * (`length()`, `format()`, `join()` read them at run time), so the path reads 'title' (P4-R60).
   */
  private readsPages(path: Hop[]): void {
    this.viaEntry(pathKey(path), path, 'title');
  }

  /**
   * `let(name, value, body)` and `lets(n1, v1, …, body)`; each value sees the names before it.
   * Notion runs `let` with several pairs too (the two spellings are one function there).
   */
  private let(n: Node & { k: 'call' }, scope: Scope): Typed {
    const { args } = n;
    if (n.method || args.length < 3 || args.length % 2 === 0) {
      this.fail({ code: 'syntax', params: { at: n.start } });
      return this.checkAll(args.filter((a) => a.k !== 'ident'), scope);
    }
    const slots: number[] = [];
    const values: TNode[] = [];
    let inner = scope;
    for (let i = 0; i + 1 < args.length; i += 2) {
      const name = args[i]!;
      if (name.k !== 'ident') {
        this.fail({ code: 'syntax', params: { at: name.start } });
        return this.checkAll(args, inner);
      }
      const v = this.check(args[i + 1]!, inner);
      const slot = this.slots++;
      inner = { name: name.name, slot, t: v.t, origin: v.origin, up: inner };
      slots.push(slot);
      values.push(v.node);
    }
    const body = this.check(args[args.length - 1]!, inner);
    return { t: body.t, origin: body.origin, node: { k: 'let', slots, values, body: body.node } };
  }

  /** `if(c, a, b)` and `ifs(c1, v1, …, else)`: nested `cond` nodes, typed as `?:` is. */
  private ifs(n: Node & { k: 'call' }, scope: Scope): Typed {
    const { args, name } = n;
    const count = args.length;
    if (name === 'if' ? count !== 3 : count < 3 || count % 2 === 0) {
      const expected = name === 'if' ? '3' : count < 3 ? '3+' : String(count + 1);
      this.fail({ code: 'type', params: { name, expected, got: String(count) } });
      return this.checkAll(args, scope);
    }
    const typed = args.map((a) => this.check(a, scope));
    for (let i = 0; i + 1 < count; i += 2) if (!boolish(typed[i]!.t)) this.mismatch('boolean', typed[i]!.t, name);
    const last = typed[count - 1]!;
    let t = last.t;
    let node = last.node;
    const origins = [last.origin];
    for (let i = count - 3; i >= 0; i -= 2) {
      const value = typed[i + 1]!;
      node = { k: 'cond', test: typed[i]!.node, then: value.node, else: node };
      t = unify(value.t, t);
      origins.push(value.origin);
    }
    return { t, origin: mergeOrigins(origins), node };
  }

  /** `and(a, b, …)` and `or(a, b, …)`: left-folded `logic` nodes, so they short-circuit. */
  private andOr(n: Node & { k: 'call' }, scope: Scope): Typed {
    const { args, name } = n;
    if (args.length < 2) {
      this.fail({ code: 'type', params: { name, expected: '2+', got: String(args.length) } });
      return this.checkAll(args, scope);
    }
    const typed = args.map((a) => this.check(a, scope));
    for (const a of typed) if (!boolish(a.t)) this.mismatch('boolean', a.t, name);
    const op = name === 'and' ? '&&' : '||';
    const node = typed.slice(1).reduce<TNode>((left, a) => ({ k: 'logic', op, left, right: a.node }), typed[0]!.node);
    return { t: 'boolean', origin: NO_ORIGIN, node };
  }

  private call(n: Node & { k: 'call' }, scope: Scope): Typed {
    const fn = this.registry.get(n.name);
    if (!fn) {
      this.fail({ code: 'unknown_function', params: { name: n.name } });
      return this.checkAll(n.args, scope);
    }
    const { params } = fn;
    // Lenient only: after an arity or parameter error, `returns` would read arguments its
    // signature promises, so the call is typed any instead (its arguments are still checked).
    let signatureFailed = false;
    if (params !== 'variadic' && n.args.length !== params.length) {
      this.fail({ code: 'type', params: { name: n.name, expected: String(params.length), got: String(n.args.length) } });
      signatureFailed = true;
    }
    const at = fn.lambda !== undefined && fn.lambda < n.args.length ? fn.lambda : -1;
    const typed: (Typed | null)[] = n.args.map((a, i) => (i === at ? null : this.check(a, scope)));
    const param = (i: number, t: FType) => {
      const p = params === 'variadic' ? undefined : params[i];
      if (p !== undefined && !assignable(t, p)) {
        this.mismatch(typeName(p), t, n.name);
        signatureFailed = true;
      }
    };
    typed.forEach((a, i) => a && param(i, a.t));
    let lambda: { arg: number; current: number; index: number } | null = null;
    if (at >= 0) {
      const list = typed[0];
      const item: FType = list && typeof list.t === 'object' && 'list' in list.t ? list.t.list : 'any';
      const current = this.slots++;
      const index = this.slots++;
      const frame: Scope = { name: 'index', slot: index, t: 'number', origin: NO_ORIGIN, up: { name: 'current', slot: current, t: item, origin: list?.origin ?? NO_ORIGIN, up: scope } };
      typed[at] = this.check(n.args[at]!, frame);
      param(at, typed[at]!.t);
      lambda = { arg: at, current, index };
    }
    const args = typed as Typed[];
    let returned = signatureFailed ? 'any' : fn.returns(args.map((a) => a.t));
    if (isFormulaError(returned)) {
      this.fail(returned);
      returned = 'any';
    }
    if (fn.volatile) this.volatile = true;
    if (fn.readsEmail) this.emails = true;
    return {
      t: returned,
      origin: pageDb(returned) !== null ? mergeOrigins(args.map((a) => a.origin)) : NO_ORIGIN,
      node: { k: 'call', name: n.name, fn, args: args.map((a) => a.node), lambda },
    };
  }
}

/** Type-checks a parsed formula. A stack overflow (a formula chain too deep for the host) is too_complex. */
export function check(node: Node, env: TypeEnv, registry: Registry, opts: CheckOptions = {}): CheckResult {
  try {
    return { ok: true, ...new Checker(env, registry, opts).run(node) };
  } catch (e) {
    if (e instanceof CheckFail) return { ok: false, error: e.error };
    if (isStackOverflow(e)) return { ok: false, error: { code: 'too_complex' } };
    throw e;
  }
}

/**
 * The standard type environment of database `db`: number → number, select/status → text,
 * multi_select → list of text, people → list of person, relation → list of pages of its target,
 * files → list of text (names), checkbox → boolean, dates → date, created_by/last_edited_by →
 * person, unique_id → number, place and the text types → text, formula → its checked type
 * (any while it is being checked, so a cycle ends), rollup → `rollupResultType`. Types are
 * remembered: build a new environment when a schema changes.
 */
export function createTypeEnv(db: string, schemas: ReadonlyMap<string, Schema>, registry: Registry = defaultRegistry): TypeEnv {
  const memo = new Map<string, FType>();
  const busy = new Set<string>();
  function computed(pdb: string, prop: PropertyDef, f: () => FType): FType {
    const key = `${pdb}\u0000${prop.id}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    if (busy.has(key)) return 'any';
    busy.add(key);
    try {
      const t = f();
      memo.set(key, t);
      return t;
    } finally {
      busy.delete(key);
    }
  }
  const env: TypeEnv = {
    db,
    schemas,
    propType(pdb, prop) {
      switch (prop.type) {
        case 'number':
        case 'unique_id':
          return 'number';
        case 'title':
        case 'rich_text':
        case 'url':
        case 'email':
        case 'phone':
        case 'select':
        case 'status':
        case 'place':
          return 'text';
        case 'multi_select':
        case 'files':
          return { list: 'text' };
        case 'people':
          return { list: 'person' };
        case 'relation':
          return { list: { page: prop.config.target } };
        case 'checkbox':
          return 'boolean';
        case 'date':
        case 'created_time':
        case 'last_edited_time':
          return 'date';
        case 'created_by':
        case 'last_edited_by':
          return 'person';
        case 'formula':
          return computed(pdb, prop, () => {
            const parsed = parse(prop.config.expression);
            if (!parsed.ok) return 'any';
            const r = check(parsed.node, { db: pdb, schemas, propType: env.propType }, registry);
            return r.ok ? r.type : 'any';
          });
        case 'rollup':
          return computed(pdb, prop, () => {
            const { relation, target, function: fn } = prop.config;
            const rel = schemas.get(pdb)?.properties.find((p) => p.id === relation);
            if (rel?.type !== 'relation') return 'any';
            const tdb = rel.config.target;
            const tprop = schemas.get(tdb)?.properties.find((p) => p.id === target);
            if (!tprop || tprop.type === 'rollup') return 'any';
            return rollupResultType(fn, tprop, env.propType(tdb, tprop)) ?? 'any';
          });
      }
    },
  };
  return env;
}
