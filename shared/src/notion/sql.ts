// A data source as the SQLite table MCP `query` mode `sql` reads (Plan 7 Task 8, P7-R32/F25), with
// Notion MCP's column conventions: `url` (the row's address) and `createdTime`, then one column per
// property by name. A property named `id` or `url` (any case), or one whose name another column
// already has, is `userDefined:<name>`. A date property is three columns, `date:<Name>:start`,
// `date:<Name>:end` and `date:<Name>:is_datetime`; created_time and last_edited_time keep their
// names. Values are the reader's (toNotionValue on the rows the Workspace DO masked): a checkbox is
// '__YES__' / '__NO__', a select or status its option's name, multi_select, people, relation and
// files a JSON array (option names, person ids, related rows' URLs, file URLs), a formula or
// rollup its value (a list as text). People are never emails; a relation lists every related row
// the reader sees (no 25-item cap) and none they cannot.
import type { PropertyDef, Schema } from '../database/types';
import { isHiddenValue } from '../query/filter';
import { rowValue, type NotionRowInput } from './page';
import type { NotionCtx, NotionDate, NotionRichText } from './rich-text';
import { toNotionValue } from './values';

export type SqlColumn = { name: string; prop: string | null };
export type SqlTable = { name: string; create: string; columns: SqlColumn[] };

/** A column of a property: the whole value, or one part of a date. */
type Part = 'value' | 'start' | 'end' | 'is_datetime';
type Col = SqlColumn & { part: Part; type: string };

const quote = (id: string) => `"${id.replace(/"/g, '""')}"`;
const RESERVED = new Set(['url', 'id', 'createdtime']);

function sqlType(p: PropertyDef): string {
  switch (p.type) {
    case 'number':
      return 'REAL';
    case 'unique_id':
      return 'INTEGER';
    // Computed values keep their own type (a number stays a number, a text a text).
    case 'formula':
    case 'rollup':
      return '';
    default:
      return 'TEXT';
  }
}

function columnsOf(schema: Schema): Col[] {
  const cols: Col[] = [
    { name: 'url', prop: null, part: 'value', type: 'TEXT PRIMARY KEY' },
    { name: 'createdTime', prop: null, part: 'value', type: 'TEXT' },
  ];
  const taken = new Set(cols.map((c) => c.name.toLowerCase()));
  const take = (name: string, p: PropertyDef): string => {
    let n = name;
    if (taken.has(n.toLowerCase())) n = `userDefined:${name}`;
    // Two property names equal ignoring case (SQLite compares column names so): the property id tells them apart.
    if (taken.has(n.toLowerCase())) n = `userDefined:${name}:${p.id}`;
    taken.add(n.toLowerCase());
    return n;
  };
  for (const p of schema.properties) {
    if (p.type === 'date') {
      for (const part of ['start', 'end', 'is_datetime'] as const) {
        cols.push({ name: take(`date:${p.name}:${part}`, p), prop: p.id, part, type: part === 'is_datetime' ? 'INTEGER' : 'TEXT' });
      }
      continue;
    }
    const name = RESERVED.has(p.name.toLowerCase()) ? `userDefined:${p.name}` : p.name;
    cols.push({ name: take(name, p), prop: p.id, part: 'value', type: sqlType(p) });
  }
  return cols;
}

