// Patterns: test, match, replace, replaceAll. Patterns are JavaScript regular expressions without
// flags, as in Notion, but they do not run on the JavaScript engine: its backtracking cannot be
// interrupted, and even a pattern without nested quantifiers (a*a*b on 10,000 characters) runs
// for minutes. They run on the small backtracking machine below, which counts its steps:
//  - a pattern over 200 characters, a quantified group that itself holds a quantifier ((a+)+,
//    (a*)*, (?:x+y?)*) or whose alternatives can start with the same character ((a|aa)+), a
//    lookbehind, or a pattern JavaScript would not compile → regex_unsupported;
//  - input over 10,000 characters, or more than REGEX_STEP_BUDGET machine steps in one run of a
//    formula (every pattern call of the run together) → too_complex.
// Supported: literals, `.`, classes, \d \w \s \b and their negations, escapes (\n \t \xHH \uHHHH
// \cX …), ^ and $ (whole input), groups (capturing, (?:…), (?<name>…)), alternation, greedy and
// lazy quantifiers, back references, lookahead. Matching is by UTF-16 code unit, as without the u
// flag. Captures inside a lookahead are not kept, and a repeated group keeps its captures from
// earlier iterations; both are corner cases of JavaScript's rules.
import type { Computed } from '../../database';
import { TooComplex } from '../eval';
import { FORMULA_MAX_TEXT, type EvalCtx, type Registry } from '../types';
import { define, text } from './util';

export const REGEX_MAX_INPUT = 10_000;
export const REGEX_MAX_PATTERN = 200;
/** Machine steps all pattern calls of one formula run may take together (about 20–40 ms). */
export const REGEX_STEP_BUDGET = 2_000_000;
const MAX_PROGRAM = 20_000;

const UNSUPPORTED: Computed = { t: 'error', code: 'regex_unsupported' };

class Unsupported {}

// --- Screening -----------------------------------------------------------------------------

type Group = { quantified: boolean; firsts: string[]; altStart: boolean; alts: number };

/** Whether alternatives of a group can start with the same character ('*' is "any"). */
function overlapping(firsts: string[]): boolean {
  if (firsts.length < 2) return false;
  return firsts.includes('*') || new Set(firsts).size < firsts.length;
}

/** Whether `p` repeats a group that holds a quantifier or overlapping alternatives. */
export function catastrophic(p: string): boolean {
  const stack: Group[] = [{ quantified: false, firsts: [], altStart: true, alts: 0 }];
  const top = () => stack[stack.length - 1]!;
  // The first atom of an alternative: a literal character, or '*' for a class, escape or group.
  const atom = (key: string) => {
    const g = top();
    if (g.altStart) {
      g.firsts.push(key);
      g.altStart = false;
    }
  };
  let closed: Group | null = null; // the group the previous token closed
  let i = 0;
  while (i < p.length) {
    const c = p[i]!;
    const brace = c === '{' ? /^\{(\d+)(,(\d*))?\}/.exec(p.slice(i, i + 24)) : null;
    if (c === '*' || c === '+' || c === '?' || brace) {
      let len = brace ? brace[0].length : 1;
      // Repeats more than once: *, +, {2}, {1,}, {0,5}; ? and {0,1} do not.
      const repeats = brace ? (brace[2] ? brace[3] === '' || Number(brace[3]) > 1 : Number(brace[1]) > 1) : c !== '?';
      if (p[i + len] === '?') len++; // lazy
      top().quantified = true;
      if (closed && repeats && (closed.quantified || overlapping(closed.firsts))) return true;
      closed = null;
      i += len;
      continue;
    }
    closed = null;
    if (c === '\\') {
      const next = p[i + 1] ?? '';
      atom(/[A-Za-z0-9]/.test(next) ? '*' : next);
      i += 2;
    } else if (c === '[') {
      let j = i + 1;
      if (p[j] === '^') j++;
      if (p[j] === ']') j++;
      while (j < p.length && p[j] !== ']') j += p[j] === '\\' ? 2 : 1;
      atom('*');
      i = j + 1;
    } else if (c === '(') {
      atom('*');
      let j = i + 1;
      if (p[j] === '?') {
        // (?: (?= (?! (?<= (?<! or a named group (?<name>
        if (p[j + 1] === '<' && p[j + 2] !== '=' && p[j + 2] !== '!') j = p.indexOf('>', j) + 1 || p.length;
        else j += p[j + 1] === '<' ? 3 : 2;
      }
      stack.push({ quantified: false, firsts: [], altStart: true, alts: 0 });
      i = j;
    } else if (c === ')') {
      if (stack.length > 1) {
        const g = stack.pop()!;
        if (g.alts > 0 && g.altStart) g.firsts.push('*'); // an empty last alternative
        if (g.quantified) top().quantified = true;
        closed = g;
      }
      i++;
    } else if (c === '|') {
      const g = top();
      if (g.altStart) g.firsts.push('*'); // an empty alternative matches anywhere
      g.altStart = true;
      g.alts++;
      i++;
    } else {
      atom(c === '.' || c === '^' || c === '$' ? '*' : c);
      i++;
    }
  }
  return false;
}

