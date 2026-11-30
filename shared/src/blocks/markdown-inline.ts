// ErNation markdown, inline level: escaping, tags and the inline tokenizer.
//   **b** *i* ~~s~~ (~s~ read too) `c` <u>u</u> <span color="red" bg="blue">x</span>
//   [text](href) $latex$ <mention-user id="…">Name</mention-user> <mention-page id="…">Title</mention-page>
//   <mention-date start="2026-11-30"/> <br>
// The tokenizer yields BlockNote's normal form: equal adjacent runs merge, a line break joins the run before it.
import { sameStyles } from './pm';
import type { InlineContent, Link, Mention, StyledText, Styles } from './types';

// ---------- escaping ----------

const ENTITY = /^&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i;
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Backslash-escapes markdown-special characters (and `|` inside GFM table cells). */
export function escapeText(s: string, pipe = false): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if ('\\*_~`[]<>$#{'.includes(c) || (pipe && c === '|')) out += '\\' + c;
    else if (c === '&' && ENTITY.test(s.slice(i))) out += '\\&';
    else out += c;
  }
  return out;
}

/** Leading and trailing spaces and tabs as character references, so a line keeps them. */
export function keepEdgeSpace(s: string): string {
  const ref = (w: string) => [...w].map((c) => (c === '\t' ? '&#9;' : '&#32;')).join('');
  return s.replace(/^[ \t]+/, ref).replace(/[ \t]+$/, ref);
}

export function decodeEntity(name: string): string | null {
  if (name.startsWith('#x') || name.startsWith('#X')) return String.fromCodePoint(parseInt(name.slice(2), 16) || 0xfffd);
  if (name.startsWith('#')) return String.fromCodePoint(parseInt(name.slice(1), 10) || 0xfffd);
  return NAMED[name.toLowerCase()] ?? null;
}

