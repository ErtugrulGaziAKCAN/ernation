// ErNation markdown, inline level: escaping, tags and the inline tokenizer.
//   **b** *i* ~~s~~ (~s~ read too) `c` <u>u</u> <span color="red" bg="blue">x</span>
//   [text](href) $latex$ <mention-user id="…">Name</mention-user> <mention-page id="…">Title</mention-page>
//   <mention-date start="2026-11-30"/> <br>
//   <hidden-page>Erişilemeyen sayfa</hidden-page>: a reference the reader cannot see (Plan 7 Task 4,
//   P7-R12/F5, P7-R52), read back as a mention with id HIDDEN_REF; only a writer that holds the
//   stored reference (shared/src/blocks/markdown-edit.ts) turns it back into what it stands for.
// The tokenizer yields BlockNote's normal form: equal adjacent runs merge, a line break joins the run before it.
// Input is untrusted (AIs, imports) and up to MAX_MARKDOWN_CHARS long, so every search for a closing
// delimiter goes through `Scan`, which answers it from tables built once per string: linear time.
import { sameStyles } from './pm';
import type { InlineContent, Link, Mention, StyledText, Styles } from './types';

// ---------- scanning ----------

const PUNCT = /[!-/:-@[-`{-~]/;
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

function firstAtOrAfter(list: number[], from: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]! < from) lo = mid + 1;
    else hi = mid;
  }
  return lo < list.length ? list[lo]! : -1;
}

/** Linear-time lookups over one string: escapes, code spans, bracket and paren pairs, next positions. */
export class Scan {
  readonly n: number;
  /** esc[i] = 1 when s[i] is escaped by the backslash before it. */
  readonly esc: Uint8Array;
  private tables = new Map<string, Int32Array>();
  private runs?: Map<number, number[]>;
  private brackets?: Int32Array;
  private parens?: Int32Array;
  private found = new Map<string, number[]>();

  constructor(readonly s: string) {
    const n = (this.n = s.length);
    this.esc = new Uint8Array(n + 1);
    for (let i = 0; i + 1 < n; i++) if (s[i] === '\\' && !this.esc[i] && PUNCT.test(s[i + 1]!)) this.esc[i + 1] = 1;
  }

  /** The first index ≥ from where `pred` holds, or -1 (one table per key). */
  next(key: string, pred: (i: number) => boolean, from: number): number {
    if (from >= this.n) return -1;
    let t = this.tables.get(key);
    if (!t) {
      t = new Int32Array(this.n + 1);
      t[this.n] = -1;
      for (let i = this.n - 1; i >= 0; i--) t[i] = pred(i) ? i : t[i + 1]!;
      this.tables.set(key, t);
    }
    return t[from]!;
  }

  nextUnescaped(ch: string, from: number): number {
    return this.next(`u${ch}`, (i) => this.s[i] === ch && !this.esc[i], from);
  }

  /** The first occurrence of `sub` at or after `from`, or -1. */
  indexOf(sub: string, from: number): number {
    let list = this.found.get(sub);
    if (!list) {
      list = [];
      for (let i = this.s.indexOf(sub); i >= 0; i = this.s.indexOf(sub, i + 1)) list.push(i);
      this.found.set(sub, list);
    }
    return firstAtOrAfter(list, from);
  }

  /** The length of the backtick run starting at i. */
  runLength(i: number): number {
    let j = i;
    while (this.s[j] === '`') j++;
    return j - i;
  }

  /** The start of the next whole backtick run of exactly `len` at or after `from` (a code span closer), or -1. */
  codeClose(from: number, len: number): number {
    if (!this.runs) {
      this.runs = new Map();
      for (let i = 0; i < this.n; i++) {
        if (this.s[i] !== '`') continue;
        const len = this.runLength(i);
        const list = this.runs.get(len) ?? [];
        list.push(i);
        this.runs.set(len, list);
        i += len - 1;
      }
    }
    const list = this.runs.get(len);
    return list ? firstAtOrAfter(list, from) : -1;
  }

  /** The `]` that closes the `[` at i (escapes and code spans skipped), or -1. */
  bracketClose(i: number): number {
    if (!this.brackets) {
      const b = new Int32Array(this.n).fill(-1);
      const stack: number[] = [];
      for (let k = 0; k < this.n; k++) {
        if (this.esc[k]) continue;
        const c = this.s[k];
        if (c === '`') {
          const len = this.runLength(k);
          const close = this.codeClose(k + len, len);
          k = close >= 0 ? close + len - 1 : k + len - 1;
        } else if (c === '[') stack.push(k);
        else if (c === ']' && stack.length > 0) b[stack.pop()!] = k;
      }
      this.brackets = b;
    }
    return this.brackets[i] ?? -1;
  }

  /** The `)` that closes the `(` at i (escapes skipped), or -1. */
  parenClose(i: number): number {
    if (!this.parens) {
      const p = new Int32Array(this.n).fill(-1);
      const stack: number[] = [];
      for (let k = 0; k < this.n; k++) {
        if (this.esc[k]) continue;
        if (this.s[k] === '(') stack.push(k);
        else if (this.s[k] === ')' && stack.length > 0) p[stack.pop()!] = k;
      }
      this.parens = p;
    }
    return this.parens[i] ?? -1;
  }
}

