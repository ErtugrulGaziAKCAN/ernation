// AST → typed tree, bottom-up over the signatures of the registry it is given. Resolves
// `prop("…")` (by name, on the formula's own row or on a page of a related database), names
// bound by `let`/`lets` and lambdas, and collects the formula's dependencies.
import { rollupResultType, type Computed, type FType, type PropertyDef, type Schema } from '../database';
import { parse, type BinaryOp, type Node } from './parser';
import { defaultRegistry, type Deps, type FnSpec, type FormulaError, type Registry, type TypeEnv } from './types';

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
  | { k: 'logic'; op: '&&' | '||'; left: TNode; right: TNode }
  | { k: 'cond'; test: TNode; then: TNode; else: TNode };

export type Checked = { type: FType; deps: Deps; tree: TNode; slots: number };
export type CheckResult = ({ ok: true } & Checked) | { ok: false; error: FormulaError };

/** Called for every `prop("…")` the checker resolves: its name literal and the database of its row. */
export type PropSeen = (nameNode: Node, db: string) => void;

class CheckFail {
  constructor(readonly error: FormulaError) {}
}

/** Relation property id → its target database: where the pages of a value came from. */
type Origin = ReadonlyMap<string, string>;
type Typed = { t: FType; origin: Origin; node: TNode };
type Scope = { name: string; slot: number; t: FType; origin: Origin; up: Scope | null } | null;

const NO_ORIGIN: Origin = new Map();

export function typeName(t: FType): string {
  return typeof t === 'string' ? t : 'page' in t ? 'page' : 'list';
}

const isFormulaError = (r: FType | FormulaError): r is FormulaError => typeof r === 'object' && 'code' in r;
const loose = (t: FType) => t === 'any' || t === 'empty';
const numeric = (t: FType) => t === 'number' || loose(t);
const boolish = (t: FType) => t === 'boolean' || loose(t);
const containsPage = (t: FType): boolean => typeof t === 'object' && ('page' in t || containsPage(t.list));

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

class Checker {
  private slots = 0;
  private readonly props: string[] = [];
  private readonly via = new Map<string, { relation: string; db: string; props: string[] }>();
  private volatile = false;

  constructor(
    private readonly env: TypeEnv,
    private readonly registry: Registry,
    private readonly seen?: PropSeen,
  ) {}