// --- Parsing -------------------------------------------------------------------------------

type CharTest = (c: number) => boolean;
type RNode =
  | { k: 'char'; test: CharTest }
  | { k: 'seq'; items: RNode[] }
  | { k: 'alt'; alts: RNode[] }
  | { k: 'group'; index: number | null; body: RNode }
  | { k: 'repeat'; body: RNode; min: number; max: number; lazy: boolean }
  | { k: 'assert'; kind: '^' | '$' | 'b' | 'B' }
  | { k: 'backref'; index: number }
  | { k: 'look'; negate: boolean; body: RNode };

type Range = [number, number];
const DIGIT: Range[] = [[48, 57]];
const WORD: Range[] = [[48, 57], [65, 90], [95, 95], [97, 122]];
const SPACE: Range[] = [
  [9, 13], [32, 32], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff],
];
const inRanges = (ranges: Range[], c: number) => ranges.some(([lo, hi]) => c >= lo && c <= hi);
const isWord = (c: number) => inRanges(WORD, c);
const LINE_END = new Set([10, 13, 0x2028, 0x2029]);

/** \d \D \w \W \s \S as ranges and negation; null for any other letter. */
function classEscape(ch: string): { ranges: Range[]; negate: boolean } | null {
  const lower = ch.toLowerCase();
  const ranges = lower === 'd' ? DIGIT : lower === 'w' ? WORD : lower === 's' ? SPACE : null;
  return ranges ? { ranges, negate: ch !== lower } : null;
}

class Parser {
  i = 0;
  groups = 0;
  readonly names = new Map<string, number>();
  constructor(private readonly p: string) {}

  private fail(): never {
    throw new Unsupported();
  }
  private peek(o = 0): string {
    return this.p[this.i + o] ?? '';
  }

  parse(): RNode {
    const node = this.alternation();
    if (this.i < this.p.length) this.fail(); // an unmatched ')'
    return node;
  }

  private alternation(): RNode {
    const alts = [this.sequence()];
    while (this.peek() === '|') {
      this.i++;
      alts.push(this.sequence());
    }
    return alts.length === 1 ? alts[0]! : { k: 'alt', alts };
  }

  private sequence(): RNode {
    const items: RNode[] = [];
    while (this.i < this.p.length && this.peek() !== '|' && this.peek() !== ')') {
      const atom = this.atom();
      items.push(atom.quantifiable ? this.quantified(atom.node) : atom.node);
    }
    return { k: 'seq', items };
  }

  /** {n}, {n,} or {n,m} at the current position, or null (then `{` is a literal, as in JavaScript). */
  private brace(): { min: number; max: number; len: number } | null {
    const m = /^\{(\d+)(?:(,)(\d*))?\}/.exec(this.p.slice(this.i, this.i + 24));
    if (!m) return null;
    const min = Number(m[1]);
    const max = m[2] ? (m[3] ? Number(m[3]) : Infinity) : min;
    if (max < min) this.fail();
    return { min, max, len: m[0].length };
  }

  private quantified(node: RNode): RNode {
    let q: { min: number; max: number } | null = null;
    const c = this.peek();
    if (c === '*' || c === '+' || c === '?') {
      q = { min: c === '+' ? 1 : 0, max: c === '?' ? 1 : Infinity };
      this.i++;
    } else if (c === '{') {
      const b = this.brace();
      if (b) {
        q = b;
        this.i += b.len;
      }
    }
    if (!q) return node;
    const lazy = this.peek() === '?';
    if (lazy) this.i++;
    const next = this.peek();
    if (next === '*' || next === '+' || next === '?' || (next === '{' && this.brace())) this.fail(); // nothing to repeat
    return { k: 'repeat', body: node, min: q.min, max: q.max, lazy };
  }

