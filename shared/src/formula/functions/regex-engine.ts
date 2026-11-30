// A linear-time regular-expression engine (P4-R50): a Thompson NFA run as a Pike VM with
// captures, as RE2, Go and Rust do for untrusted patterns. JavaScript's own engine backtracks
// and cannot be interrupted (`a*a*b` on 10,000 characters runs for minutes); this one does
// O(text × program) work and reports it to its caller as it goes, so the caller can stop it before
// it allocates more than it has paid for.
//
// Syntax and results follow JavaScript regular expressions without flags, leftmost-first:
// literals and escapes (\n \t \v \f \r \0 \xHH \uHHHH \cX, identity escapes, Annex B's `\c`
// without a letter), `.`, classes with ranges, \d \w \s and their negations as JavaScript defines
// them, ^ $ (whole input) \b \B, greedy and lazy * + ? {n} {n,} {n,m}, alternation, capturing,
// non-capturing and named groups. A quantified group starts each iteration with its inner
// captures cleared, as in ECMAScript.
// RegexUnsupported is thrown for: back-references (\1, \k<name>), legacy octal escapes and
// lookaround (no linear-time form); a quantified group whose body can match empty, such as
// (a*)*, (a|)+ or (?:\b)? (ECMAScript's empty-iteration rule has no faithful linear form, and a
// wrong answer is worse than a refusal); a repeat count over the caller's `maxRepeat`; a program
// over its `maxProgram` instructions; and syntax errors.
// Matching is by UTF-16 code unit, as without the u flag.
// Compiling charges one unit per instruction plus what building the character sets costs
// (re-review 3): `.` and \d \D \w \W \s \S are built once, here, and charged by their range
// counts where they are used; a class is charged by the ranges it reads, the ranges it merges and
// complements, and its 128-entry table.

/** Thrown for a pattern this engine refuses: unsupported, invalid, or too large. */
export class RegexUnsupported {}

type CharTest = (c: number) => boolean;
type Node =
  | { k: 'char'; test: CharTest }
  | { k: 'seq'; items: Node[] }
  | { k: 'alt'; alts: Node[] }
  | { k: 'group'; index: number | null; body: Node }
  /** `groups`: the capture numbers inside the body, [first, last] (empty when first > last). */
  | { k: 'repeat'; body: Node; min: number; max: number; lazy: boolean; groups: [number, number] }
  | { k: 'assert'; kind: '^' | '$' | 'b' | 'B' };

type Range = [number, number];
const DIGIT: Range[] = [[48, 57]];
const WORD: Range[] = [[48, 57], [65, 90], [95, 95], [97, 122]];
// WhiteSpace and LineTerminator of ECMAScript (\s).
const SPACE: Range[] = [
  [9, 13], [32, 32], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff],
];
const MAX_UNIT = 0xffff;
const LINE_END: Range[] = [[10, 10], [13, 13], [0x2028, 0x2029]];

