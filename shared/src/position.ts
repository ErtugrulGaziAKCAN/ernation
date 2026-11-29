// Fractional order keys (spec §4 `position`): strings that sort by plain
// code-unit comparison, the same as SQLite's BINARY collation, so siblings are
// read with `ORDER BY position`. A new key is always found between two others
// without renumbering. The scheme is David Greenspan's "fractional indexing"
// (also used by Figma and Notion-like editors), with base-62 digits:
//   key      = integer part + fraction
//   integer  = a head letter giving its length (a..z: 2..27 characters,
//              Z..A: 2..27 for the negative side) and that many - 1 digits
//   fraction = digits, never ending in the lowest digit, so there is always
//              room below it.
// Appending at the end only bumps the integer part, so keys stay short.

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const ZERO = DIGITS[0]!;
const LAST = DIGITS[DIGITS.length - 1]!;
/** The smallest integer part; no key is below it. */
const SMALLEST = 'A' + ZERO.repeat(26);

const isDigits = (s: string) => [...s].every((ch) => DIGITS.includes(ch));

function integerLength(head: string | undefined): number {
  if (head && head >= 'a' && head <= 'z') return head.charCodeAt(0) - 97 + 2;
  if (head && head >= 'A' && head <= 'Z') return 90 - head.charCodeAt(0) + 2;
  throw new Error(`Geçersiz sıra anahtarı başı: ${head}`);
}

function integerPart(key: string): string {
  const n = integerLength(key[0]);
  if (n > key.length) throw new Error(`Geçersiz sıra anahtarı: ${key}`);
  return key.slice(0, n);
}

function validate(key: string) {
  if (key === SMALLEST) throw new Error(`Geçersiz sıra anahtarı: ${key}`);
  const i = integerPart(key);
  const f = key.slice(i.length);
  if (!isDigits(key.slice(1)) || f.endsWith(ZERO)) throw new Error(`Geçersiz sıra anahtarı: ${key}`);
}

/** The longest key stored; a write that would need a longer one is refused (400), never dropped. */
export const MAX_POSITION_KEY = 1024;

/** True when `key` is a well-formed order key of at most MAX_POSITION_KEY characters. */
export function isPositionKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_POSITION_KEY) return false;
  try {
    validate(key);
    return true;
  } catch {
    return false;
  }
}

/** A fraction strictly between fractions `a` and `b` (`b` null: no upper bound). */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while ((a[n] ?? ZERO) === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const da = a ? DIGITS.indexOf(a[0]!) : 0;
  const db = b !== null ? DIGITS.indexOf(b[0]!) : DIGITS.length;
  if (db - da > 1) return DIGITS[Math.round((da + db) / 2)]!;
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[da]! + midpoint(a.slice(1), null);
}

function increment(x: string): string | null {
  const head = x[0]!;
  const digs = [...x.slice(1)];
  let carry = true;
  for (let i = digs.length - 1; carry && i >= 0; i--) {
    const d = DIGITS.indexOf(digs[i]!) + 1;
    if (d === DIGITS.length) digs[i] = ZERO;
    else {
      digs[i] = DIGITS[d]!;
      carry = false;
    }
  }
  if (!carry) return head + digs.join('');
  if (head === 'Z') return 'a' + ZERO;
  if (head === 'z') return null;
  const h = String.fromCharCode(head.charCodeAt(0) + 1);
  if (h > 'a') digs.push(ZERO);
  else digs.pop();
  return h + digs.join('');
}

function decrement(x: string): string | null {
  const head = x[0]!;
  const digs = [...x.slice(1)];
  let borrow = true;
  for (let i = digs.length - 1; borrow && i >= 0; i--) {
    const d = DIGITS.indexOf(digs[i]!) - 1;
    if (d === -1) digs[i] = LAST;
    else {
      digs[i] = DIGITS[d]!;
      borrow = false;
    }
  }
  if (!borrow) return head + digs.join('');
  if (head === 'a') return 'Z' + LAST;
  if (head === 'A') return null;
  const h = String.fromCharCode(head.charCodeAt(0) - 1);
  if (h < 'Z') digs.push(LAST);
  else digs.pop();
  return h + digs.join('');
}

/**
 * A key strictly between `a` and `b`; null means "no bound" on that side
 * (`between(null, null)` is the first key of an empty list). Throws when a
 * key is malformed or `a >= b`.
 */
export function between(a: string | null, b: string | null): string {
  if (a !== null) validate(a);
  if (b !== null) validate(b);
  if (a !== null && b !== null && a >= b) throw new Error(`${a} >= ${b}`);
  if (a === null) {
    if (b === null) return 'a' + ZERO;
    const ib = integerPart(b);
    const fb = b.slice(ib.length);
    if (ib === SMALLEST) return ib + midpoint('', fb);
    if (ib < b) return ib;
    const d = decrement(ib);
    if (d === null) throw new Error('Sıra anahtarı daha küçültülemez.');
    return d;
  }
  const ia = integerPart(a);
  const fa = a.slice(ia.length);
  if (b === null) {
    const i = increment(ia);
    return i === null ? ia + midpoint(fa, null) : i;
  }
  const ib = integerPart(b);
  const fb = b.slice(ib.length);
  if (ia === ib) return ia + midpoint(fa, fb);
  const i = increment(ia);
  if (i === null) throw new Error('Sıra anahtarı daha büyütülemez.');
  return i < b ? i : ia + midpoint(fa, null);
}

const SUFFIX = 4;

function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(SUFFIX));
  let s = '';
  // The last digit is never the lowest one; 62 does not divide 256 evenly, the tiny bias does not matter here.
  bytes.forEach((v, i) => (s += i === SUFFIX - 1 ? DIGITS[1 + (v % (DIGITS.length - 1))] : DIGITS[v % DIGITS.length]));
  return s;
}

/**
 * Like `between`, with random digits appended, so two writers that read the
 * same neighbours at the same time (two concurrent creates after one page)
 * still get distinct keys.
 */
export function betweenRandom(a: string | null, b: string | null): string {
  let k = between(a, b);
  for (let i = 0; i < 64; i++) {
    const candidate = k + randomSuffix();
    if (b === null || candidate < b) return candidate;
    // k is a prefix of b: step closer to b until it no longer is.
    k = between(k, b);
  }
  return k;
}