const PUNCT = /[!-/:-@[-`{-~]/;

/** Removes backslash escapes and decodes character references (labels, link targets). */
export function unescapeText(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\' && i + 1 < s.length && PUNCT.test(s[i + 1]!)) {
      out += s[++i];
      continue;
    }
    if (c === '&') {
      const m = ENTITY.exec(s.slice(i));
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
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;');
}

/** ` k="v"` for each defined value. */
export function attrs(pairs: [string, string | undefined][]): string {
  return pairs
    .filter((p): p is [string, string] => p[1] !== undefined)
    .map(([k, v]) => ` ${k}="${escAttr(v)}"`)
    .join('');
}

export type Tag = { name: string; attrs: Record<string, string>; end: number; selfClosing: boolean };

/** Parses `<name a="v" b='v' flag>` or `<name …/>` at `pos`. */
export function parseTag(s: string, pos: number): Tag | null {
  const head = /<([a-zA-Z][\w-]*)/y;
  head.lastIndex = pos;
  const h = head.exec(s);
  if (!h) return null;
  const out: Record<string, string> = {};
  const attr = /\s+([a-zA-Z][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/y;
  const close = /\s*(\/?)>/y;
  let at = head.lastIndex;
  for (;;) {
    close.lastIndex = at;
    const c = close.exec(s);
    if (c) return { name: h[1]!.toLowerCase(), attrs: out, end: close.lastIndex, selfClosing: c[1] === '/' };
    attr.lastIndex = at;
    const a = attr.exec(s);
    if (!a) return null;
    out[a[1]!.toLowerCase()] = unescapeText(a[2] ?? a[3] ?? '');
    at = attr.lastIndex;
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
    .split('\n')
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
  const esc = (chars: string) => [...href].map((c, i) => (chars.includes(c) || (c === '&' && ENTITY.test(href.slice(i))) ? '\\' + c : c)).join('');
  return /[\s<>]/.test(href) ? `<${esc('<>\\')}>` : esc('()\\');
}

function mentionToMd(m: Mention): string {
  const { kind, id, date, label } = m.props;
  if (kind === 'date') return `<mention-date${attrs([['start', date], ['id', id || undefined], ['label', label || undefined]])}/>`;
  return `<mention-${kind}${attrs([['id', id], ['date', date || undefined]])}>${escapeText(label)}</mention-${kind}>`;
}

export function inlineToMarkdown(items: InlineContent[], pipe = false): string {
  let out = '';
  for (const item of items) {
    if (item.type === 'text') out += runToMd(item, pipe);
    else if (item.type === 'link') {
      if (out.endsWith('!')) out = out.slice(0, -1) + '\\!';
      out += `[${item.content.map((r) => runToMd(r, pipe)).join('')}](${linkTarget(item.href)})`;
    } else if (item.type === 'mention') out += mentionToMd(item);
    else out += `$${item.props.latex}$`;
  }
  return out;
}

// ---------- reading ----------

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

const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** The index of the next unescaped `ch` at or after `from`, or -1. */
function nextUnescaped(s: string, ch: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === ch) return i;
  }
  return -1;
}

/** `[text](target)` at `pos` -> the text range and the target, or null. */
function scanLink(s: string, pos: number): { text: string; href: string; end: number } | null {
  let depth = 0;
  let close = -1;
  for (let i = pos; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') i++;
    else if (c === '`') {
      const run = /`+/y;
      run.lastIndex = i;
      const r = run.exec(s)![0];
      const endRun = s.indexOf(r, i + r.length);
      if (endRun >= 0) i = endRun + r.length - 1;
    } else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) {
      close = i;
      break;
    }
  }
  if (close < 0 || s[close + 1] !== '(') return null;
  let i = close + 2;
  let href = '';
  if (s[i] === '<') {
    let j = i + 1;
    for (; j < s.length && s[j] !== '>'; j++) if (s[j] === '\\') j++;
    if (j >= s.length) return null;
    href = s.slice(i + 1, j);
    i = j + 1;
  } else {
    let parens = 0;
    let j = i;
    for (; j < s.length; j++) {
      const c = s[j]!;
      if (c === '\\') j++;
      else if (c === '(') parens++;
      else if (c === ')') {
        if (parens === 0) break;
        parens--;
      } else if (/\s/.test(c)) break;
    }
    href = s.slice(i, j);
    i = j;
  }
  const title = /\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/y;
  title.lastIndex = i;
  if (title.exec(s)) i = title.lastIndex;
  while (/\s/.test(s[i] ?? '')) i++;
  if (s[i] !== ')') return null;
  return { text: s.slice(pos + 1, close), href: unescapeText(href), end: i + 1 };
}

function tokenize(s: string, state: State, out: InlineContent[], inLink: boolean): void {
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
      const m = ENTITY.exec(s.slice(i));
      const v = m ? decodeEntity(m[1]!) : null;
      if (m && v !== null) {
        buf += v;
        i += m[0].length;
        continue;
      }
    }
    if (c === '`') {
      const n = /`+/y;
      n.lastIndex = i;
      const run = n.exec(s)![0];
      let close = -1;
      for (let j = i + run.length; j < s.length; ) {
        const k = s.indexOf(run, j);
        if (k < 0) break;
        if (s[k + run.length] !== '`' && s[k - 1] !== '`') {
          close = k;
          break;
        }
        j = k + 1;
      }
      if (close < 0) {
        buf += run;
        i += run.length;
        continue;
      }
      let code = s.slice(i + run.length, close);
      if (code.length > 1 && code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') code = code.slice(1, -1);
      flush();
      pushText(out, code, { ...state.styles, code: true });
      i = close + run.length;
      continue;
    }
    if (c === '*' || c === '_') {
      let n = 1;
      while (s[i + n] === c) n++;
      const before = s[i - 1];
      const after = s[i + n];
      const canOpen = !isSpace(after) && !(c === '_' && isWord(before));
      const canClose = !isSpace(before) && !(c === '_' && isWord(after));
      const later = nextUnescaped(s, c, i + n) >= 0;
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
      if (k > 0 && !state.styles.strike && !isSpace(s[i + n]) && nextUnescaped(s, '~', i + n) >= 0) {
        set('strike', true);
        k -= Math.min(k, 2);
      }
      buf += '~'.repeat(k);
      i += n;
      continue;
    }
    if (c === '[' && !inLink) {
      const l = scanLink(s, i);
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
    if (c === '$') {
      const close = !isSpace(s[i + 1]) && s[i + 1] !== '$' ? findDollar(s, i + 1) : -1;
      if (close > 0) {
        flush();
        out.push({ type: 'inlineEquation', props: { latex: s.slice(i + 1, close) }, content: undefined });
        i = close + 1;
        continue;
      }
    }
    if (c === '<') {
      const br = /<br\s*\/?>/iy;
      br.lastIndex = i;
      if (br.exec(s)) {
        flush();
        pushBreak(out);
        i = br.lastIndex;
        continue;
      }
      const lower = s.slice(i, i + 7).toLowerCase();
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
        const end = s.indexOf(closing, tag.end);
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

/** The closing `$` of an inline equation: not after a space or a backslash. */
function findDollar(s: string, from: number): number {
  for (let j = from; j < s.length; j++) if (s[j] === '$' && s[j - 1] !== '\\' && !isSpace(s[j - 1])) return j;
  return -1;
}

export function markdownToInline(s: string): InlineContent[] {
  const out: InlineContent[] = [];
  tokenize(s, { styles: {}, spans: [] }, out, false);
  return out;
}