  run(node: Node): Checked {
    const r = this.check(node, null);
    return { type: r.t, deps: { props: this.props, via: [...this.via.values()], volatile: this.volatile }, tree: r.node, slots: this.slots };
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
        throw new CheckFail({ code: 'syntax', params: { name: n.name, at: n.start } });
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
        if (n.name === 'prop') return this.prop(n, scope);
        if (n.name === 'let' || n.name === 'lets') return this.let(n, scope);
        return this.call(n, scope);
    }
  }

  private mismatch(expected: string, got: FType, name?: string): never {
    throw new CheckFail({ code: 'type', params: { ...(name === undefined ? {} : { name }), expected, got: typeName(got) } });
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
        return this.mismatch('number', numeric(l.t) ? r.t : l.t);
      }
      case '-':
      case '*':
      case '/':
      case '%':
      case '^':
        if (!numeric(l.t)) this.mismatch('number', l.t);
        if (!numeric(r.t)) this.mismatch('number', r.t);
        return out('number', { k: 'arith', op, left: l.node, right: r.node });
      case '&&':
      case '||':
        if (!boolish(l.t)) this.mismatch('boolean', l.t);
        if (!boolish(r.t)) this.mismatch('boolean', r.t);
        return out('boolean', { k: 'logic', op, left: l.node, right: r.node });
      case '==':
      case '!=':
        if (!sameKind(l.t, r.t)) this.mismatch(typeName(l.t), r.t);
        return out('boolean', { k: 'cmp', op, left: l.node, right: r.node });
      default: {
        // < <= > >=: numbers, text, dates or booleans of one type.
        const ordered = (t: FType) => loose(t) || t === 'number' || t === 'text' || t === 'date' || t === 'boolean';
        if (!ordered(l.t)) this.mismatch('number', l.t);
        if (!ordered(r.t)) this.mismatch('number', r.t);
        if (!sameKind(l.t, r.t)) this.mismatch(typeName(l.t), r.t);
        return out('boolean', { k: 'cmp', op, left: l.node, right: r.node });
      }
    }
  }

  /** `prop("Name")` on the own row, or `page.prop("Name")` on a page of a related database. */
  private prop(n: Node & { k: 'call' }, scope: Scope): Typed {
    if (n.args.length !== (n.method ? 2 : 1)) throw new CheckFail({ code: 'syntax', params: { at: n.start } });
    const nameNode = n.args[n.method ? 1 : 0]!;
    if (nameNode.k !== 'str') throw new CheckFail({ code: 'syntax', params: { at: nameNode.start } });
    let recv: Typed | null = null;
    let db = this.env.db;
    if (n.method) {
      recv = this.check(n.args[0]!, scope);
      if (typeof recv.t !== 'object' || !('page' in recv.t)) this.mismatch('page', recv.t, 'prop');
      db = recv.t.page;
    }
    const prop = this.env.schemas.get(db)?.properties.find((p) => p.name === nameNode.v);
    if (!prop) throw new CheckFail({ code: 'unknown_property', params: { name: nameNode.v } });
    this.seen?.(nameNode, db);
    if (!recv) {
      if (!this.props.includes(prop.id)) this.props.push(prop.id);
    } else {
      for (const [relation, target] of recv.origin) {
        if (target !== db) continue;
        const key = `${relation}\u0000${db}`;
        let entry = this.via.get(key);
        if (!entry) this.via.set(key, (entry = { relation, db, props: [] }));
        if (!entry.props.includes(prop.id)) entry.props.push(prop.id);
      }
    }
    const origin: Origin = prop.type === 'relation' ? new Map([[prop.id, prop.config.target]]) : NO_ORIGIN;
    return { t: this.env.propType(db, prop), origin, node: { k: 'prop', recv: recv?.node ?? null, id: prop.id } };
  }

  /** `let(name, value, body)` and `lets(n1, v1, …, body)`; each value sees the names before it. */
  private let(n: Node & { k: 'call' }, scope: Scope): Typed {
    const { args } = n;
    if (n.method || args.length < 3 || args.length % 2 === 0 || (n.name === 'let' && args.length !== 3)) {
      throw new CheckFail({ code: 'syntax', params: { at: n.start } });
    }
    const slots: number[] = [];
    const values: TNode[] = [];
    let inner = scope;
    for (let i = 0; i + 1 < args.length; i += 2) {
      const name = args[i]!;
      if (name.k !== 'ident') throw new CheckFail({ code: 'syntax', params: { at: name.start } });
      const v = this.check(args[i + 1]!, inner);
      const slot = this.slots++;
      inner = { name: name.name, slot, t: v.t, origin: v.origin, up: inner };
      slots.push(slot);
      values.push(v.node);
    }
    const body = this.check(args[args.length - 1]!, inner);
    return { t: body.t, origin: body.origin, node: { k: 'let', slots, values, body: body.node } };
  }

  private call(n: Node & { k: 'call' }, scope: Scope): Typed {
    const fn = this.registry.get(n.name);
    if (!fn) throw new CheckFail({ code: 'unknown_function', params: { name: n.name } });
    const { params } = fn;
    if (params !== 'variadic' && n.args.length !== params.length) {
      throw new CheckFail({ code: 'type', params: { name: n.name, expected: String(params.length), got: String(n.args.length) } });
    }
    const at = fn.lambda !== undefined && fn.lambda < n.args.length ? fn.lambda : -1;
    const typed: (Typed | null)[] = n.args.map((a, i) => (i === at ? null : this.check(a, scope)));
    const param = (i: number, t: FType) => {
      if (params !== 'variadic' && !assignable(t, params[i]!)) this.mismatch(typeName(params[i]!), t, n.name);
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
    const returned = fn.returns(args.map((a) => a.t));
    if (isFormulaError(returned)) throw new CheckFail(returned);
    if (fn.volatile) this.volatile = true;
    return {
      t: returned,
      origin: containsPage(returned) ? mergeOrigins(args.map((a) => a.origin)) : NO_ORIGIN,
      node: { k: 'call', name: n.name, fn, args: args.map((a) => a.node), lambda },
    };
  }
}

/** Type-checks a parsed formula; `seen` hears every resolved `prop("…")`, even when a later part fails. */
export function check(node: Node, env: TypeEnv, registry: Registry, seen?: PropSeen): CheckResult {
  try {
    return { ok: true, ...new Checker(env, registry, seen).run(node) };
  } catch (e) {
    if (e instanceof CheckFail) return { ok: false, error: e.error };
    if (e instanceof RangeError) return { ok: false, error: { code: 'too_complex' } };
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
