// The Notion side of verify, read from the raw extract (P8-R99, review 3): which objects ErNation must
// hold, each page's body text, each page's files and rich text values come from Notion's own JSON
// through this reader, never from the import's transform, so a transform bug shows as a difference.
// What ErNation stores differently by design is written here as explicit rules, each named:
//   R1 a user mention ErNation has is its name without Notion's "@"; one it lacks keeps Notion's text;
//   R2 a page or database mention ErNation has counts no text in a body (search text leaves page
//      labels out) and keeps its label in a value; one it lacks keeps Notion's text;
//   R3 a date mention is its date as ErNation stores it (a range: start, " → ", end);
//   R4 a table is one line: cells joined by a tab, rows by a newline;
//   R5 a media block is its caption (as Notion's plain text) and its file name, joined by a space;
//   R6 a bookmark (an embed and a link preview with an address too) is its address; its caption is a
//      line of its own; an embed with no address is its caption alone;
//   R7 a sub-page, a database, a link block to a page ErNation has, a divider, a table of contents and a
//      breadcrumb have no text; a link block to a page ErNation lacks is the page's notion.so address;
//   R8 a block ErNation cannot hold is the import's warning line (its Notion type named);
//   R9 an empty media placeholder is nothing; a refused address or an unknown media payload is R8;
//  R10 a synced block that refers to another shows that block's children (as the import copies them),
//      its own when the original is not in the extract;
//  R11 a value's rich text keeps page labels; a title is its text without control or format
//      characters, trimmed.
// Addresses go through the shared link rules (safeHref, mapNotionHref) and dates through mentionDate:
// those are the policies ErNation applies, not the transform's reading.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mapNotionHref, mentionDate, safeHref, stripInvisible, type RichTextRefs } from '@ernation/shared';
import { uuidOf } from '@ernation/shared/src/notion/ids';
import type { Inventory } from '../inventory';
import type { Canon } from './normalize';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const COLORS = new Set(['gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red']);

/** How the Notion side reads references: the people map, what ErNation holds, the app's origin. */
export type RawRefs = {
  user(notionId: string): string | null;
  /** Whether ErNation holds the page or database (a mention of it is kept). */
  page(id: string): boolean;
  /** The page an id stands for (a linked database → the page holding it). */
  resolve(id: string): string;
  origin: string;
  tz: string;
};

/** One piece of rich text: its text, its marks (as canonInline writes them), and whether it is a page label (R2). */
type Piece = { text: string; marks: string; pageLabel?: boolean };

function marksOf(a: unknown, extra: string[] = []): string {
  const out = [...extra];
  if (isObj(a)) {
    if (a.bold === true) out.push('bold');
    if (a.italic === true) out.push('italic');
    if (a.underline === true) out.push('underline');
    if (a.strikethrough === true) out.push('strike');
    if (a.code === true) out.push('code');
    const c = str(a.color);
    if (COLORS.has(c)) out.push(`textColor=${c}`);
    else if (c.endsWith('_background') && COLORS.has(c.slice(0, -11))) out.push(`backgroundColor=${c.slice(0, -11)}`);
  }
  return out.sort().join(',');
}

const hrefRefs = (refs: RawRefs): RichTextRefs => ({ user: refs.user, page: refs.page, resolve: refs.resolve, origin: refs.origin, tz: refs.tz });

/** Notion rich text as pieces (R1–R3); empty pieces left out. */
export function rawPieces(rt: unknown, refs: RawRefs): Piece[] {
  const out: Piece[] = [];
  const push = (p: Piece) => {
    if (p.text !== '') out.push(p);
  };
  for (const item of Array.isArray(rt) ? rt : []) {
    if (!isObj(item)) continue;
    const plain = str(item.plain_text);
    const type = str(item.type) || (isObj(item.text) ? 'text' : isObj(item.mention) ? 'mention' : isObj(item.equation) ? 'equation' : '');
    const marks = marksOf(item.annotations);
    const linked = (text: string, url: string) => {
      const href = url ? mapNotionHref(url, hrefRefs(refs)) : null;
      push({ text, marks: href === null ? marks : marksOf(item.annotations, [`link=${href}`]) });
    };
    if (type === 'text') {
      const t = isObj(item.text) ? item.text : {};
      const text = typeof t.content === 'string' ? t.content : plain;
      const url = isObj(t.link) ? str(t.link.url) : str(item.href);
      if (url && safeHref(url.trim())) linked(text, url);
      else push({ text, marks });
    } else if (type === 'equation') {
      push({ text: str(isObj(item.equation) ? item.equation.expression : '') || plain, marks: 'equation' });
    } else if (type === 'mention') {
      const m = isObj(item.mention) ? item.mention : {};
      const kind = str(m.type);
      const inner = isObj(m[kind]) ? (m[kind] as Record<string, unknown>) : {};
      if (kind === 'user') {
        const ern = str(inner.id) ? refs.user(str(inner.id)) : null;
        if (ern) push({ text: plain.replace(/^@/, ''), marks: `mention=user:${ern}` });
        else push({ text: plain, marks });
      } else if (kind === 'page' || kind === 'database') {
        const raw = str(inner.id);
        const id = uuidOf(raw) ?? raw;
        if (id && refs.page(id)) push({ text: plain, marks: `mention=page:${refs.resolve(id)}`, pageLabel: true });
        else push({ text: plain, marks });
      } else if (kind === 'date') {
        const start = mentionDate(str(inner.start), refs.tz);
        if (start === null) push({ text: plain, marks });
        else {
          push({ text: start, marks: `mention=date:${start}` });
          const end = inner.end ? mentionDate(str(inner.end), refs.tz) : null;
          if (end !== null) {
            push({ text: ' → ', marks });
            push({ text: end, marks: `mention=date:${end}` });
          }
        }
      } else if (kind === 'link_preview') {
        linked(plain || str(inner.url), str(inner.url));
      } else if (kind === 'link_mention') {
        linked(plain || str(inner.title) || str(inner.href), str(inner.href));
      } else push({ text: plain, marks });
    } else if (plain) push({ text: plain, marks });
  }
  return out;
}