  private atom(): { node: RNode; quantifiable: boolean } {
    const c = this.p[this.i++]!;
    switch (c) {
      case '^':
        return { node: { k: 'assert', kind: '^' }, quantifiable: false };
      case '$':
        return { node: { k: 'assert', kind: '$' }, quantifiable: false };
      case '.':
        return { node: { k: 'char', test: (x) => !LINE_END.has(x) }, quantifiable: true };
      case '[':
        return { node: this.charClass(), quantifiable: true };
      case '(':
        return this.group();
      case '*':
      case '+':
      case '?':
        return this.fail();
      case '{':
        if (this.brace()) this.fail();
        return { node: literal(c.charCodeAt(0)), quantifiable: true };
      case '\\':
        return this.escape();
      default:
        return { node: literal(c.charCodeAt(0)), quantifiable: true };
    }
  }

  private group(): { node: RNode; quantifiable: boolean } {
    let index: number | null = null;
    let look: boolean | null = null; // negate, for a lookahead
    if (this.peek() === '?') {
      const kind = this.peek(1);
      if (kind === ':') this.i += 2;
      else if (kind === '=' || kind === '!') {
        look = kind === '!';
        this.i += 2;
      } else if (kind === '<' && this.peek(2) !== '=' && this.peek(2) !== '!') {
        const end = this.p.indexOf('>', this.i);
        const name = end < 0 ? '' : this.p.slice(this.i + 2, end);
        if (!/^[A-Za-z_$][\w$]*$/.test(name) || this.names.has(name)) this.fail();
        index = ++this.groups;
        this.names.set(name, index);
        this.i = end + 1;
      } else this.fail(); // lookbehind or an unknown group
    } else index = ++this.groups;
    const body = this.alternation();
    if (this.p[this.i++] !== ')') this.fail();
    if (look !== null) return { node: { k: 'look', negate: look, body }, quantifiable: false };
    return { node: { k: 'group', index, body }, quantifiable: true };
  }

  /** The code of a character escape (\n, \x41, A, \cJ, \0, identity), consuming it. */
  private charEscape(ch: string): number {
    const simple: Record<string, number> = { n: 10, r: 13, t: 9, v: 11, f: 12, '0': 0 };
    if (ch in simple && !(ch === '0' && /\d/.test(this.peek()))) return simple[ch]!;
    if (ch === 'x' || ch === 'u') {
      const len = ch === 'x' ? 2 : 4;
      const hex = this.p.slice(this.i, this.i + len);
      if (hex.length === len && /^[0-9A-Fa-f]+$/.test(hex)) {
        this.i += len;
        return parseInt(hex, 16);
      }
      return ch.charCodeAt(0);
    }
    if (ch === 'c' && /[A-Za-z]/.test(this.peek())) return this.p.charCodeAt(this.i++) % 32;
    if (/\d/.test(ch)) this.fail(); // a legacy octal escape
    return ch.charCodeAt(0);
  }

  private escape(): { node: RNode; quantifiable: boolean } {
    const ch = this.p[this.i++];
    if (ch === undefined) this.fail();
    if (ch === 'b' || ch === 'B') return { node: { k: 'assert', kind: ch }, quantifiable: false };
    const cls = classEscape(ch);
    if (cls) return { node: { k: 'char', test: (x) => inRanges(cls.ranges, x) !== cls.negate }, quantifiable: true };
    if (/[1-9]/.test(ch)) {
      let digits = ch;
      while (/\d/.test(this.peek())) digits += this.p[this.i++];
      return { node: { k: 'backref', index: Number(digits) }, quantifiable: true };
    }
    return { node: literal(this.charEscape(ch)), quantifiable: true };
  }