const recent: Scan[] = [];
/** A Scan of `s`, shared by the few strings in use at once (a line, a link text). */
export function scanOf(s: string): Scan {
  const hit = recent.find((x) => x.s === s);
  if (hit) return hit;
  const scan = new Scan(s);
  recent.unshift(scan);
  if (recent.length > 4) recent.pop();
  return scan;
}

/** Positions of each `sub` that is outside code spans and not escaped, in order (one pass). */
export function closersOutsideCode(s: string, subs: string[]): { pos: number; sub: string }[] {
  const scan = scanOf(s);
  const out: { pos: number; sub: string }[] = [];
  for (let i = 0; i < s.length; i++) {
    if (scan.esc[i]) continue;
    if (s[i] === '`') {
      const len = scan.runLength(i);
      const close = scan.codeClose(i + len, len);
      i = close >= 0 ? close + len - 1 : i + len - 1;
      continue;
    }
    if (s[i] === '<') for (const sub of subs) if (s.startsWith(sub, i)) out.push({ pos: i, sub });
  }
  return out;
}

// ---------- escaping ----------

const ENTITY = /&(#\d{1,8}|#x[0-9a-f]{1,8}|[a-z][a-z0-9]{0,31});/iy;
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function entityAt(s: string, i: number): RegExpExecArray | null {
  ENTITY.lastIndex = i;
  return ENTITY.exec(s);
}

/**
 * Backslash-escapes markdown-special characters (and `|` inside GFM table cells). U+0000 is
 * written as `&#0;`: SQLite's length() and substr() stop at a NUL, so the D1 markdown copy
 * (read in parts by MCP fetch) must never hold one.
 */
export function escapeText(s: string, pipe = false): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\u0000') out += NUL_REF;
    else if ('\\*_~`[]<>$#{'.includes(c) || (pipe && c === '|')) out += '\\' + c;
    else if (c === '&' && entityAt(s, i)) out += '\\&';
    else out += c;
  }
  return out;
}

/** escapeText for a label inside a tag: line breaks become character references. */
export function escapeLabel(s: string): string {
  return escapeText(s).replace(/\r/g, '&#13;').replace(/\n/g, '&#10;');
}

/** Leading and trailing spaces and tabs as character references, so a line keeps them. */
export function keepEdgeSpace(s: string): string {
  let a = 0;
  while (a < s.length && (s[a] === ' ' || s[a] === '\t')) a++;
  if (a === s.length) return [...s].map(ref).join('');
  let b = s.length;
  while (b > a && (s[b - 1] === ' ' || s[b - 1] === '\t')) b--;
  return [...s.slice(0, a)].map(ref).join('') + s.slice(a, b) + [...s.slice(b)].map(ref).join('');
}
const ref = (c: string) => (c === '\t' ? '&#9;' : '&#32;');

/** U+0000 in ErNation markdown (read back as U+0000, unlike HTML, which reads it as U+FFFD). */
export const NUL_REF = '&#0;';

export function decodeEntity(name: string): string | null {
  if (name[0] === '#') {
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    if (code === 0) return '\u0000';
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '�';
  }
  return NAMED[name.toLowerCase()] ?? null;
}