/** `ranges` sorted and merged (overlapping or adjacent ranges joined). */
function merged(ranges: Range[]): Range[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out: Range[] = [];
  for (const [lo, hi] of sorted) {
    const last = out[out.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else out.push([lo, hi]);
  }
  return out;
}

/** The code units 0–0xFFFF not in the sorted, merged `ranges`. */
function complement(ranges: Range[]): Range[] {
  const out: Range[] = [];
  let next = 0;
  for (const [lo, hi] of ranges) {
    if (lo > next) out.push([next, lo - 1]);
    next = hi + 1;
  }
  if (next <= MAX_UNIT) out.push([next, MAX_UNIT]);
  return out;
}

/** Units charged for a set's 128-entry ASCII table, on top of one per range. */
const TABLE_WORK = 128;

/**
 * A test for membership in a set of code units, constant or logarithmic per character whatever
 * the class's width (re-review 2 N1): ASCII through a 128-bit table, the rest by binary search
 * over the bounds of `set`, which is sorted and merged. Building it costs TABLE_WORK + its ranges.
 */
function setTest(set: Range[]): CharTest {
  const ascii = new Uint8Array(128);
  const los: number[] = [];
  const his: number[] = [];
  for (const [lo, hi] of set) {
    for (let c = lo; c <= Math.min(hi, 127); c++) ascii[c] = 1;
    if (hi > 127) {
      los.push(Math.max(lo, 128));
      his.push(hi);
    }
  }
  return (c) => {
    if (c < 128) return ascii[c] === 1;
    let a = 0;
    let z = los.length - 1;
    while (a <= z) {
      const mid = (a + z) >> 1;
      if (c < los[mid]!) z = mid - 1;
      else if (c > his[mid]!) a = mid + 1;
      else return true;
    }
    return false;
  };
}

/** A built set of code units: its sorted, merged ranges and their test. */
type CharSet = { readonly ranges: readonly Range[]; readonly test: CharTest };

function charSet(ranges: Range[]): CharSet {
  const set = merged(ranges);
  return { ranges: set, test: setTest(set) };
}

/** \d \D \w \W \s \S, built once for every pattern. */
const ESCAPES: Readonly<Record<string, CharSet>> = {
  d: charSet(DIGIT),
  D: charSet(complement(merged(DIGIT))),
  w: charSet(WORD),
  W: charSet(complement(merged(WORD))),
  s: charSet(SPACE),
  S: charSet(complement(merged(SPACE))),
};
/** `.`: anything but a line terminator. */
const DOT = charSet(complement(merged(LINE_END)));

const isWord = ESCAPES.w!.test;
const literal = (code: number): Node => ({ k: 'char', test: (x) => x === code });

/** \d \D \w \W \s \S as the set they match; null for any other letter. */
function classEscape(ch: string): CharSet | null {
  return Object.hasOwn(ESCAPES, ch) ? ESCAPES[ch]! : null;
}

const fail = (): never => {
  throw new RegexUnsupported();
};

/** Whether `n` can match the empty string. */
function nullable(n: Node): boolean {
  switch (n.k) {
    case 'char':
      return false;
    case 'seq':
      return n.items.every(nullable);
    case 'alt':
      return n.alts.some(nullable);
    case 'group':
      return nullable(n.body);
    case 'repeat':
      return n.min === 0 || nullable(n.body);
    case 'assert':
      return true;
  }
}

class Parser {
  i = 0;
  groups = 0;
  readonly names = new Map<string, number>();
  /** Whether the pattern has a named group: then `\k` is a back-reference, as in JavaScript. */
  private readonly named: boolean;
  constructor(
    private readonly p: string,
    private readonly maxRepeat: number,
    /** Charged with the units of work building character sets costs. */
    private readonly spend: Charge,
  ) {
    this.named = /\(\?<[^=!]/.test(p);
  }

  private peek(o = 0): string {
    return this.p[this.i + o] ?? '';
  }

  parse(): Node {
    const node = this.alternation();
    if (this.i < this.p.length) fail(); // an unmatched ')'
    return node;
  }

  private alternation(): Node {
    const alts = [this.sequence()];
    while (this.peek() === '|') {
      this.i++;
      alts.push(this.sequence());
    }
    return alts.length === 1 ? alts[0]! : { k: 'alt', alts };
  }

  private sequence(): Node {
    const items: Node[] = [];
    while (this.i < this.p.length && this.peek() !== '|' && this.peek() !== ')') {
      const first = this.groups + 1;
      const atom = this.atom();
      items.push(atom.quantifiable ? this.quantified(atom.node, first) : this.unquantified(atom.node));
    }
    return { k: 'seq', items };
  }

  /** {n}, {n,} or {n,m} here, every digit read, or null (then `{` is a literal, as in JavaScript). */
  private brace(): { min: number; max: number; len: number } | null {
    const m = /^\{(\d+)(?:(,)(\d*))?\}/.exec(this.p.slice(this.i));
    if (!m) return null;
    const min = Number(m[1]);
    const max = m[2] ? (m[3] ? Number(m[3]) : Infinity) : min;
    if (max < min) fail();
    return { min, max, len: m[0].length };
  }

  private atQuantifier(): boolean {
    const c = this.peek();
    return c === '*' || c === '+' || c === '?' || (c === '{' && this.brace() !== null);
  }

  /** An assertion cannot be quantified ("nothing to repeat"). */
  private unquantified(node: Node): Node {
    if (this.atQuantifier()) fail();
    return node;
  }

  private quantified(node: Node, firstGroup: number): Node {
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
    if (this.atQuantifier()) fail(); // nothing to repeat
    if (q.min > this.maxRepeat || (q.max !== Infinity && q.max > this.maxRepeat)) fail();
    if (nullable(node)) fail(); // a body that can match empty
    return { k: 'repeat', body: node, min: q.min, max: q.max, lazy, groups: [firstGroup, this.groups] };
  }

  private atom(): { node: Node; quantifiable: boolean } {
    const c = this.p[this.i++]!;
    switch (c) {
      case '^':
        return { node: { k: 'assert', kind: '^' }, quantifiable: false };
      case '$':
        return { node: { k: 'assert', kind: '$' }, quantifiable: false };
      case '.':
        this.spend(DOT.ranges.length);
        return { node: { k: 'char', test: DOT.test }, quantifiable: true };
      case '[':
        return { node: this.charClass(), quantifiable: true };
      case '(':
        return { node: this.group(), quantifiable: true };
      case '*':
      case '+':
      case '?':
        return fail();
      case '{':
        if (this.brace()) fail();
        return { node: literal(123), quantifiable: true };
      case '\\':
        return this.escape();
      default:
        return { node: literal(c.charCodeAt(0)), quantifiable: true };
    }
  }

  private group(): Node {
    let index: number | null = null;
    if (this.peek() === '?') {
      const kind = this.peek(1);
      if (kind === ':') this.i += 2;
      else if (kind === '<' && this.peek(2) !== '=' && this.peek(2) !== '!') {
        const end = this.p.indexOf('>', this.i);
        const name = end < 0 ? '' : this.p.slice(this.i + 2, end);
        if (!/^[A-Za-z_$][\w$]*$/.test(name) || this.names.has(name)) fail();
        index = ++this.groups;
        this.names.set(name, index);
        this.i = end + 1;
      } else fail(); // lookahead, lookbehind or an unknown group
    } else index = ++this.groups;
    const body = this.alternation();
    if (this.p[this.i++] !== ')') fail();
    return { k: 'group', index, body };
  }

  /** The code of a character escape after `\` + `ch` (already consumed), consuming its digits. */
  private charEscape(ch: string): number {
    const simple: Record<string, number> = { n: 10, r: 13, t: 9, v: 11, f: 12 };
    if (ch in simple) return simple[ch]!;
    if (ch === '0') {
      if (/\d/.test(this.peek())) fail(); // a legacy octal escape
      return 0;
    }
    if (ch === 'x' || ch === 'u') {
      const len = ch === 'x' ? 2 : 4;
      const hex = this.p.slice(this.i, this.i + len);
      if (hex.length === len && /^[0-9A-Fa-f]+$/.test(hex)) {
        this.i += len;
        return parseInt(hex, 16);
      }
      return ch.charCodeAt(0); // Annex B: \x and \u without their digits are the letters
    }
    if (/\d/.test(ch)) fail(); // a back-reference or legacy octal escape
    if (ch === 'k' && this.named) fail(); // a named back-reference
    return ch.charCodeAt(0);
  }

  private escape(): { node: Node; quantifiable: boolean } {
    const ch = this.p[this.i++];
    if (ch === undefined) fail();
    if (ch === 'b' || ch === 'B') return { node: { k: 'assert', kind: ch }, quantifiable: false };
    if (ch === 'c') {
      if (/[A-Za-z]/.test(this.peek())) return { node: literal(this.p.charCodeAt(this.i++) % 32), quantifiable: true };
      // Annex B: `\c` without a letter is a backslash; the `c` is read again as a literal.
      this.i--;
      return { node: literal(92), quantifiable: true };
    }
    const cls = classEscape(ch!);
    if (cls) {
      this.spend(cls.ranges.length);
      return { node: { k: 'char', test: cls.test }, quantifiable: true };
    }
    return { node: literal(this.charEscape(ch!)), quantifiable: true };
  }

  private charClass(): Node {
    const negate = this.peek() === '^';
    if (negate) this.i++;
    const ranges: Range[] = [];
    /** The escapes already in `ranges`: a repeated escape adds nothing to the set. */
    const escapes = new Set<CharSet>();
    /** One class atom: a code, or null for a class escape (\d …), whose code units join `ranges`. */
    const member = (): number | null => {
      const c = this.p[this.i++];
      if (c === undefined) fail();
      if (c !== '\\') return c!.charCodeAt(0);
      const e = this.p[this.i++];
      if (e === undefined) fail();
      const cls = classEscape(e!);
      if (cls) {
        this.spend(cls.ranges.length);
        if (!escapes.has(cls)) {
          escapes.add(cls);
          ranges.push(...cls.ranges);
        }
        return null;
      }
      if (e === 'b') return 8;
      if (e === '-') return 45;
      if (e === 'c') {
        // Annex B: in a class, `\c` also takes a digit or `_`; otherwise it is a backslash.
        if (/[A-Za-z0-9_]/.test(this.peek())) return this.p.charCodeAt(this.i++) % 32;
        this.i--;
        return 92;
      }
      return this.charEscape(e!);
    };
    while (this.peek() !== ']') {
      if (this.i >= this.p.length) fail();
      this.spend(1);
      const lo = member();
      if (this.peek() === '-' && this.peek(1) !== ']' && this.peek(1) !== '') {
        this.i++;
        const hi = member();
        if (lo === null || hi === null) {
          // Annex B: a range with a class escape at either end is its parts and a '-'.
          if (lo !== null) ranges.push([lo, lo]);
          if (hi !== null) ranges.push([hi, hi]);
          ranges.push([45, 45]);
          continue;
        }
        if (hi < lo) fail();
        ranges.push([lo, hi]);
      } else if (lo !== null) ranges.push([lo, lo]);
    }
    this.i++; // ]
    // One merged set, negated here: a test costs the same however many escapes the class holds.
    this.spend(ranges.length);
    let set = merged(ranges);
    if (negate) {
      this.spend(set.length);
      set = complement(set);
    }
    this.spend(TABLE_WORK + set.length);
    return { k: 'char', test: setTest(set) };
  }
}

// --- Program ---------------------------------------------------------------------------------

const CHAR = 0;
const SPLIT = 1; // try x first, then y
const JMP = 2;
const SAVE = 3; // slot x = position
const ASSERT = 4;
const RESET = 5; // clears capture slots x … y - 1
const MATCH = 6;

type Inst = { op: number; x: number; y: number; test: CharTest | null; kind: '^' | '$' | 'b' | 'B' | null };

/** A compiled pattern. `size` is its instruction count (what a cache should weigh it by). */
export type Regex = {
  readonly code: readonly Inst[];
  readonly size: number;
  /** Capture groups, not counting the whole match. */
  readonly groups: number;
  readonly names: ReadonlyMap<string, number>;
  /** Capture slots per thread: start and end of the whole match and of each group. */
  readonly slots: number;
};

/** Called with units of work done (thread steps, copied slots, compiled instructions); it may throw to stop. */
export type Charge = (work: number) => void;

/** Work is reported in chunks of this size, so a caller's limit is passed by at most one chunk. */
const CHUNK = 256;

export type RegexLimits = { maxProgram: number; maxRepeat: number };

/**
 * Compiles `pattern`, charging the character sets it builds as it parses and one unit per
 * instruction as it is emitted. Throws
 * RegexUnsupported (see the file comment).
 */
export function compileRegex(pattern: string, limits: RegexLimits, charge: Charge): Regex {
  let work = 0;
  const spend = (units: number): void => {
    work += units;
    if (work >= CHUNK) {
      charge(work);
      work = 0;
    }
  };
  const parser = new Parser(pattern, limits.maxRepeat, spend);
  const tree = parser.parse();
  const code: Inst[] = [];
  const emit = (op: number, x = 0, y = 0, test: CharTest | null = null, kind: Inst['kind'] = null): Inst => {
    if (code.length >= limits.maxProgram) fail();
    spend(1);
    const inst: Inst = { op, x, y, test, kind };
    code.push(inst);
    return inst;
  };
  const go = (n: Node): void => {
    switch (n.k) {
      case 'char':
        emit(CHAR, 0, 0, n.test);
        return;
      case 'seq':
        n.items.forEach(go);
        return;
      case 'alt': {
        const jumps: Inst[] = [];
        n.alts.forEach((alt, i) => {
          if (i === n.alts.length - 1) return go(alt);
          const split = emit(SPLIT);
          split.x = code.length;
          go(alt);
          jumps.push(emit(JMP));
          split.y = code.length;
        });
        for (const j of jumps) j.x = code.length;
        return;
      }
      case 'group':
        if (n.index !== null) emit(SAVE, n.index * 2);
        go(n.body);
        if (n.index !== null) emit(SAVE, n.index * 2 + 1);
        return;
      case 'repeat': {
        // The body cannot match empty (the parser refuses it), so every iteration moves on.
        const [first, last] = n.groups;
        const iteration = () => {
          if (first <= last) emit(RESET, first * 2, (last + 1) * 2);
          go(n.body);
        };
        for (let i = 0; i < n.min; i++) iteration();
        if (n.max === Infinity) {
          const loop = code.length;
          const split = emit(SPLIT);
          const body = code.length;
          iteration();
          emit(JMP, loop);
          [split.x, split.y] = n.lazy ? [code.length, body] : [body, code.length];
        } else {
          const splits: Inst[] = [];
          for (let i = n.min; i < n.max; i++) {
            const split = emit(SPLIT);
            splits.push(split);
            split.x = code.length;
            iteration();
          }
          for (const sp of splits) {
            const body = sp.x;
            [sp.x, sp.y] = n.lazy ? [code.length, body] : [body, code.length];
          }
        }
        return;
      }
      case 'assert':
        emit(ASSERT, 0, 0, null, n.kind);
        return;
    }
  };
  emit(SAVE, 0);
  go(tree);
  emit(SAVE, 1);
  emit(MATCH);
  charge(work);
  return { code, size: code.length, groups: parser.groups, names: parser.names, slots: (parser.groups + 1) * 2 };
}

// --- Running ---------------------------------------------------------------------------------

export type Match = { start: number; end: number; caps: readonly number[] };

type Thread = { pc: number; caps: number[] };

/**
 * Searches of one pattern over one text. Its arrays are allocated once (charged by program
 * size) and reused by every search; each search charges a fixed setup, every thread step and
 * every copied capture slot, in chunks, as the work happens.
 */
export class Searcher {
  private readonly seen: Int32Array;
  private generation = 0;
  private work = 0;
  private readonly stack: Thread[] = [];

  constructor(
    private readonly re: Regex,
    private readonly s: string,
    private readonly charge: Charge,
  ) {
    this.seen = new Int32Array(re.code.length).fill(-1);
    charge(re.code.length);
  }

  private spend(units: number): void {
    this.work += units;
    if (this.work >= CHUNK) {
      this.charge(this.work);
      this.work = 0;
    }
  }

  /** Follows the empty steps from `pc` at `pos`, adding threads at CHAR and MATCH in priority order. */
  private add(list: Thread[], pc0: number, pos: number, caps0: number[]): void {
    const { code } = this.re;
    const { s, seen, stack } = this;
    const slots = this.re.slots;
    stack.push({ pc: pc0, caps: caps0 });
    while (stack.length) {
      const { pc, caps } = stack.pop()!;
      this.spend(1);
      if (seen[pc] === this.generation) continue;
      seen[pc] = this.generation;
      const inst = code[pc]!;
      switch (inst.op) {
        case JMP:
          stack.push({ pc: inst.x, caps });
          break;
        case SPLIT:
          stack.push({ pc: inst.y, caps }, { pc: inst.x, caps });
          break;
        case SAVE: {
          this.spend(slots);
          const c = caps.slice();
          c[inst.x] = pos;
          stack.push({ pc: pc + 1, caps: c });
          break;
        }
        case RESET: {
          this.spend(slots);
          const c = caps.slice();
          c.fill(-1, inst.x, inst.y);
          stack.push({ pc: pc + 1, caps: c });
          break;
        }
        case ASSERT: {
          const k = inst.kind;
          let holds: boolean;
          if (k === '^') holds = pos === 0;
          else if (k === '$') holds = pos === s.length;
          else holds = ((pos > 0 && isWord(s.charCodeAt(pos - 1))) !== (pos < s.length && isWord(s.charCodeAt(pos)))) === (k === 'b');
          if (holds) stack.push({ pc: pc + 1, caps });
          break;
        }
        default: // CHAR, MATCH
          list.push({ pc, caps });
      }
    }
  }

  /** The leftmost-first match at or after `from`, or null: O((text − from) × program) work. */
  search(from: number): Match | null {
    const { code, slots } = this.re;
    const { s } = this;
    this.spend(8 + slots);
    const fresh = () => new Array<number>(slots).fill(-1);
    let clist: Thread[] = [];
    let matched: number[] | null = null;
    this.generation++;
    this.add(clist, 0, from, fresh());
    for (let pos = from; ; pos++) {
      this.generation++;
      const nlist: Thread[] = [];
      const c = pos < s.length ? s.charCodeAt(pos) : -1;
      for (const t of clist) {
        const inst = code[t.pc]!;
        this.spend(1);
        if (inst.op === MATCH) {
          matched = t.caps;
          break; // lower-priority threads lose to this match
        }
        if (c >= 0 && inst.test!(c)) this.add(nlist, t.pc + 1, pos + 1, t.caps);
      }
      if (pos >= s.length) break;
      // No match yet: a match may also start at the next position, with the lowest priority.
      if (!matched) this.add(nlist, 0, pos + 1, fresh());
      else if (!nlist.length) break;
      clist = nlist;
    }
    this.charge(this.work);
    this.work = 0;
    return matched ? { start: matched[0]!, end: matched[1]!, caps: matched } : null;
  }

  /** Every match from the start, as `String.prototype.match` with the g flag finds them. */
  *all(): Generator<Match> {
    let from = 0;
    while (from <= this.s.length) {
      const m = this.search(from);
      if (!m) return;
      yield m;
      from = m.end > m.start ? m.end : m.end + 1;
    }
  }
}

// --- Replacement -----------------------------------------------------------------------------

/** A replacement text, parsed once per call: literal text, a group (0 = the whole match), or the text before or after the match. */
export type Piece = { lit: string } | { group: number } | { side: 'before' | 'after' };

/** JavaScript's replacement patterns ($$, $&, $`, $', $1–$99, $<name>) parsed into pieces. */
export function parseReplacement(by: string, re: Regex): Piece[] {
  const out: Piece[] = [];
  let lit = '';
  const piece = (p: Piece | null) => {
    if (lit) out.push({ lit });
    lit = '';
    if (p) out.push(p);
  };
  for (let i = 0; i < by.length; i++) {
    const c = by[i]!;
    const next = by[i + 1] ?? '';
    if (c !== '$' || next === '') {
      lit += c;
    } else if (next === '$') {
      lit += '$';
      i++;
    } else if (next === '&') {
      piece({ group: 0 });
      i++;
    } else if (next === '`' || next === "'") {
      piece({ side: next === '`' ? 'before' : 'after' });
      i++;
    } else if (next >= '0' && next <= '9') {
      const second = by[i + 2] ?? '';
      const k2 = second >= '0' && second <= '9' ? Number(next + second) : 0;
      const k1 = Number(next);
      if (k2 >= 1 && k2 <= re.groups) {
        piece({ group: k2 });
        i += 2;
      } else if (k1 >= 1 && k1 <= re.groups) {
        piece({ group: k1 });
        i++;
      } else lit += '$';
    } else if (next === '<' && re.names.size && by.indexOf('>', i + 2) >= 0) {
      const end = by.indexOf('>', i + 2);
      const k = re.names.get(by.slice(i + 2, end));
      piece(k === undefined ? null : { group: k }); // an unknown name is empty
      i = end;
    } else lit += '$';
  }
  piece(null);
  return out;
}

function pieceSpan(p: Piece, s: string, m: Match): [number, number] | null {
  if ('lit' in p) return null;
  if ('side' in p) return p.side === 'before' ? [0, m.start] : [m.end, s.length];
  const a = m.caps[p.group * 2]!;
  const b = m.caps[p.group * 2 + 1]!;
  return a < 0 || b < 0 ? null : [a, b];
}

/** The length of the replacement of match `m`, without building it. */
export function replacementLength(pieces: readonly Piece[], s: string, m: Match): number {
  let n = 0;
  for (const p of pieces) {
    if ('lit' in p) n += p.lit.length;
    else {
      const span = pieceSpan(p, s, m);
      if (span) n += span[1] - span[0];
    }
  }
  return n;
}

/** The replacement of match `m`. */
export function expandReplacement(pieces: readonly Piece[], s: string, m: Match): string {
  let out = '';
  for (const p of pieces) {
    if ('lit' in p) out += p.lit;
    else {
      const span = pieceSpan(p, s, m);
      if (span) out += s.slice(span[0], span[1]);
    }
  }
  return out;
}