  private charClass(): RNode {
    const negate = this.peek() === '^';
    if (negate) this.i++;
    const ranges: Range[] = [];
    const classes: { ranges: Range[]; negate: boolean }[] = [];
    const member = (): number | null => {
      const c = this.p[this.i++];
      if (c === undefined) this.fail();
      if (c !== '\\') return c.charCodeAt(0);
      const e = this.p[this.i++];
      if (e === undefined) this.fail();
      const cls = classEscape(e);
      if (cls) {
        classes.push(cls);
        return null;
      }
      if (e === 'b') return 8;
      if (/[1-9]/.test(e)) this.fail();
      return this.charEscape(e);
    };
    while (this.peek() !== ']') {
      if (this.i >= this.p.length) this.fail();
      const lo = member();
      if (this.peek() === '-' && this.peek(1) !== ']' && this.peek(1) !== '' && lo !== null) {
        this.i++;
        const hi = member();
        if (hi === null) {
          ranges.push([lo, lo], [45, 45]); // [a-\d] is a, '-' and digits
          continue;
        }
        if (hi < lo) this.fail();
        ranges.push([lo, hi]);
      } else if (lo !== null) ranges.push([lo, lo]);
    }
    this.i++; // ]
    return { k: 'char', test: (x) => (inRanges(ranges, x) || classes.some((c) => inRanges(c.ranges, x) !== c.negate)) !== negate };
  }
}

const literal = (code: number): RNode => ({ k: 'char', test: (x) => x === code });

// --- Compiling and running -------------------------------------------------------------------

type Inst =
  | { op: 'char'; test: CharTest }
  | { op: 'split'; x: number; y: number } // try x first
  | { op: 'jmp'; x: number }
  | { op: 'save'; slot: number }
  | { op: 'mark'; reg: number }
  | { op: 'check'; reg: number } // fails when the loop body matched nothing
  | { op: 'assert'; kind: '^' | '$' | 'b' | 'B' }
  | { op: 'backref'; index: number }
  | { op: 'look'; negate: boolean; start: number; end: number }
  | { op: 'match' };

type Program = { code: Inst[]; groups: number; regs: number; names: ReadonlyMap<string, number> };

function compileNode(node: RNode, code: Inst[], regs: { n: number }): void {
  const emit = (i: Inst) => {
    if (code.length >= MAX_PROGRAM) throw new Unsupported();
    code.push(i);
    return code.length - 1;
  };
  const go = (n: RNode): void => {
    switch (n.k) {
      case 'char':
        emit({ op: 'char', test: n.test });
        return;
      case 'seq':
        n.items.forEach(go);
        return;
      case 'alt': {
        const jumps: Inst[] = [];
        n.alts.forEach((alt, i) => {
          if (i === n.alts.length - 1) return go(alt);
          const split = { op: 'split', x: 0, y: 0 } as Inst & { op: 'split' };
          emit(split);
          split.x = code.length;
          go(alt);
          const jmp = { op: 'jmp', x: 0 } as Inst & { op: 'jmp' };
          emit(jmp);
          jumps.push(jmp);
          split.y = code.length;
        });
        for (const j of jumps) (j as { x: number }).x = code.length;
        return;
      }
      case 'group':
        if (n.index !== null) emit({ op: 'save', slot: n.index * 2 });
        go(n.body);
        if (n.index !== null) emit({ op: 'save', slot: n.index * 2 + 1 });
        return;
      case 'repeat': {
        for (let i = 0; i < n.min; i++) go(n.body);
        if (n.max === Infinity) {
          const reg = regs.n++;
          const loop = code.length;
          const split = { op: 'split', x: 0, y: 0 } as Inst & { op: 'split' };
          emit(split);
          const body = code.length;
          emit({ op: 'mark', reg });
          go(n.body);
          emit({ op: 'check', reg });
          emit({ op: 'jmp', x: loop });
          [split.x, split.y] = n.lazy ? [code.length, body] : [body, code.length];
        } else {
          const splits: (Inst & { op: 'split' })[] = [];
          for (let i = n.min; i < n.max; i++) {
            const split = { op: 'split', x: 0, y: 0 } as Inst & { op: 'split' };
            emit(split);
            splits.push(split);
            split.x = code.length; // the body; patched below for lazy
            go(n.body);
          }
          for (const s of splits) {
            const body = s.x;
            [s.x, s.y] = n.lazy ? [code.length, body] : [body, code.length];
          }
        }
        return;
      }
      case 'assert':
        emit({ op: 'assert', kind: n.kind });
        return;
      case 'backref':
        emit({ op: 'backref', index: n.index });
        return;
      case 'look': {
        const look = { op: 'look', negate: n.negate, start: 0, end: 0 } as Inst & { op: 'look' };
        emit(look);
        look.start = code.length;
        go(n.body);
        emit({ op: 'match' });
        look.end = code.length;
        return;
      }
    }
  };
  go(node);
}

