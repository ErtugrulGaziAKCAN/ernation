// Untrusted block JSON (REST, MCP) -> Block[]: unknown props are dropped, missing ones get their
// defaults; an unknown type or a value of the wrong shape refuses the whole input (null).
import { BLOCK_SPECS, BOOLEAN_STYLES, INLINE_SPECS, isBlockType, MENTION_KINDS, OPTIONAL_PROPS, STRING_STYLES } from './spec';
import type { Block, InlineContent, StyledText, Styles, TableCell, TableContent } from './types';

class Bad extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function obj(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new Bad();
  return v;
}

function arr(v: unknown): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Bad();
  return v;
}

function strOr(v: unknown, d: string): string {
  if (v === undefined || v === null) return d;
  if (typeof v !== 'string') throw new Bad();
  return v;
}

function styles(v: unknown): Styles {
  const s = obj(v);
  const out: Record<string, unknown> = {};
  for (const k of BOOLEAN_STYLES) {
    if (s[k] === undefined || s[k] === false) continue;
    if (s[k] !== true) throw new Bad();
    out[k] = true;
  }
  for (const k of STRING_STYLES) {
    if (s[k] === undefined) continue;
    if (typeof s[k] !== 'string') throw new Bad();
    out[k] = s[k];
  }
  return out as Styles;
}

function styledText(v: unknown): StyledText {
  const t = obj(v);
  if (t.type !== 'text' || typeof t.text !== 'string') throw new Bad();
  return { type: 'text', text: t.text, styles: styles(t.styles) };
}

function inline(v: unknown): InlineContent[] {
  return arr(v).map((raw): InlineContent => {
    const i = obj(raw);
    switch (i.type) {
      case 'text':
        return styledText(i);
      case 'link':
        if (typeof i.href !== 'string') throw new Bad();
        return { type: 'link', href: i.href, content: arr(i.content).map(styledText) };
      case 'mention': {
        const p = obj(i.props);
        const d = INLINE_SPECS.mention;
        const kind = p.kind ?? d.kind;
        if (!(MENTION_KINDS as readonly unknown[]).includes(kind)) throw new Bad();
        return {
          type: 'mention',
          props: { kind: kind as (typeof MENTION_KINDS)[number], id: strOr(p.id, d.id), date: strOr(p.date, d.date), label: strOr(p.label, d.label) },
          content: undefined,
        };
      }
      case 'inlineEquation':
        return { type: 'inlineEquation', props: { latex: strOr(obj(i.props).latex, '') }, content: undefined };
      default:
        throw new Bad();
    }
  });
}

function numOr(v: unknown, d: number): number {
  if (v === undefined || v === null) return d;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Bad();
  return v;
}

function table(v: unknown): TableContent {
  const t = obj(v);
  if (t.type !== 'tableContent') throw new Bad();
  const tc: TableContent = {
    type: 'tableContent',
    columnWidths: arr(t.columnWidths).map((w) => (w === null || w === undefined ? null : numOr(w, 0))),
    rows: arr(t.rows).map((r) => ({
      cells: arr(obj(r).cells).map((rawCell): TableCell => {
        const c = obj(rawCell);
        if (c.type !== 'tableCell') throw new Bad();
        const p = obj(c.props);
        return {
          type: 'tableCell',
          props: {
            backgroundColor: strOr(p.backgroundColor, 'default'),
            textColor: strOr(p.textColor, 'default'),
            textAlignment: strOr(p.textAlignment, 'left'),
            colspan: numOr(p.colspan, 1),
            rowspan: numOr(p.rowspan, 1),
          },
          content: inline(c.content),
        };
      }),
    })),
  };
  const headerRows = numOr(t.headerRows, 0);
  const headerCols = numOr(t.headerCols, 0);
  if (headerRows > 0) tc.headerRows = headerRows;
  if (headerCols > 0) tc.headerCols = headerCols;
  return tc;
}

function block(v: unknown): Block {
  const b = obj(v);
  if (typeof b.id !== 'string' || !isBlockType(b.type)) throw new Bad();
  const type = b.type;
  const spec = BLOCK_SPECS[type];
  const given = obj(b.props);
  const props: Block['props'] = {};
  for (const [k, d] of Object.entries(spec.props)) {
    const val = given[k];
    if (val === undefined || val === null) props[k] = d;
    else if (typeof val !== typeof d || (typeof val === 'number' && !Number.isFinite(val))) throw new Bad();
    else props[k] = val as string | number | boolean;
  }
  for (const k of Object.keys(OPTIONAL_PROPS[type] ?? {})) {
    const val = given[k];
    if (val === undefined || val === null) continue;
    props[k] = numOr(val, 0);
  }
  const out: Block = { id: b.id, type, props, children: [] };
  if (spec.content === 'inline') out.content = inline(b.content);
  else if (spec.content === 'table') out.content = table(b.content);
  else if (b.content !== undefined && b.content !== null) throw new Bad();
  out.children = arr(b.children).map(block);
  return out;
}

export function parseBlocks(json: unknown): Block[] | null {
  if (!Array.isArray(json)) return null;
  try {
    return json.map(block);
  } catch (e) {
    if (e instanceof Bad || e instanceof RangeError) return null;
    throw e;
  }
}