/** Rich text as canonical runs (as canonInline writes ErNation's): adjacent runs with the same marks merged. */
export function rawInline(rt: unknown, refs: RawRefs): Canon {
  const runs: [string, string][] = [];
  for (const p of rawPieces(rt, refs)) {
    const last = runs[runs.length - 1];
    if (last && last[1] === p.marks) last[0] += p.text;
    else runs.push([p.text, p.marks]);
  }
  return runs.length === 0 ? null : runs;
}

/** A title as ErNation keeps it: its text without control and format characters, trimmed. */
export function rawTitle(rt: unknown, refs: RawRefs): Canon {
  const t = stripInvisible(rawPieces(rt, refs).map((p) => p.text).join('')).trim();
  return t === '' ? null : t;
}

/** Rich text as body search text (R1–R3: page labels left out). */
const searchText = (rt: unknown, refs: RawRefs) =>
  rawPieces(rt, refs)
    .filter((p) => !p.pageLabel)
    .map((p) => p.text)
    .join('');
/** Notion's plain text of rich text (captions of media, R5). */
const plainOf = (rt: unknown) => (Array.isArray(rt) ? rt.map((i) => (isObj(i) ? str(i.plain_text) || (isObj(i.text) ? str(i.text.content) : '') : '')).join('') : '');