function compileProgram(pattern: string): Program {
  const parser = new Parser(pattern);
  const tree = parser.parse();
  for (const ref of backrefs(tree)) if (ref > parser.groups) throw new Unsupported(); // a legacy octal escape
  const code: Inst[] = [];
  const regs = { n: 0 };
  compileNode(tree, code, regs);
  code.push({ op: 'match' });
  return { code, groups: parser.groups, regs: regs.n, names: parser.names };
}

function backrefs(n: RNode): number[] {
  switch (n.k) {
    case 'backref':
      return [n.index];
    case 'seq':
      return n.items.flatMap(backrefs);
    case 'alt':
      return n.alts.flatMap(backrefs);
    case 'group':
    case 'repeat':
    case 'look':
      return backrefs(n.body);
    default:
      return [];
  }
}

type Steps = { n: number };
const BRANCH = 0;
const RESTORE_CAP = 1;
const RESTORE_REG = 2;

/** Runs `prog` from instruction `pc` at `pos`; the end of the match, or -1. Fills `caps` on success. */
function exec(prog: Program, pc: number, s: string, pos: number, caps: number[], regs: number[], steps: Steps): number {
  const { code } = prog;
  const stack: number[] = [];
  for (;;) {
    if (++steps.n > REGEX_STEP_BUDGET) throw new TooComplex();
    const inst = code[pc]!;
    let ok = true;
    switch (inst.op) {
      case 'char':
        if (pos < s.length && inst.test(s.charCodeAt(pos))) {
          pos++;
          pc++;
        } else ok = false;
        break;
      case 'split':
        stack.push(BRANCH, inst.y, pos);
        pc = inst.x;
        break;
      case 'jmp':
        pc = inst.x;
        break;
      case 'save':
        stack.push(RESTORE_CAP, inst.slot, caps[inst.slot]!);
        caps[inst.slot] = pos;
        pc++;
        break;
      case 'mark':
        stack.push(RESTORE_REG, inst.reg, regs[inst.reg]!);
        regs[inst.reg] = pos;
        pc++;
        break;
      case 'check':
        if (pos === regs[inst.reg]) ok = false;
        else pc++;
        break;
      case 'assert': {
        let holds: boolean;
        if (inst.kind === '^') holds = pos === 0;
        else if (inst.kind === '$') holds = pos === s.length;
        else {
          const boundary = (pos > 0 && isWord(s.charCodeAt(pos - 1))) !== (pos < s.length && isWord(s.charCodeAt(pos)));
          holds = boundary === (inst.kind === 'b');
        }
        if (holds) pc++;
        else ok = false;
        break;
      }
      case 'backref': {
        const from = caps[inst.index * 2]!;
        const to = caps[inst.index * 2 + 1]!;
        const len = from < 0 || to < 0 ? 0 : to - from;
        if (len === 0 || s.startsWith(s.slice(from, to), pos)) {
          pos += len;
          pc++;
        } else ok = false;
        break;
      }
      case 'look': {
        const savedCaps = caps.slice();
        const savedRegs = regs.slice();
        const found = exec(prog, inst.start, s, pos, caps, regs, steps) >= 0;
        savedCaps.forEach((v, i) => (caps[i] = v));
        savedRegs.forEach((v, i) => (regs[i] = v));
        if (found !== inst.negate) pc = inst.end;
        else ok = false;
        break;
      }
      case 'match':
        return pos;
    }
    if (ok) continue;
    // Backtrack: undo saves until the latest branch, then take it.
    let resumed = false;
    while (stack.length) {
      const b = stack.pop()!;
      const a = stack.pop()!;
      const kind = stack.pop()!;
      if (kind === RESTORE_CAP) caps[a] = b;
      else if (kind === RESTORE_REG) regs[a] = b;
      else {
        pc = a;
        pos = b;
        resumed = true;
        break;
      }
    }
    if (!resumed) return -1;
  }
}

type Match = { start: number; end: number; caps: number[] };

