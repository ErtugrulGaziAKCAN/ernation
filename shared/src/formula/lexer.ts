// Formula text → tokens with character offsets. Whitespace (spaces, tabs, newlines) and
// `/* … */` comments are skipped. Hand-written: no regex over the whole text, no eval.

export type Token =
  | { k: 'num'; v: number; start: number; end: number }
  | { k: 'str'; v: string; start: number; end: number }
  | { k: 'ident'; v: string; start: number; end: number }
  | { k: 'op'; v: string; start: number; end: number }
  | { k: 'eof'; start: number; end: number };

/** A lexing or parsing failure at a character offset. */
export class SyntaxFail {
  constructor(readonly at: number) {}
}

// Longest first, so `<=` wins over `<`.
const OPS = ['==', '!=', '<=', '>=', '&&', '||', '+', '-', '*', '/', '%', '^', '<', '>', '!', '?', ':', '(', ')', '[', ']', ',', '.'];
const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', n: '\n', t: '\t' };

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
const isIdentStart = (c: string | undefined) => c !== undefined && (c === '_' || /\p{L}/u.test(c));
const isIdentPart = (c: string | undefined) => isIdentStart(c) || isDigit(c);
const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === ' ';

export function lex(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      if (close < 0) throw new SyntaxFail(i);
      i = close + 2;
      continue;
    }
    const start = i;
    if (isDigit(c)) {
      while (isDigit(src[i])) i++;
      if (src[i] === '.' && isDigit(src[i + 1])) {
        i++;
        while (isDigit(src[i])) i++;
      }
      if ((src[i] === 'e' || src[i] === 'E') && (isDigit(src[i + 1]) || ((src[i + 1] === '+' || src[i + 1] === '-') && isDigit(src[i + 2])))) {
        i += 2;
        while (isDigit(src[i])) i++;
      }
      out.push({ k: 'num', v: Number(src.slice(start, i)), start, end: i });
      continue;
    }
    if (c === '"') {
      let v = '';
      i++;
      for (;;) {
        const ch = src[i];
        if (ch === undefined) throw new SyntaxFail(start);
        if (ch === '"') break;
        if (ch === '\\') {
          const next = src[i + 1];
          if (next === undefined) throw new SyntaxFail(start);
          // An unknown escape keeps its backslash (`"\d"` is a regex class, as Notion keeps it).
          v += ESCAPES[next] ?? `\\${next}`;
          i += 2;
          continue;
        }
        v += ch;
        i++;
      }
      i++;
      out.push({ k: 'str', v, start, end: i });
      continue;
    }
    if (isIdentStart(c)) {
      while (isIdentPart(src[i])) i++;
      out.push({ k: 'ident', v: src.slice(start, i), start, end: i });
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new SyntaxFail(i);
    i += op.length;
    out.push({ k: 'op', v: op, start, end: i });
  }
  out.push({ k: 'eof', start: src.length, end: src.length });
  return out;
}
