import { registerFormulaFunctions, type FnSpec } from '@ernation/shared';

// The formula editor's text model (Plan 4 Task 11, parity §2.13): the editor is a <textarea> with
// a mirrored overlay under it that draws the same text, `prop("…")` as a name chip ("alanlar ad
// çipi olarak görünür"), strings and comments in their own colour. The overlay holds the source
// character for character, so the caret and the drawn text never drift apart. Hand-written
// scanning (no eval, no regex over the whole text), as the shared lexer.

export type OverlayKind = 'plain' | 'prop' | 'string' | 'comment' | 'error';
export type OverlayToken = { text: string; kind: OverlayKind; name?: string };

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
const isIdentStart = (c: string | undefined) => c !== undefined && (c === '_' || /\p{L}/u.test(c));
const isIdentPart = (c: string | undefined) => isIdentStart(c) || isDigit(c);
const isSpace = (c: string | undefined) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ' ';
const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', n: '\n', t: '\t' };

/** The end of the string literal opening at `i` (past its closing quote), whether it closed, and its value. */
function stringAt(src: string, i: number): { end: number; closed: boolean; value: string } {
  let value = '';
  let j = i + 1;
  while (j < src.length) {
    const c = src[j]!;
    if (c === '"') return { end: j + 1, closed: true, value };
    if (c === '\\') {
      const next = src[j + 1];
      if (next === undefined) break;
      value += ESCAPES[next] ?? `\\${next}`;
      j += 2;
      continue;
    }
    value += c;
    j++;
  }
  return { end: src.length, closed: false, value };
}

/** `prop("name")` starting at `i` (after the word `prop`, at `j`): its end and the name, or null. */
function propCallAt(src: string, j: number): { end: number; name: string } | null {
  let k = j;
  while (isSpace(src[k])) k++;
  if (src[k] !== '(') return null;
  k++;
  while (isSpace(src[k])) k++;
  if (src[k] !== '"') return null;
  const s = stringAt(src, k);
  if (!s.closed) return null;
  k = s.end;
  while (isSpace(src[k])) k++;
  if (src[k] !== ')') return null;
  return { end: k + 1, name: s.value };
}

type Scanned = OverlayToken & { start: number; end: number; closed: boolean };

function scan(src: string, names: ReadonlySet<string>, related: ReadonlySet<string> = names): Scanned[] {
  const out: Scanned[] = [];
  let plainStart = -1;
  const flush = (at: number) => {
    if (plainStart >= 0 && at > plainStart) out.push({ text: src.slice(plainStart, at), kind: 'plain', start: plainStart, end: at, closed: true });
    plainStart = -1;
  };
  const push = (start: number, end: number, kind: OverlayKind, closed: boolean, name?: string) => {
    flush(start);
    out.push({ text: src.slice(start, end), kind, start, end, closed, ...(name !== undefined ? { name } : {}) });
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close < 0 ? src.length : close + 2;
      push(i, end, 'comment', close >= 0);
      i = end;
      continue;
    }
    if (c === '"') {
      const s = stringAt(src, i);
      push(i, s.end, 'string', s.closed);
      i = s.end;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i;
      while (isIdentPart(src[j])) j++;
      const call = src.slice(i, j) === 'prop' ? propCallAt(src, j) : null;
      if (call) {
        // `x.prop("…")` reads a page of any related database; a bare `prop("…")` this row.
        let k = i - 1;
        while (k >= 0 && isSpace(src[k])) k--;
        const known = src[k] === '.' ? related : names;
        push(i, call.end, known.has(call.name) ? 'prop' : 'error', true, call.name);
        i = call.end;
        continue;
      }
      if (plainStart < 0) plainStart = i;
      i = j;
      continue;
    }
    if (plainStart < 0) plainStart = i;
    i++;
  }
  flush(src.length);
  return out;
}

/**
 * The overlay's runs of `src`: `prop("…")` naming one of `names` (this database's properties) as a
 * chip ('prop'), naming none as 'error', string literals, comments, and the rest as 'plain'. A dot
 * call (`current.prop("…")`) is checked against `related` (every readable database's names; by
 * default `names`). Their texts joined are `src`.
 */
export function tokensForOverlay(src: string, names: ReadonlySet<string>, related: ReadonlySet<string> = names): OverlayToken[] {
  return scan(src, names, related).map(({ text, kind, name }) => (name !== undefined ? { text, kind, name } : { text, kind }));
}

/** The name being typed just before `caret` (for completion); empty inside a string or a comment. */
export function wordAt(src: string, caret: number): { start: number; word: string } {
  for (const t of scan(src, new Set())) {
    if ((t.kind === 'string' || t.kind === 'comment') && t.start < caret && (caret < t.end || (caret === t.end && !t.closed))) return { start: caret, word: '' };
  }
  let j = caret;
  while (j > 0 && isIdentPart(src[j - 1])) j--;
  while (j < caret && isDigit(src[j])) j++;
  return { start: j, word: src.slice(j, caret) };
}

// ---- the function list ----------------------------------------------------------------------

/** Names the type checker handles itself (lazy branches, bindings, property reads): not in the registry. */
export const SPECIAL_FORMS = ['prop', 'if', 'ifs', 'and', 'or', 'let', 'lets'] as const;

/** The families of the "Fonksiyonlar" list (parity §2.13), in Notion's order. */
export const FUNCTION_GROUPS = {
  logic: ['prop', 'if', 'ifs', 'and', 'or', 'not', 'empty', 'equal', 'unequal', 'larger', 'largerEq', 'smaller', 'smallerEq', 'let', 'lets'],
  number: [
    'add', 'subtract', 'multiply', 'divide', 'mod', 'pow', 'unaryMinus', 'unaryPlus', 'round', 'ceil', 'floor', 'abs', 'sign', 'sqrt', 'cbrt',
    'exp', 'ln', 'log10', 'log2', 'pi', 'e', 'min', 'max', 'sum', 'mean', 'median', 'formatNumber',
  ],
  text: ['length', 'substring', 'contains', 'replace', 'replaceAll', 'test', 'match', 'lower', 'upper', 'repeat', 'trim', 'split', 'format', 'join', 'toNumber'],
  style: ['style', 'unstyle', 'link'],
  date: [
    'now', 'today', 'parseDate', 'timestamp', 'fromTimestamp', 'minute', 'hour', 'day', 'date', 'week', 'month', 'year', 'dateAdd', 'dateSubtract',
    'dateBetween', 'dateRange', 'dateStart', 'dateEnd', 'formatDate',
  ],
  list: ['at', 'first', 'last', 'slice', 'concat', 'flat', 'sort', 'reverse', 'unique', 'includes', 'find', 'findIndex', 'filter', 'some', 'every', 'map'],
  people: ['name', 'email', 'id'],
} as const satisfies Record<string, readonly string[]>;
export type FunctionGroup = keyof typeof FUNCTION_GROUPS;
export type FunctionName = (typeof FUNCTION_GROUPS)[FunctionGroup][number];

let registered: string[] | null = null;
/** The registry's function names (the shared library and the built-in `map`), read by registering into a recorder. */
export function registeredFunctions(): string[] {
  if (!registered) {
    const names: string[] = ['map'];
    registerFormulaFunctions({ register: (name: string, _spec: FnSpec) => void names.push(name), get: () => undefined });
    registered = names;
  }
  return registered;
}