/** The leftmost match at or after `from`, or null. */
function search(prog: Program, s: string, from: number, steps: Steps): Match | null {
  const caps = new Array<number>((prog.groups + 1) * 2);
  const regs = new Array<number>(prog.regs);
  for (let start = from; start <= s.length; start++) {
    caps.fill(-1);
    regs.fill(-1);
    const end = exec(prog, 0, s, start, caps, regs, steps);
    if (end >= 0) return { start, end, caps };
  }
  return null;
}

/** JavaScript's replacement patterns: $$, $&, $`, $', $1–$99, $<name>. */
function substitute(by: string, s: string, m: Match, prog: Program): string {
  if (!by.includes('$')) return by;
  const group = (k: number) => (m.caps[k * 2]! < 0 ? '' : s.slice(m.caps[k * 2], m.caps[k * 2 + 1]));
  return by.replace(/\$(\$|&|`|'|\d{1,2}|<([^>]*)>)/g, (all, tok: string, name: string | undefined) => {
    if (tok === '$') return '$';
    if (tok === '&') return s.slice(m.start, m.end);
    if (tok === '`') return s.slice(0, m.start);
    if (tok === "'") return s.slice(m.end);
    if (name !== undefined) {
      if (!prog.names.size) return all;
      const k = prog.names.get(name);
      return k === undefined ? '' : group(k);
    }
    let k = Number(tok);
    if (k > prog.groups && tok.length === 2) {
      k = Number(tok[0]);
      return k >= 1 && k <= prog.groups ? group(k) + tok[1] : all;
    }
    return k >= 1 && k <= prog.groups ? group(k) : all;
  });
}

// Compiled patterns (null: refused), and the steps each formula run has taken.
const programs = new Map<string, Program | null>();
const runs = new WeakMap<EvalCtx, Steps>();

function program(pattern: string): Program | null {
  const known = programs.get(pattern);
  if (known !== undefined) return known;
  let prog: Program | null = null;
  if (pattern.length <= REGEX_MAX_PATTERN && !catastrophic(pattern)) {
    try {
      prog = compileProgram(pattern);
    } catch (e) {
      if (!(e instanceof Unsupported)) throw e;
    }
  }
  if (programs.size >= 200) programs.clear();
  programs.set(pattern, prog);
  return prog;
}

function stepsOf(ctx: EvalCtx): Steps {
  let steps = runs.get(ctx);
  if (!steps) runs.set(ctx, (steps = { n: 0 }));
  return steps;
}

function input(v: Computed): string {
  const s = text(v);
  if (s.length > REGEX_MAX_INPUT) throw new TooComplex();
  return s;
}

/** Every match from the start, as `String.prototype.match` with the g flag finds them. */
function* matches(prog: Program, s: string, steps: Steps): Generator<Match> {
  let from = 0;
  while (from <= s.length) {
    const m = search(prog, s, from, steps);
    if (!m) return;
    yield m;
    from = m.end > m.start ? m.end : m.end + 1;
  }
}

export function registerRegex(r: Registry): void {
  define(r, 'test', {
    params: ['text', 'text'],
    returns: 'boolean',
    run: ([s, p], ctx) => {
      const prog = program(text(p!));
      return prog ? { t: 'boolean', v: search(prog, input(s!), 0, stepsOf(ctx)) !== null } : UNSUPPORTED;
    },
  });
  define(r, 'match', {
    params: ['text', 'text'],
    returns: { list: 'text' },
    run: ([s, p], ctx) => {
      const prog = program(text(p!));
      if (!prog) return UNSUPPORTED;
      const t = input(s!);
      const out: Computed[] = [];
      for (const m of matches(prog, t, stepsOf(ctx))) out.push({ t: 'text', v: t.slice(m.start, m.end) });
      return { t: 'list', v: out };
    },
  });
  const replace = (name: string, all: boolean) =>
    define(r, name, {
      params: ['text', 'text', 'text'],
      returns: 'text',
      run: ([s, p, w], ctx) => {
        const prog = program(text(p!));
        if (!prog) return UNSUPPORTED;
        const t = input(s!);
        const by = text(w!);
        let out = '';
        let last = 0;
        for (const m of matches(prog, t, stepsOf(ctx))) {
          out += t.slice(last, m.start) + substitute(by, t, m, prog);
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