/** Removes backslash escapes and decodes character references (labels, link targets, attributes). */
export function unescapeText(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\' && i + 1 < s.length && PUNCT.test(s[i + 1]!)) {
      out += s[++i];
      continue;
    }
    if (c === '&') {
      const m = entityAt(s, i);
      const v = m ? decodeEntity(m[1]!) : null;
      if (m && v !== null) {
        out += v;
        i += m[0].length - 1;
        continue;
      }
    }
    out += c;
  }
  return out;
}

export function escAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/\u0000/g, NUL_REF).replace(/"/g, '&quot;').replace(/`/g, '&#96;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;');
}

/** ` k="v"` for each defined value. */
export function attrs(pairs: [string, string | undefined][]): string {
  return pairs
    .filter((p): p is [string, string] => p[1] !== undefined)
    .map(([k, v]) => ` ${k}="${escAttr(v)}"`)
    .join('');
}

/** Inline equations keep line breaks and `&` as references: `&#10;`, `&#13;`, `&amp;`. */
const encodeLatex = (l: string) => l.replace(/&(?=#10;|#13;|amp;)/g, '&amp;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;');
const decodeLatex = (l: string) => l.replace(/&(#10|#13|amp);/g, (_, e: string) => (e === '#10' ? '\n' : e === '#13' ? '\r' : '&'));

export type Tag = { name: string; attrs: Record<string, string>; end: number; selfClosing: boolean };

const TAG_NAME = /[a-zA-Z][\w-]*/y;
const UNQUOTED = /[^\s"'=<>`]+/y;

/** Parses `<name a="v" b='v' c=v flag>` or `<name …/>` at `pos`. */
export function parseTag(s: string, pos: number): Tag | null {
  if (s[pos] !== '<') return null;
  TAG_NAME.lastIndex = pos + 1;
  const h = TAG_NAME.exec(s);
  if (!h) return null;
  const name = h[0].toLowerCase();
  const out: Record<string, string> = {};
  let at = TAG_NAME.lastIndex;
  const ws = (k: number) => {
    while (k < s.length && /\s/.test(s[k]!)) k++;
    return k;
  };
  for (;;) {
    let k = ws(at);
    if (s[k] === '>') return { name, attrs: out, end: k + 1, selfClosing: false };
    if (s[k] === '/' && s[k + 1] === '>') return { name, attrs: out, end: k + 2, selfClosing: true };
    if (k === at) return null;
    TAG_NAME.lastIndex = k;
    const a = TAG_NAME.exec(s);
    if (!a) return null;
    k = TAG_NAME.lastIndex;
    let value = '';
    const eq = ws(k);
    if (s[eq] === '=') {
      const v = ws(eq + 1);
      const q = s[v];
      if (q === '"' || q === "'") {
        const close = scanOf(s).indexOf(q, v + 1);
        if (close < 0) return null;
        value = s.slice(v + 1, close);
        k = close + 1;
      } else {
        UNQUOTED.lastIndex = v;
        const u = UNQUOTED.exec(s);
        if (!u) return null;
        value = u[0];
        k = UNQUOTED.lastIndex;
      }
    }
    out[a[0].toLowerCase()] = unescapeText(value);
    at = k;
  }
}

// ---------- writing ----------

function codeSpan(seg: string, pipe: boolean): string {
  const runs = new Set((seg.match(/`+/g) ?? []).map((r) => r.length));
  let n = 1;
  while (runs.has(n)) n++;
  const fence = '`'.repeat(n);
  const pad = seg.startsWith('`') || seg.endsWith('`') || (seg.startsWith(' ') && seg.endsWith(' ') && seg.trim() !== '');
  const body = pipe ? seg.replace(/\|/g, '\\|') : seg;
  return pad ? `${fence} ${body} ${fence}` : fence + body + fence;
}

function runToMd(run: StyledText, pipe: boolean): string {
  const s = run.styles;
  const delimited = Boolean(s.bold || s.italic || s.strike);
  return run.text
    .split(/\r\n|\r|\n/)
    .map((seg) => {
      if (seg === '') return '';
      let inner = s.code ? codeSpan(seg, pipe) : escapeText(seg, pipe);
      if (delimited && !s.code) inner = keepEdgeSpace(inner);
      if (s.italic) inner = `*${inner}*`;
      if (s.bold) inner = `**${inner}**`;
      if (s.strike) inner = `~~${inner}~~`;
      if (s.underline) inner = `<u>${inner}</u>`;
      if (s.textColor || s.backgroundColor) inner = `<span${attrs([['color', s.textColor], ['bg', s.backgroundColor]])}>${inner}</span>`;
      return inner;
    })
    .join('<br>');
}

function linkTarget(href: string): string {
  const esc = (chars: string) => {
    let out = '';
    for (let i = 0; i < href.length; i++) {
      const c = href[i]!;
      out += c === '\u0000' ? NUL_REF : chars.includes(c) || (c === '&' && entityAt(href, i)) ? '\\' + c : c;
    }
    return out;
  };
  return /[\s<>]/.test(href) ? `<${esc('<>\\')}>` : esc('()\\');
}

/**
 * The id of a hidden reference's placeholder: a page mention, sub-page, page link, database or
 * file block whose target the reader cannot see is written with it (`<hidden-page>`, `<page
 * hidden>`, `<database hidden/>`, `<image hidden/>`…) and read back with it. Never stored.
 */
export const HIDDEN_REF = 'ernation:hidden';

function mentionToMd(m: Mention): string {
  const { kind, id, date, label } = m.props;
  if (kind === 'page' && id === HIDDEN_REF) return `<hidden-page>${escapeLabel(label)}</hidden-page>`;
  if (kind === 'date') return `<mention-date${attrs([['start', date], ['id', id || undefined], ['label', label || undefined]])}/>`;
  // No id: a placeholder for a page the reader cannot see (an agent's masked value, P7-R72).
  return `<mention-${kind}${attrs([['id', id || undefined], ['date', date || undefined]])}>${escapeLabel(label)}</mention-${kind}>`;
}

export function inlineToMarkdown(items: InlineContent[], pipe = false): string {
  const parts: string[] = [];
  for (const item of items) {
    let part: string;
    if (item.type === 'text') part = runToMd(item, pipe);
    else if (item.type === 'link') {
      // `!` right before a link would make it an image.
      const last = parts.length - 1;
      if (last >= 0 && parts[last]!.endsWith('!')) parts[last] = parts[last]!.slice(0, -1) + '\\!';
      part = `[${item.content.map((r) => runToMd(r, pipe)).join('')}](${linkTarget(item.href)})`;
    } else if (item.type === 'mention') part = mentionToMd(item);
    else part = `$${encodeLatex(item.props.latex)}$`;
    if (part !== '') parts.push(part);
  }
  return parts.join('');
}

// ---------- reading ----------

const BR = /<br\s*\/?>/iy;

type State = { styles: Styles; spans: Styles[]; boldCh?: string; italicCh?: string };

function pushText(out: InlineContent[], text: string, styles: Styles): void {
  if (text === '') return;
  const last = out.at(-1);
  if (last?.type === 'text' && sameStyles(last.styles, styles)) last.text += text;
  else out.push({ type: 'text', text, styles: { ...styles } });
}

function pushBreak(out: InlineContent[]): void {
  const last = out.at(-1);
  if (last?.type === 'text') last.text += '\n';
  else if (last?.type === 'link' && last.content.length > 0) last.content.at(-1)!.text += '\n';
  else out.push({ type: 'text', text: '\n', styles: {} });
}

function pushLink(out: InlineContent[], link: Link): void {
  if (link.content.length === 0) return;
  const last = out.at(-1);
  if (last?.type === 'link' && last.href === link.href) {
    for (const r of link.content) {
      const tail = last.content.at(-1);
      if (tail && sameStyles(tail.styles, r.styles)) tail.text += r.text;
      else last.content.push(r);
    }
  } else out.push(link);
}

/** `[text](target)` at `pos` -> the text, the target and the end, or null. O(1) per call after the scan. */
function scanLink(scan: Scan, pos: number): { text: string; href: string; end: number } | null {
  const s = scan.s;
  const close = scan.bracketClose(pos);
  if (close < 0 || s[close + 1] !== '(') return null;
  const notSpace = (k: number) => scan.next('nonspace', (j) => !/\s/.test(s[j]!), k);
  let i = close + 2;
  let href: string;
  if (s[i] === '<') {
    const j = scan.nextUnescaped('>', i + 1);
    if (j < 0) return null;
    href = s.slice(i + 1, j);
    i = j + 1;
  } else {
    const paren = scan.parenClose(close + 1);
    const ws = scan.next('space', (j) => /\s/.test(s[j]!), i);
    if (paren >= 0 && (ws < 0 || ws > paren)) return { text: s.slice(pos + 1, close), href: unescapeText(s.slice(i, paren)), end: paren + 1 };
    if (ws < 0) return null;
    href = s.slice(i, ws);
    i = ws;
  }
  i = notSpace(i);
  if (i < 0) return null;
  if (s[i] === '"' || s[i] === "'") {
    const q = scan.nextUnescaped(s[i]!, i + 1);
    if (q < 0) return null;
    i = notSpace(q + 1);
    if (i < 0) return null;
  }
  if (s[i] !== ')') return null;
  return { text: s.slice(pos + 1, close), href: unescapeText(href), end: i + 1 };
}

function tokenize(s: string, state: State, out: InlineContent[], inLink: boolean): void {
  const scan = scanOf(s);
  let buf = '';
  const flush = () => {
    pushText(out, buf, state.styles);
    buf = '';
  };
  const set = (k: keyof Styles, on: boolean, v: string | true = true) => {
    flush();
    const next = { ...state.styles } as Record<string, unknown>;
    if (on) next[k] = v;
    else delete next[k];
    state.styles = next as Styles;
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '\\' && PUNCT.test(s[i + 1] ?? '')) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (c === '&') {
      const m = entityAt(s, i);
      const v = m ? decodeEntity(m[1]!) : null;
      if (m && v !== null) {
        buf += v;
        i += m[0].length;
        continue;
      }
    }
    if (c === '`') {
      const len = scan.runLength(i);
      const close = scan.codeClose(i + len, len);
      if (close < 0) {
        buf += '`'.repeat(len);
        i += len;
        continue;
      }
      let code = s.slice(i + len, close);
      if (code.length > 1 && code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') code = code.slice(1, -1);
      flush();
      pushText(out, code, { ...state.styles, code: true });
      i = close + len;
      continue;
    }
    if (c === '*' || c === '_') {
      let n = 1;
      while (s[i + n] === c) n++;
      const before = s[i - 1];
      const after = s[i + n];
      const canOpen = !isSpace(after) && !(c === '_' && isWord(before));
      const canClose = !isSpace(before) && !(c === '_' && isWord(after));
      const later = scan.nextUnescaped(c, i + n) >= 0;
      let k = n;
      const closeBold = () => canClose && state.styles.bold && state.boldCh === c && k >= 2 && (set('bold', false), (state.boldCh = undefined), (k -= 2), true);
      const closeItalic = () => canClose && state.styles.italic && state.italicCh === c && k >= 1 && (set('italic', false), (state.italicCh = undefined), (k -= 1), true);
      const openBold = () => canOpen && later && !state.styles.bold && k >= 2 && (set('bold', true), (state.boldCh = c), (k -= 2), true);
      const openItalic = () => canOpen && later && !state.styles.italic && k >= 1 && (set('italic', true), (state.italicCh = c), (k -= 1), true);
      if (n === 1) closeItalic() || openItalic();
      else if (n === 2) closeBold() || openBold();
      else {
        closeBold();
        closeItalic();
        openBold();
        openItalic();
      }
      buf += c.repeat(k);
      i += n;
      continue;
    }
    if (c === '~') {
      let n = 1;
      while (s[i + n] === '~') n++;
      let k = n;
      if (state.styles.strike && !isSpace(s[i - 1])) {
        set('strike', false);
        k -= Math.min(k, 2);
      }
      if (k > 0 && !state.styles.strike && !isSpace(s[i + n]) && scan.nextUnescaped('~', i + n) >= 0) {
        set('strike', true);
        k -= Math.min(k, 2);
      }
      buf += '~'.repeat(k);
      i += n;
      continue;
    }
    if (c === '[' && !inLink) {
      const l = scanLink(scan, i);
      if (l) {
        flush();
        const inner: InlineContent[] = [];
        tokenize(l.text, { ...state, styles: { ...state.styles }, spans: [...state.spans] }, inner, true);
        const content: StyledText[] = [];
        for (const it of inner) {
          if (it.type === 'text') content.push(it);
          else if (it.type === 'mention') pushText(content, it.props.label || it.props.date, state.styles);
          else if (it.type === 'inlineEquation') pushText(content, it.props.latex, state.styles);
        }
        pushLink(out, { type: 'link', href: l.href, content });
        i = l.end;
        continue;
      }
    }
    if (c === '$' && !isSpace(s[i + 1]) && s[i + 1] !== '$') {
      // The closing `$` is not after a space or a backslash.
      const close = scan.next('$close', (j) => s[j] === '$' && s[j - 1] !== '\\' && !isSpace(s[j - 1]), i + 1);
      if (close > 0) {
        flush();
        out.push({ type: 'inlineEquation', props: { latex: decodeLatex(s.slice(i + 1, close)) }, content: undefined });
        i = close + 1;
        continue;
      }
    }
    if (c === '<') {
      const lower = s.slice(i, i + 7).toLowerCase();
      BR.lastIndex = i;
      if (BR.exec(s)) {
        flush();
        pushBreak(out);
        i = BR.lastIndex;
        continue;
      }
      if (lower.startsWith('<u>')) {
        set('underline', true);
        i += 3;
        continue;
      }
      if (lower.startsWith('</u>')) {
        set('underline', false);
        i += 4;
        continue;
      }
      if (lower === '</span>') {
        flush();
        const prev = state.spans.pop() ?? {};
        const next = { ...state.styles } as Record<string, unknown>;
        delete next.textColor;
        delete next.backgroundColor;
        state.styles = { ...(next as Styles), ...prev };
        i += 7;
        continue;
      }
      const tag = parseTag(s, i);
      if (tag?.name === 'span') {
        flush();
        state.spans.push({ ...(state.styles.textColor && { textColor: state.styles.textColor }), ...(state.styles.backgroundColor && { backgroundColor: state.styles.backgroundColor }) });
        const next = { ...state.styles };
        if (tag.attrs.color) next.textColor = tag.attrs.color;
        if (tag.attrs.bg) next.backgroundColor = tag.attrs.bg;
        state.styles = next;
        i = tag.end;
        continue;
      }
      if (tag && (tag.name === 'mention-user' || tag.name === 'mention-page') && !tag.selfClosing) {
        const closing = `</${tag.name}>`;
        const end = scan.indexOf(closing, tag.end);
        if (end >= 0) {
          flush();
          out.push({
            type: 'mention',
            props: { kind: tag.name === 'mention-user' ? 'user' : 'page', id: tag.attrs.id ?? '', date: tag.attrs.date ?? '', label: unescapeText(s.slice(tag.end, end)) },
            content: undefined,
          });
          i = end + closing.length;
          continue;
        }
      }
      if (tag?.name === 'hidden-page' && !tag.selfClosing) {
        const end = scan.indexOf('</hidden-page>', tag.end);
        if (end >= 0) {
          flush();
          out.push({ type: 'mention', props: { kind: 'page', id: HIDDEN_REF, date: '', label: unescapeText(s.slice(tag.end, end)) }, content: undefined });
          i = end + '</hidden-page>'.length;
          continue;
        }
      }
      if (tag?.name === 'mention-date') {
        flush();
        out.push({ type: 'mention', props: { kind: 'date', id: tag.attrs.id ?? '', date: tag.attrs.start ?? tag.attrs.date ?? '', label: tag.attrs.label ?? '' }, content: undefined });
        let end = tag.end;
        if (!tag.selfClosing && s.startsWith('</mention-date>', end)) end += '</mention-date>'.length;
        i = end;
        continue;
      }
    }
    buf += c;
    i++;
  }
  flush();
}

export function markdownToInline(s: string): InlineContent[] {
  const out: InlineContent[] = [];
  tokenize(s, { styles: {}, spans: [] }, out, false);
  return out;
}