/** The table of data source `dsId` with `schema`'s properties (the reader's masked schema). */
export function sqlTable(schema: Schema, dsId: string): SqlTable {
  const cols = columnsOf(schema);
  const name = `collection://${dsId}`;
  const defs = cols.map((c) => (c.type ? `${quote(c.name)} ${c.type}` : quote(c.name)));
  return { name, create: `CREATE TABLE ${quote(name)} (${defs.join(', ')})`, columns: cols.map(({ name: n, prop }) => ({ name: n, prop })) };
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const plain = (rt: unknown): string => (Array.isArray(rt) ? (rt as NotionRichText[]).map((r) => r.plain_text).join('') : '');
const yesNo = (b: unknown) => (b === true ? '__YES__' : '__NO__');
const named = (o: unknown): string | null => (o && typeof o === 'object' && typeof (o as { name?: unknown }).name === 'string' ? (o as { name: string }).name : null);
const rowUrl = (ctx: NotionCtx, id: string) => `${ctx.origin.replace(/\/+$/, '')}/p/${id}`;

/** One Notion value item (a rollup array's) as text. */
function itemText(item: Record<string, unknown>, ctx: NotionCtx): string {
  const k = item.type as string;
  const v = item[k];
  switch (k) {
    case 'title':
    case 'rich_text':
      return plain(v);
    case 'number':
      return typeof v === 'number' ? String(v) : '';
    case 'checkbox':
      return yesNo(v);
    case 'select':
    case 'status':
      return named(v) ?? '';
    case 'multi_select':
      return (Array.isArray(v) ? v : []).map(named).filter((x): x is string => x !== null).join(', ');
    case 'url':
    case 'email':
    case 'phone_number':
    case 'created_time':
    case 'last_edited_time':
      return typeof v === 'string' ? v : '';
    case 'date':
      return (v as NotionDate | null)?.start ?? '';
    case 'unique_id': {
      const u = v as { prefix: string | null; number: number | null } | null;
      return u?.number == null ? '' : u.prefix ? `${u.prefix}-${u.number}` : String(u.number);
    }
    case 'created_by':
    case 'last_edited_by':
      return (v as { id?: string } | null)?.id ?? '';
    case 'people':
      return (Array.isArray(v) ? v : []).map((p) => (p as { id: string }).id).join(', ');
    case 'relation':
      return (Array.isArray(v) ? v : []).map((r) => rowUrl(ctx, (r as { id: string }).id)).join(', ');
    case 'formula': {
      const f = formulaCell(v as Record<string, unknown>);
      return f === null ? '' : String(f);
    }
    default:
      return '';
  }
}

/** A formula's Notion value `{ type, [type]: v }` as a cell. */
function formulaCell(f: Record<string, unknown> | null | undefined): unknown {
  if (!f) return null;
  const v = f[f.type as string];
  switch (f.type) {
    case 'boolean':
      return v === null || v === undefined ? null : yesNo(v);
    case 'date':
      return (v as NotionDate | null)?.start ?? null;
    default:
      return v ?? null;
  }
}

function rollupCell(r: Record<string, unknown>, ctx: NotionCtx): unknown {
  switch (r.type) {
    case 'number':
      return r.number ?? null;
    case 'date':
      return (r.date as NotionDate | null)?.start ?? null;
    case 'array': {
      const items = (r.array as Record<string, unknown>[]).map((i) => itemText(i, ctx)).filter((x) => x !== '');
      return items.length === 0 ? null : items.join(', ');
    }
    default:
      return null;
  }
}

/** The cells of property `p` for one row: one, or a date's three. */
function cellsOf(p: PropertyDef, row: NotionRowInput, ctx: NotionCtx): unknown[] {
  const raw = rowValue(p, row);
  const value = isHiddenValue(raw) ? null : raw;
  // Every item, never Notion's 25 (a page object's inline cap): relations only those the reader sees.
  if (p.type === 'relation') return [JSON.stringify(strings(value).filter((id) => ctx.visible(id)).map((id) => rowUrl(ctx, id)))];
  if (p.type === 'people') return [JSON.stringify(strings(value))];
  const n = toNotionValue(p, value, ctx);
  const v = n[n.type as string];
  switch (p.type) {
    case 'title':
    case 'rich_text':
      return [plain(v)];
    case 'number':
      return [typeof v === 'number' ? v : null];
    case 'select':
    case 'status':
      return [named(v)];
    case 'multi_select':
      return [JSON.stringify((v as unknown[]).map(named))];
    case 'date': {
      const d = v as NotionDate | null;
      return d ? [d.start, d.end, d.start.includes('T') ? 1 : 0] : [null, null, null];
    }
    case 'files':
      return [JSON.stringify((v as Record<string, unknown>[]).map((f) => ((f.file ?? f.external) as { url: string }).url))];
    case 'checkbox':
      return [yesNo(v)];
    case 'url':
    case 'email':
    case 'phone':
    case 'created_time':
    case 'last_edited_time':
      return [typeof v === 'string' ? v : null];
    case 'created_by':
    case 'last_edited_by':
      return [(v as { id?: string } | null)?.id ?? null];
    case 'place':
      return [v ? JSON.stringify(v) : null];
    case 'unique_id':
      return [(v as { number: number | null }).number];
    case 'formula':
      return [formulaCell(v as Record<string, unknown>)];
    case 'rollup':
      return [rollupCell(v as Record<string, unknown>, ctx)];
  }
}

/**
 * The rows (already masked for their reader: Workspace DO `mask`, `notionRowOf`) as values in
 * sqlTable's column order. `ctx`: the reader's (who and what they see, the origin of the URLs).
 */
export function sqlRows(schema: Schema, rows: NotionRowInput[], ctx: NotionCtx): unknown[][] {
  const vctx = { ...ctx, schema };
  return rows.map((row) => {
    const out: unknown[] = [rowUrl(ctx, row.id), new Date(row.created_at).toISOString()];
    for (const p of schema.properties) out.push(...cellsOf(p, row, vctx));
    return out;
  });
}