/** The name an uploaded file shows when Notion gives none: its address's last path segment, decoded. */
function lastSegment(url: string): string {
  const path = url.split(/[?#]/)[0] ?? '';
  const last = path.slice(path.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

const WEB = (u: string) => /^https?:\/\//i.test(u.trim()) && safeHref(u.trim());
/** R8: the line the import writes for a block it cannot hold. */
/** P8-R108: the label before a Google Drive placeholder, written here on its own (this reader never imports the transform). */
const DRIVE_PLACEHOLDER = "Google Drive bağlantısı — Notion'dan taşınamadı, buraya ekleyin";
const warning = (type: string, extra = '') => `Notion'daki «${type}» bloğu taşınamadı.${extra}`;
const RICH_BLOCKS = new Set(['paragraph', 'heading_1', 'heading_2', 'heading_3', 'heading_4', 'bulleted_list_item', 'numbered_list_item', 'to_do', 'toggle', 'quote', 'callout', 'code']);
const MEDIA = new Set(['image', 'video', 'audio', 'file', 'pdf']);
/** Blocks with no text whose children are walked. */
const SILENT = new Set(['divider', 'table_of_contents', 'breadcrumb', 'column_list', 'column', 'template']);
/** A sub-page or database block: no text, and its body is its own page's. */
const PAGES = new Set(['child_page', 'child_database']);

type RawBlock = Record<string, unknown> & { id: string; type: string; children?: RawBlock[] };
export type Overrides = Readonly<Record<string, { type: string; url?: string }>>;
/** Synced blocks that are originals (`synced_from` null) by id → their children (R10). */
export type Originals = ReadonlyMap<string, unknown>;

/** Every original synced block of the trees, by id, with its children. */
export function syncedOriginals(trees: Iterable<unknown>): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const visit = (list: unknown) => {
    for (const b of Array.isArray(list) ? (list as RawBlock[]) : []) {
      if (!isObj(b)) continue;
      if (b.type === 'synced_block' && isObj(b.synced_block) && b.synced_block.synced_from == null) out.set(uuidOf(b.id) ?? b.id, b.children ?? []);
      visit(b.children);
    }
  };
  for (const t of trees) visit(t);
  return out;
}

/** The children a block shows: a synced reference its original's (R10). */
function childrenOf(b: RawBlock, originals: Originals): unknown {
  if (b.type === 'synced_block' && isObj(b.synced_block) && isObj(b.synced_block.synced_from)) {
    const from = str(b.synced_block.synced_from.block_id);
    const original = originals.get(uuidOf(from) ?? from);
    if (original !== undefined) return original;
  }
  return b.children ?? [];
}

/**
 * A page's body as ErNation's search text (`content_text`), read from Notion's block JSON with the
 * rules above: one line per block with text, children after their block, lines joined by a newline.
 * `overrides`: the inventory's and the linked databases' (a block shown as a bookmark, dropped, or as
 * a linked view).
 */
export function rawBodyText(tree: unknown, refs: RawRefs, overrides: Overrides = {}, originals: Originals = new Map()): string {
  const lines: string[] = [];
  const line = (t: string) => {
    if (t.length > 0) lines.push(t);
  };
  const walk = (list: unknown) => {
    for (const b of Array.isArray(list) ? (list as RawBlock[]) : []) {
      if (!isObj(b)) continue;
      const shown = childrenOf(b, originals);
      const kids = (Array.isArray(shown) ? shown : []) as RawBlock[];
      const id = uuidOf(b.id) ?? b.id;
      const o = overrides[id];
      if (o) {
        if (o.type === 'bookmark' && WEB(str(o.url))) line(str(o.url).trim());
        continue;
      }
      const p = isObj(b[b.type]) ? (b[b.type] as Record<string, unknown>) : {};
      if (RICH_BLOCKS.has(b.type)) {
        line(b.type === 'code' ? plainOf(p.rich_text) : searchText(p.rich_text, refs));
        walk(kids);
      } else if (b.type === 'table') {
        // R4
        const rows = kids.filter((r) => isObj(r) && r.type === 'table_row').map((r) => {
          const cells = (isObj(r.table_row) && Array.isArray(r.table_row.cells) ? r.table_row.cells : []) as unknown[];
          return cells.map((c) => searchText(c, refs)).join('\t');
        });
        line(rows.join('\n'));
      } else if (b.type === 'equation') {
        line(str(p.expression));
      } else if (MEDIA.has(b.type)) {
        // R5, R9
        const kind = str(p.type);
        if (kind !== 'file' && kind !== 'external') line(warning(b.type));
        else {
          const source = kind === 'file' ? str(isObj(p.file) ? p.file.url : '') : str(isObj(p.external) ? p.external.url : '').trim();
          if (source === '') continue;
          if (kind === 'external' && !WEB(source)) line(warning(b.type));
          else line([plainOf(p.caption), str(p.name) || lastSegment(source)].filter(Boolean).join(' '));
        }
      } else if (b.type === 'bookmark' || b.type === 'embed' || b.type === 'link_preview') {
        // R6
        const url = str(p.url).trim();
        if (b.type === 'bookmark' || url !== '') line(WEB(url) ? url : '');
        line(searchText(p.caption, refs));
      } else if (b.type === 'link_to_page') {
        // R7
        const target = (uuidOf(str(p.page_id) || str(p.database_id)) ?? '').toLowerCase();
        if (target === '') line(warning(b.type));
        else if (!refs.page(target)) line(`https://www.notion.so/${target.replace(/-/g, '')}`);
      } else if (SILENT.has(b.type) || b.type === 'synced_block') {
        walk(kids);
      } else if (PAGES.has(b.type)) {
        continue;
      } else {
        // R8: a button names its label; anything else its type (an unsupported block its block_type).
        const inner = b.type === 'unsupported' ? str(p.block_type) : '';
        const type = inner !== '' && inner !== 'unsupported' ? inner : b.type;
        if (type === 'drive') {
          line(DRIVE_PLACEHOLDER);
          walk(kids);
          continue;
        }
        const label = b.type === 'button' ? plainOf(p.rich_text) || str(p.name) || str(p.label) : '';
        line(warning(type, label ? ` Düğmenin adı: «${label}».` : ''));
        walk(kids);
      }
    }
  };
  walk(tree);
  return lines.join('\n').replace(/\u0000/g, '');
}

/** The key the extract stores a Notion-hosted file under: its address without the query, hashed. */
export function sourceKey(url: string): string {
  const q = url.indexOf('?');
  return createHash('sha256')
    .update(q < 0 ? url : url.slice(0, q))
    .digest('hex');
}

/** The Notion-hosted files of a block tree (media blocks with an uploaded file), as their keys. */
export function treeFiles(tree: unknown, originals: Originals = new Map(), out = new Set<string>()): Set<string> {
  for (const b of Array.isArray(tree) ? (tree as RawBlock[]) : []) {
    if (!isObj(b) || PAGES.has(b.type)) continue;
    const p = isObj(b[b.type]) ? (b[b.type] as Record<string, unknown>) : {};
    if (MEDIA.has(b.type) && p.type === 'file' && isObj(p.file) && str(p.file.url)) out.add(sourceKey(str(p.file.url)));
    treeFiles(childrenOf(b, originals), originals, out);
  }
  return out;
}

/** An icon or cover's uploaded file, as its key. */
export function iconFile(v: unknown): string | null {
  return isObj(v) && v.type === 'file' && isObj(v.file) && str(v.file.url) ? sourceKey(str(v.file.url)) : null;
}

/** A page object's `files` property values that Notion hosts, as keys. */
export function propertyFiles(properties: unknown, out = new Set<string>()): Set<string> {
  for (const v of isObj(properties) ? Object.values(properties) : []) {
    if (!isObj(v) || v.type !== 'files' || !Array.isArray(v.files)) continue;
    for (const f of v.files) if (isObj(f) && f.type === 'file' && isObj(f.file) && str(f.file.url)) out.add(sourceKey(str(f.file.url)));
  }
  return out;
}

/** Comment attachments, as keys. */
export function commentFiles(comments: unknown, out = new Set<string>()): Set<string> {
  for (const c of Array.isArray(comments) ? comments : []) {
    for (const a of isObj(c) && Array.isArray(c.attachments) ? c.attachments : []) if (isObj(a) && isObj(a.file) && str(a.file.url)) out.add(sourceKey(str(a.file.url)));
  }
  return out;
}

type RawObj = { id: string; parent?: unknown; in_trash?: boolean; data_sources?: { id: string }[]; [k: string]: unknown };

function readAll(dir: string, kind: string): Map<string, RawObj> {
  const folder = join(dir, 'extract', kind);
  const out = new Map<string, RawObj>();
  if (!existsSync(folder)) return out;
  for (const f of readdirSync(folder).sort()) if (f.endsWith('.json')) out.set(f.slice(0, -5), JSON.parse(readFileSync(join(folder, f), 'utf8')) as RawObj);
  return out;
}

/** What ErNation must hold by the raw extract: kind by ErNation id, and the rows of each data source. */
export type Expected = {
  kinds: Map<string, 'page' | 'database' | 'row'>;
  /** Notion data source → its rows ErNation must hold. */
  rowsOf: Map<string, string[]>;
  /** Linked databases (another database object over data sources the extract has) → the page holding the view. */
  aliases: Map<string, string>;
  /** Plain pages and rows whose body ErNation holds, with their trees. */
  bodies: Map<string, unknown>;
  /** Linked databases → the data sources they show (one linked view each). */
  copies: Map<string, string[]>;
  /** Each ErNation database → the Notion data source it holds. */
  sourceOf: Map<string, string>;
  /** Every ErNation id → the Notion object it came from (a database's second data source → that database). */
  /** `root` (a root's own Notion id) is set on a `root` entry: its space is the root's (P8-R103). */
  parents: Map<string, { kind: 'root' | 'page' | 'database'; id: string | null; root?: string }>;
};

/**
 * The objects ErNation must hold, from the raw extract: every page, database and row Notion has live
 * under a root (not in the trash; reached by the last full read; every ancestor live). A database
 * holds one ErNation database per data source (its own id first, then each data source's id). A
 * linked database (each data source owned by another database object of the extract, or a copy of a
 * data source whose own database is outside it, after the first) holds none: it is a view on its
 * host page, or a page of its own when it is a root.
 */
export function expectedObjects(dir: string, inventory: Inventory): Expected {
  const pages = readAll(dir, 'pages');
  const databases = readAll(dir, 'databases');
  const sources = new Map<string, RawObj>();
  for (const ds of readAll(dir, 'data_sources').values()) sources.set(uuidOf(ds.id) ?? ds.id, ds);
  const trees = readAll(dir, 'blocks') as unknown as Map<string, unknown>;
  const reachedPath = join(dir, 'report', 'extract-reached.json');
  const reached = existsSync(reachedPath) ? (JSON.parse(readFileSync(reachedPath, 'utf8')) as { since?: string | null; pages?: string[]; databases?: string[]; rows?: string[] }) : null;
  const full = reached !== null && !reached.since;
  const reachedIds = new Set([...(reached?.pages ?? []), ...(reached?.databases ?? []), ...(reached?.rows ?? [])]);
  const roots = new Set(inventory.roots.map((r) => r.id));
  const blockOwner = new Map<string, string>();
  const eachTree = (owner: string, list: unknown) => {
    for (const b of Array.isArray(list) ? (list as RawBlock[]) : []) {
      if (!isObj(b)) continue;
      blockOwner.set(uuidOf(b.id) ?? b.id, owner);
      eachTree(owner, b.children);
    }
  };
  for (const [owner, tree] of trees) eachTree(owner, tree);
  const ownerDb = (ds: RawObj) => {
    const raw = isObj(ds.parent) ? str(ds.parent.database_id) : '';
    return uuidOf(raw) ?? raw;
  };
  const isRow = (p: RawObj) => isObj(p.parent) && (p.parent.type === 'data_source_id' || p.parent.type === 'database_id');
  const rowSource = (p: RawObj) => {
    const raw = isObj(p.parent) ? str(p.parent.data_source_id) : '';
    return uuidOf(raw) ?? raw;
  };

  // Linked databases (the same rule the load applies, read here from the raw objects).
  const copies = new Map<string, string[]>();
  const orphans = new Map<string, string[]>();
  /** A partial copy (P8-R103) → the data sources an extracted original holds: it is a database over the others. */
  const partial = new Map<string, Set<string>>();
  for (const db of databases.values()) {
    const refs = (db.data_sources ?? []).map((r) => sources.get(uuidOf(r.id) ?? r.id));
    if (refs.length === 0 || refs.some((x) => !x)) continue;
    if (refs.some((x) => ownerDb(x!) === db.id)) continue;
    const held = refs.map((x) => (databases.get(ownerDb(x!))?.data_sources ?? []).some((r) => (uuidOf(r.id) ?? r.id) === (uuidOf(x!.id) ?? x!.id)));
    if (held.every(Boolean)) copies.set(db.id, refs.map((x) => uuidOf(x!.id) ?? x!.id));
    else if (held.some(Boolean)) partial.set(db.id, new Set(refs.filter((_, i) => held[i]).map((x) => uuidOf(x!.id) ?? x!.id)));
    else if (refs.length === 1) orphans.set(uuidOf(refs[0]!.id) ?? refs[0]!.id, [...(orphans.get(uuidOf(refs[0]!.id) ?? refs[0]!.id) ?? []), db.id]);
  }
  for (const [ds, group] of orphans) {
    if (group.length < 2) continue;
    const host = group.find((d) => roots.has(d)) ?? [...group].sort()[0]!;
    for (const d of group) if (d !== host) copies.set(d, [ds]);
  }

  const parentOf = (o: RawObj): string | null => {
    const p = isObj(o.parent) ? o.parent : {};
    if (p.type === 'page_id') return uuidOf(str(p.page_id)) ?? null;
    if (p.type === 'block_id') {
      const b = uuidOf(str(p.block_id));
      return b ? (blockOwner.get(b) ?? null) : null;
    }
    if (p.type === 'data_source_id' || p.type === 'database_id') {
      const ds = rowSource(o);
      // A row lives with the database object that holds its data source (not a linked copy).
      for (const db of databases.values()) {
        if (copies.has(db.id) || partial.get(db.id)?.has(ds)) continue;
        if ((db.data_sources ?? []).some((r) => (uuidOf(r.id) ?? r.id) === ds)) return db.id;
      }
      return null;
    }
    return null;
  };
  const memo = new Map<string, boolean>();
  const live = (id: string, depth = 0): boolean => {
    const hit = memo.get(id);
    if (hit !== undefined) return hit;
    const o = pages.get(id) ?? databases.get(id);
    let ok = false;
    if (o && o.in_trash !== true && depth < 200 && (!full || reachedIds.has(id))) {
      if (roots.has(id)) ok = true;
      else {
        const parent = parentOf(o);
        ok = parent !== null && live(parent, depth + 1);
      }
    }
    memo.set(id, ok);
    return ok;
  };

  const kinds = new Map<string, 'page' | 'database' | 'row'>();
  const rowsOf = new Map<string, string[]>();
  const bodies = new Map<string, unknown>();
  for (const p of pages.values()) {
    if (!live(p.id)) continue;
    if (isRow(p)) {
      kinds.set(p.id, 'row');
      const ds = rowSource(p);
      rowsOf.set(ds, [...(rowsOf.get(ds) ?? []), p.id]);
    } else kinds.set(p.id, 'page');
    if (trees.has(p.id)) bodies.set(p.id, trees.get(p.id));
  }
  const aliases = new Map<string, string>();
  const sourceOf = new Map<string, string>();
  for (const db of databases.values()) {
    if (!live(db.id)) continue;
    if (copies.has(db.id)) {
      if (roots.has(db.id)) {
        kinds.set(db.id, 'page');
        bodies.set(db.id, []);
      } else {
        const host = blockOwner.get(db.id) ?? parentOf(db);
        if (host) aliases.set(db.id, host);
      }
      continue;
    }
    const leftOut = partial.get(db.id);
    (db.data_sources ?? []).filter((r) => !leftOut?.has(uuidOf(r.id) ?? r.id)).forEach((r, i) => {
      const ern = i === 0 ? db.id : (uuidOf(r.id) ?? r.id);
      kinds.set(ern, 'database');
      sourceOf.set(ern, uuidOf(r.id) ?? r.id);
    });
  }
  // Where each object sits in ErNation: under its Notion parent (a block's page; a row's database by
  // its data source: the first data source keeps the database's id, the others their own), a root at
  // the top of its space.
  const ernOfSource = (ds: string): string => {
    for (const db of databases.values()) {
      if (copies.has(db.id) || partial.get(db.id)?.has(ds)) continue;
      const left = partial.get(db.id);
      const refs = (db.data_sources ?? []).filter((r) => !left?.has(uuidOf(r.id) ?? r.id));
      const i = refs.findIndex((r) => (uuidOf(r.id) ?? r.id) === ds);
      if (i >= 0) return i === 0 ? db.id : ds;
    }
    return ds;
  };
  const parents = new Map<string, { kind: 'root' | 'page' | 'database'; id: string | null; root?: string }>();
  for (const [id, kind] of kinds) {
    const o = pages.get(id) ?? databases.get(id);
    if (roots.has(id)) parents.set(id, { kind: 'root', id: null, root: id });
    else if (kind === 'row' && o) parents.set(id, { kind: 'database', id: ernOfSource(rowSource(o)) });
    else if (o) parents.set(id, { kind: 'page', id: parentOf(o) });
    else {
      // A database's second data source: where its database is.
      const owner = [...databases.values()].find((d) => (d.data_sources ?? []).some((r) => (uuidOf(r.id) ?? r.id) === id));
      if (owner) parents.set(id, roots.has(owner.id) ? { kind: 'root', id: null, root: owner.id } : { kind: 'page', id: parentOf(owner) });
    }
  }
  return { kinds, rowsOf, aliases, bodies, copies, sourceOf, parents };
}

// --- Block structure, text, links and states (P8-R103) ------------------------------------------------
// The body is compared as a list of block signatures in document order: depth, the Notion type ErNation
// shows for it, its text as runs of text and annotation flags (links by address, mentions by what they
// name), a to-do's state, a bookmark's or link block's target, an equation, a media caption and name.
// Raw side: Notion's block JSON with the rules S1–S9; ErNation side: its Notion-shaped read-back.
//   S1 heading_4 shows as heading_3; a mermaid code block, a table of contents and a breadcrumb show as
//      `unsupported` (ErNation's Notion shape has none of them); a code block's text is one plain run;
//   S2 a synced block and a template show their children in their place (R10);
//   S3 an embed or link preview with an address is a bookmark; its caption (a bookmark's too) is a
//      paragraph after it;
//   S4 a block ErNation cannot hold, an unknown or refused media payload are a callout with the
//      import's warning; an empty media placeholder is nothing (R8, R9);
//   S5 a link block to a page ErNation lacks is a paragraph linking to the page's notion.so address;
//   S6 a database block ErNation has no database for shows as a child page; a linked database shows as
//      one `unsupported` block per data source;
//   S7 a callout's text colour is the colour of every run that has none;
//   S8 a media caption is one plain run; a file block names its file;
//   S9 a mention is compared by what it names (a user by the people map, a page by id, a date by its
//      stored date), never by its label;
//  S10 a column list nested in a column gives its columns' blocks in that column (the editor has no
//      nested columns); an empty column holds an empty paragraph; a list of one column is its blocks.

type Run = [string, string];
const mergeRuns = (pieces: { text: string; marks: string }[]): Run[] => {
  const out: Run[] = [];
  for (const p of pieces) {
    const text = p.marks.startsWith('mention=') ? '' : p.text;
    if (text === '' && !p.marks.startsWith('mention=')) continue;
    const last = out[out.length - 1];
    if (last && last[1] === p.marks && !p.marks.startsWith('mention=')) last[0] += text;
    else out.push([text, p.marks]);
  }
  return out;
};
const dateKey = (start: string, tz: string) => (mentionDate(start, tz) ?? start).slice(0, 16);

/** Notion rich text (raw) as runs for the structure: S9. */
function rawRuns(rt: unknown, refs: RawRefs, tint?: string): Run[] {
  return mergeRuns(
    rawPieces(rt, refs).map((p) => {
      let marks = p.marks;
      if (marks.startsWith('mention=date:')) marks = `mention=date:${marks.slice(13).slice(0, 16)}`;
      if (tint && !marks.startsWith('mention=') && marks !== 'equation' && !/textColor=/.test(marks)) marks = [...marks.split(',').filter(Boolean), `textColor=${tint}`].sort().join(',');
      return { text: p.text, marks };
    }),
  );
}

/** ErNation's Notion-shaped rich text as runs. */
function ernRuns(rt: unknown, tz: string): Run[] {
  const pieces: { text: string; marks: string }[] = [];
  for (const item of Array.isArray(rt) ? rt : []) {
    if (!isObj(item)) continue;
    if (item.type === 'mention' && isObj(item.mention)) {
      const m = item.mention;
      const kind = str(m.type);
      const inner = isObj(m[kind]) ? (m[kind] as Record<string, unknown>) : {};
      if (kind === 'date') pieces.push({ text: '', marks: `mention=date:${dateKey(str(inner.start), tz)}` });
      else pieces.push({ text: '', marks: `mention=${kind}:${str(inner.id)}` });
      continue;
    }
    if (item.type === 'equation') {
      pieces.push({ text: str(isObj(item.equation) ? item.equation.expression : '') || str(item.plain_text), marks: 'equation' });
      continue;
    }
    const href = str(item.href) || (isObj(item.text) && isObj(item.text.link) ? str(item.text.link.url) : '');
    pieces.push({ text: str(item.plain_text) || (isObj(item.text) ? str(item.text.content) : ''), marks: marksOf(item.annotations, href ? [`link=${href}`] : []) });
  }
  return mergeRuns(pieces);
}

const sig = (depth: number, type: string, extra: unknown = null) => `${depth}|${type}|${JSON.stringify(extra)}`;
const plainRun = (text: string): Run[] => (text === '' ? [] : [[text, '']]);

/** What the raw structure reader needs beyond RawRefs: linked databases, databases ErNation has. */
export type StructureCtx = { refs: RawRefs; overrides: Overrides; originals: Originals; copies: ReadonlyMap<string, string[]>; databases: ReadonlySet<string> };

/** The raw body as block signatures (S1–S9). */
export function rawStructure(tree: unknown, sc: StructureCtx): string[] {
  const out: string[] = [];
  const { refs } = sc;
  const walk = (list: unknown, depth: number) => {
    for (const b of Array.isArray(list) ? (list as RawBlock[]) : []) {
      if (!isObj(b)) continue;
      const id = uuidOf(b.id) ?? b.id;
      const shown = childrenOf(b, sc.originals);
      const kids = Array.isArray(shown) ? shown : [];
      const p = isObj(b[b.type]) ? (b[b.type] as Record<string, unknown>) : {};
      const o = sc.overrides[id];
      if (o) {
        if (o.type === 'bookmark') out.push(sig(depth, 'bookmark', WEB(str(o.url)) ? str(o.url).trim() : ''));
        else if (o.type === 'linked_view') out.push(sig(depth, 'unsupported'));
        continue;
      }
      const copy = sc.copies.get(id);
      if (copy && b.type === 'child_database') {
        for (let i = 0; i < copy.length; i++) out.push(sig(depth, 'unsupported'));
        continue;
      }
      const color = str(p.color);
      switch (b.type) {
        case 'paragraph':
        case 'bulleted_list_item':
        case 'numbered_list_item':
        case 'toggle':
        case 'quote':
          out.push(sig(depth, b.type, rawRuns(p.rich_text, refs)));
          walk(kids, depth + 1);
          break;
        case 'callout':
          out.push(sig(depth, 'callout', rawRuns(p.rich_text, refs, COLORS.has(color) ? color : undefined)));
          walk(kids, depth + 1);
          break;
        case 'to_do':
          out.push(sig(depth, 'to_do', { checked: p.checked === true, runs: rawRuns(p.rich_text, refs) }));
          walk(kids, depth + 1);
          break;
        case 'heading_1':
        case 'heading_2':
        case 'heading_3':
        case 'heading_4':
          out.push(sig(depth, b.type === 'heading_4' ? 'heading_3' : b.type, rawRuns(p.rich_text, refs)));
          walk(kids, depth + 1);
          break;
        case 'code':
          if (str(p.language).toLowerCase() === 'mermaid') out.push(sig(depth, 'unsupported'));
          else out.push(sig(depth, 'code', plainRun(plainOf(p.rich_text))));
          break;
        case 'equation':
          out.push(sig(depth, 'equation', str(p.expression)));
          break;
        case 'divider':
          out.push(sig(depth, 'divider'));
          break;
        case 'table_of_contents':
        case 'breadcrumb':
          out.push(sig(depth, 'unsupported'));
          break;
        case 'table': {
          const rows = kids.filter((r) => isObj(r) && r.type === 'table_row');
          out.push(sig(depth, 'table'));
          for (const r of rows) {
            const cells = (isObj(r.table_row) && Array.isArray(r.table_row.cells) ? r.table_row.cells : []) as unknown[];
            out.push(sig(depth + 1, 'table_row', cells.map((c) => rawRuns(c, refs))));
          }
          break;
        }
        case 'column_list': {
          // S10: a column list of two or more columns; each column's own column lists give their
          // columns' blocks in its place, an empty column an empty paragraph; fewer than two columns
          // give their blocks in place; other blocks under the list follow it.
          const cols = kids.filter((c) => isObj(c) && c.type === 'column') as RawBlock[];
          const others = kids.filter((c) => !(isObj(c) && c.type === 'column'));
          if (cols.length < 2) for (const c of cols) walk(flattenColumns(childrenOf(c, sc.originals), sc.originals), depth);
          else {
            out.push(sig(depth, 'column_list'));
            for (const c of cols) {
              out.push(sig(depth + 1, 'column'));
              const inner = flattenColumns(childrenOf(c, sc.originals), sc.originals);
              if (inner.length === 0) out.push(sig(depth + 2, 'paragraph', []));
              else walk(inner, depth + 2);
            }
          }
          walk(others, depth);
          break;
        }
        case 'column':
          // A column outside a column list: its blocks in its place.
          walk(kids, depth);
          break;
        case 'synced_block':
        case 'template':
          walk(kids, depth);
          break;
        case 'child_page':
          out.push(sig(depth, 'child_page'));
          break;
        case 'child_database':
          out.push(sig(depth, sc.databases.has(id) ? 'child_database' : 'child_page'));
          break;
        case 'link_to_page': {
          const target = (uuidOf(str(p.page_id) || str(p.database_id)) ?? '').toLowerCase();
          if (target === '') out.push(sig(depth, 'callout', plainRun(warning(b.type))));
          else if (refs.page(target)) out.push(sig(depth, 'link_to_page', refs.resolve(target)));
          else {
            const href = `https://www.notion.so/${target.replace(/-/g, '')}`;
            out.push(sig(depth, 'paragraph', [[href, `link=${href}`]]));
          }
          break;
        }
        case 'bookmark':
        case 'embed':
        case 'link_preview': {
          const url = str(p.url).trim();
          if (b.type === 'bookmark' || url !== '') out.push(sig(depth, 'bookmark', WEB(url) ? url : ''));
          const caption = rawRuns(p.caption, refs);
          if (caption.length > 0) out.push(sig(depth, 'paragraph', caption));
          break;
        }
        default: {
          if (MEDIA.has(b.type)) {
            const kind = str(p.type);
            const source = kind === 'file' ? str(isObj(p.file) ? p.file.url : '') : kind === 'external' ? str(isObj(p.external) ? p.external.url : '').trim() : '';
            if (kind !== 'file' && kind !== 'external') out.push(sig(depth, 'callout', plainRun(warning(b.type))));
            else if (source === '') continue;
            else if (kind === 'external' && !WEB(source)) out.push(sig(depth, 'callout', plainRun(warning(b.type))));
            else out.push(sig(depth, b.type, { caption: plainRun(plainOf(p.caption)), ...(b.type === 'file' ? { name: str(p.name) || lastSegment(source) } : {}) }));
            continue;
          }
          const inner = b.type === 'unsupported' ? str(p.block_type) : '';
          const type = inner !== '' && inner !== 'unsupported' ? inner : b.type;
          if (type === 'drive') {
            out.push(sig(depth, 'paragraph', plainRun(DRIVE_PLACEHOLDER)));
            out.push(sig(depth, 'bookmark', ''));
            walk(kids, depth);
            continue;
          }
          const label = b.type === 'button' ? plainOf(p.rich_text) || str(p.name) || str(p.label) : '';
          out.push(sig(depth, 'callout', plainRun(warning(type, label ? ` Düğmenin adı: «${label}».` : ''))));
          walk(kids, depth + 1);
        }
      }
    }
  };
  walk(tree, 0);
  return out;
}

const EMPTY_PARAGRAPH: RawBlock = { id: '', type: 'paragraph', paragraph: { rich_text: [] }, children: [] };

/** A column's blocks as the import keeps them (S10): a column list among them gives its columns' blocks. */
function flattenColumns(list: unknown, originals: Originals): RawBlock[] {
  const out: RawBlock[] = [];
  for (const x of Array.isArray(list) ? (list as RawBlock[]) : []) {
    if (!isObj(x)) continue;
    if (x.type !== 'column_list') {
      out.push(x);
      continue;
    }
    const kids = (Array.isArray(x.children) ? x.children : []) as RawBlock[];
    const cols = kids.filter((c) => isObj(c) && c.type === 'column');
    for (const c of cols) {
      const inner = flattenColumns(childrenOf(c, originals), originals);
      out.push(...(inner.length === 0 && cols.length >= 2 ? [EMPTY_PARAGRAPH] : inner));
    }
    out.push(...kids.filter((c) => !(isObj(c) && c.type === 'column')));
  }
  return out;
}

/** ErNation's Notion-shaped body (the read-back) as block signatures. */
export function ernStructure(tree: unknown, tz: string): string[] {
  const out: string[] = [];
  const walk = (list: unknown, depth: number) => {
    for (const b of Array.isArray(list) ? (list as RawBlock[]) : []) {
      if (!isObj(b)) continue;
      const p = isObj(b[b.type]) ? (b[b.type] as Record<string, unknown>) : {};
      const kids = Array.isArray(b.children) ? b.children : [];
      switch (b.type) {
        case 'to_do':
          out.push(sig(depth, 'to_do', { checked: p.checked === true, runs: ernRuns(p.rich_text, tz) }));
          walk(kids, depth + 1);
          break;
        case 'code':
          out.push(sig(depth, 'code', plainRun((Array.isArray(p.rich_text) ? p.rich_text : []).map((i) => (isObj(i) ? str(i.plain_text) : '')).join(''))));
          break;
        case 'equation':
          out.push(sig(depth, 'equation', str(p.expression)));
          break;
        case 'divider':
        case 'unsupported':
        case 'child_page':
        case 'child_database':
          out.push(sig(depth, b.type));
          break;
        case 'table':
          out.push(sig(depth, 'table'));
          for (const r of kids) {
            const cells = (isObj(r.table_row) && Array.isArray(r.table_row.cells) ? r.table_row.cells : []) as unknown[];
            out.push(sig(depth + 1, 'table_row', cells.map((c) => ernRuns(c, tz))));
          }
          break;
        case 'column_list':
        case 'column':
          out.push(sig(depth, b.type));
          walk(kids, depth + 1);
          break;
        case 'link_to_page':
          out.push(sig(depth, 'link_to_page', str(p.page_id) || str(p.database_id)));
          break;
        case 'bookmark':
          out.push(sig(depth, 'bookmark', str(p.url)));
          break;
        default:
          if (MEDIA.has(b.type)) {
            const caption = (Array.isArray(p.caption) ? p.caption : []).map((i) => (isObj(i) ? str(i.plain_text) : '')).join('');
            out.push(sig(depth, b.type, { caption: plainRun(caption), ...(b.type === 'file' ? { name: str(p.name) } : {}) }));
            continue;
          }
          out.push(sig(depth, b.type, ernRuns(p.rich_text, tz)));
          walk(kids, depth + 1);
      }
    }
  };
  walk(tree, 0);
  return out;
}

/** A comment as compared (P8-R103): its author (ErNation id) and its text as ErNation keeps it. */
export function rawCommentText(c: unknown, refs: RawRefs): string {
  if (!isObj(c)) return '';
  const lines = [searchText(c.rich_text, refs)];
  for (const a of Array.isArray(c.attachments) ? c.attachments : []) if (isObj(a) && isObj(a.file)) lines.push(lastSegment(str(a.file.url)));
  return lines.filter((l) => l !== '').join('\n');
}
