// Notion block trees (REST API, Notion-Version 2025-09-03, children fetched by Task 7's extract)
// → ErNation's BlockNote blocks (Plan 8 Task 9), with Notion's block ids kept. Plan 7's write-side
// fromNotionBlocks is not on this base, so the whole read-side mapping lives here. A block with no
// ErNation form is never dropped silently: an inventory override decides, or it becomes a warning
// callout that keeps its id and children, and it is reported.
import { BLOCK_SPECS, type Block, type BlockType, type FullView, type InlineContent, type StyledText, type TableCell, type TableContent } from '@ernation/shared';
import { calloutIcon, fileSourceKey, type NotionIcon } from './icons';
import { fitViewSet, linkedViewId, MAX_LINKED_VIEWS_ON_PAGE, uuidv5, type LinkedViewRecord } from './linked-views';
import { notionColor, plainText, report, safeHref, transformRichText, type NotionRichTextItem, type ReportKey, type RichTextCtx } from './rich-text';

/**
 * A Notion block with its children (Task 7's NotionBlockTree). The type's own fields sit under the
 * key named by `type` (`paragraph: { rich_text, color }`), as Notion returns them.
 */
export type NotionBlockTree = { object?: 'block'; id: string; type: string; has_children?: boolean; children: NotionBlockTree[] };

/** Task 7's `Inventory['overrides']`: what the user decided for a block the API cannot read. */
/** `data_source_ids`: a linked database over several data sources: one linked view per data source (P8-R99). */
export type BlockOverrides = Readonly<Record<string, { type: 'linked_view'; data_source_id: string; data_source_ids?: string[]; view?: object } | { type: 'bookmark'; url: string } | { type: 'drop' }>>;

/**
 * What transformBlocks reads besides Task 8's TransformCtx (a TransformCtx is a RichTextCtx with
 * these maps). `pageId`: the page (or row) whose body this is. `overrides`, `views`: Task 7's
 * `Inventory.overrides` and `Inventory.views`. `inlineDatabases`: the ids of databases Notion shows
 * inline (`is_inline`). `synced`: original synced blocks of the extract by id, for references to an
 * original on another page. `viewsOf(defs, databaseId)`: Task 8's
 * `transformViews(defs, 'mcp', schema of databaseId, ctx)`.
 */
export type BlocksCtx = RichTextCtx & {
  dataSources: ReadonlyMap<string, { databaseId: string }>;
  overrides: BlockOverrides;
  views?: Readonly<Record<string, object[]>>;
  inlineDatabases: ReadonlySet<string>;
  synced?: ReadonlyMap<string, NotionBlockTree>;
  viewsOf(defs: object[] | null, databaseId: string): FullView[];
};

/** Notion's block types with no ErNation form and the report key of each; any other unknown type is `block:unsupported`. */
/** The label before a Google Drive placeholder (P8-R108); the web app keeps no i18n for imported content, so Turkish like the other import notices. */
export const DRIVE_PLACEHOLDER = "Google Drive bağlantısı — Notion'dan taşınamadı, buraya ekleyin";

const UNSUPPORTED: Readonly<Record<string, ReportKey>> = {
  button: 'block:button',
  unsupported: 'block:unsupported',
  ai_block: 'block:ai',
  meeting_notes: 'block:meeting_notes',
  transcription: 'block:transcription',
  tab: 'block:tab',
  form: 'block:form',
};

/**
 * The code block's languages (BlockNote's code-block package, as web/src/editor/blocks/languages.ts
 * reads them) by Notion's language names and the package's own keys and aliases.
 */
const CODE_LANGUAGES: Readonly<Record<string, string>> = {
  'plain text': 'text', text: 'text', c: 'c', 'c++': 'cpp', cpp: 'cpp', 'c#': 'csharp', csharp: 'csharp', css: 'css', glsl: 'glsl',
  graphql: 'graphql', haml: 'haml', html: 'html', markup: 'html', java: 'java', javascript: 'javascript', json: 'json', julia: 'julia',
  less: 'less', markdown: 'markdown', php: 'php', python: 'python', r: 'r', sass: 'sass', scss: 'scss', shell: 'shellscript',
  bash: 'shellscript', sql: 'sql', typescript: 'typescript', xml: 'xml', yaml: 'yaml', haskell: 'haskell',
  latex: 'latex', lua: 'lua', ruby: 'ruby', rust: 'rust', scala: 'scala', swift: 'swift', kotlin: 'kotlin', 'objective-c': 'objective-c',
  webassembly: 'wasm', wasm: 'wasm', jsx: 'jsx', tsx: 'tsx', vue: 'vue', svelte: 'svelte', regex: 'regexp',
};

const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const payloadOf = (b: NotionBlockTree): Record<string, unknown> => obj((b as unknown as Record<string, unknown>)[b.type]);
const richOf = (p: Record<string, unknown>): NotionRichTextItem[] => (Array.isArray(p.rich_text) ? (p.rich_text as NotionRichTextItem[]) : []);
const run = (text: string): StyledText[] => (text === '' ? [] : [{ type: 'text', text, styles: {} }]);

/** A block of `type` with its spec's props (unknown keys left out, as parseBlocks would) and content. */
export function mk(type: BlockType, id: string, props: Record<string, string | number | boolean | undefined>, content?: InlineContent[] | TableContent, children: Block[] = []): Block {
  const spec = BLOCK_SPECS[type];
  const p: Block['props'] = { ...spec.props };
  for (const [k, v] of Object.entries(props)) if (v !== undefined && Object.hasOwn(spec.props, k)) p[k] = v;
  const out: Block = { id, type, props: p, children };
  if (spec.content === 'inline') out.content = Array.isArray(content) ? content : [];
  else if (spec.content === 'table' && content) out.content = content;
  return out;
}

/** The last path segment of an address, decoded: the name Notion shows for an uploaded file. */
export function fileName(url: string): string {
  const path = url.split(/[?#]/)[0] ?? '';
  const last = path.slice(path.lastIndexOf('/') + 1);
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

const isWebUrl = (u: string) => /^https?:\/\//i.test(u.trim()) && safeHref(u);

/** Inline content with `color` as the text colour of every run that has none (a callout's text colour, which its box cannot hold). */
function tint(content: InlineContent[], color: string): InlineContent[] {
  const run1 = (r: StyledText): StyledText => (r.styles.textColor ? r : { ...r, styles: { ...r.styles, textColor: color } });
  return content.map((i) => (i.type === 'text' ? run1(i) : i.type === 'link' ? { ...i, content: i.content.map(run1) } : i));
}

class Walk {
  readonly linkedViews: LinkedViewRecord[] = [];
  private linked = 0;
  private readonly originals = new Map<string, NotionBlockTree>();
  /** Original synced blocks being copied (a reference inside its own original is not copied again). */
  private readonly copying: string[] = [];

  constructor(private readonly ctx: BlocksCtx) {}

  /** Indexes the original synced blocks of the tree, so a reference before its original finds it. */
  index(list: readonly NotionBlockTree[]): void {
    for (const b of list) {
      if (b.type === 'synced_block' && !payloadOf(b).synced_from) this.originals.set(b.id.toLowerCase(), b);
      this.index(b.children);
    }
  }

  /** `ids` gives the ErNation id of a Notion block id: itself, or a copy's derived id. */
  list(list: readonly NotionBlockTree[], ids: (notionId: string) => string, inCopy: boolean): Block[] {
    return list.flatMap((b) => this.block(b, ids, inCopy));
  }

  private rich(p: Record<string, unknown>): InlineContent[] {
    return transformRichText(richOf(p), this.ctx);
  }

  private warning(id: string, typeName: string, children: Block[], extra = ''): Block {
    const text = `Notion'daki «${typeName}» bloğu taşınamadı.${extra}`;
    return mk('callout', id, { icon: '⚠️', backgroundColor: 'yellow' }, run(text), children);
  }

  private unsupported(b: NotionBlockTree, id: string, ids: (n: string) => string, inCopy: boolean): Block[] {
    const children = this.list(b.children, ids, inCopy);
    if (b.type === 'button') {
      // The button's actions are not in the API: its label stays, the user rebuilds it as ErNation's Button block (F49).
      const p = payloadOf(b);
      const label = plainText(richOf(p)) || str(p.name) || str(p.label);
      report(this.ctx, 'block:button', b.id, 'button');
      return [this.warning(id, 'button', children, label ? ` Düğmenin adı: «${label}».` : '')];
    }
    // The API names what it cannot give in `unsupported.block_type` (a Google Drive block is `drive`).
    const inner = b.type === 'unsupported' ? str(payloadOf(b).block_type) : '';
    const type = inner !== '' && inner !== 'unsupported' ? inner : b.type;
    if (type === 'drive') {
      // P8-R108: the API gives no address, so the block becomes a labelled, empty bookmark the game designer fills in.
      report(this.ctx, 'block:drive', b.id, 'drive');
      return [mk('paragraph', uuidv5(`${id}:drive`), {}, run(DRIVE_PLACEHOLDER)), mk('bookmark', id, { url: '' }), ...children];
    }
    report(this.ctx, Object.hasOwn(UNSUPPORTED, type) && type !== 'button' ? UNSUPPORTED[type]! : 'block:unsupported', b.id, type);
    return [this.warning(id, type, children)];
  }

  private override(b: NotionBlockTree, id: string): Block[] | null {
    const o = Object.hasOwn(this.ctx.overrides, b.id) ? this.ctx.overrides[b.id] : undefined;
    if (!o) return null;
    if (o.type === 'drop') return [];
    if (o.type === 'bookmark') return [mk('bookmark', id, { url: this.webUrl(o.url, b.id) })];
    const sources = o.data_source_ids && o.data_source_ids.length > 0 ? o.data_source_ids : [o.data_source_id];
    const out: Block[] = [];
    for (const [n, ds] of sources.entries()) {
      // The first data source keeps the block's id; another one gets an id of its own, stable per source.
      const blockId = n === 0 ? id : uuidv5(`${id}:source:${ds}`);
      const database = this.ctx.dataSources.get(ds)?.databaseId;
      if (!database) {
        report(this.ctx, 'block:unsupported', b.id, 'linked_view');
        out.push(this.warning(blockId, 'linked_view', []));
        continue;
      }
      if (this.linked >= MAX_LINKED_VIEWS_ON_PAGE) {
        report(this.ctx, 'linked_view:cut', b.id, 'page');
        out.push(this.warning(blockId, 'linked_view', []));
        continue;
      }
      this.linked++;
      const linkId = linkedViewId(this.ctx.pageId, blockId);
      const listed = this.ctx.views && Object.hasOwn(this.ctx.views, b.id) ? this.ctx.views[b.id] : undefined;
      const all = listed ?? (o.view ? [o.view] : null);
      // Views that name a data source go with it; with several sources, one naming none goes with the first.
      const defs = all === null || sources.length === 1 ? all : all.filter((v) => {
        const named = (v as { data_source_id?: unknown }).data_source_id;
        return typeof named === 'string' ? named.toLowerCase().replace(/-/g, '') === ds.toLowerCase().replace(/-/g, '') : n === 0;
      });
      const fitted = fitViewSet(this.ctx.viewsOf(defs, database));
      if (fitted.cut) report(this.ctx, 'linked_view:cut', b.id, 'views');
      this.linkedViews.push({ kind: 'linked_view', id: linkId, host: this.ctx.pageId, block: blockId, database, views: fitted.views, hash: '' });
      out.push(mk('database', blockId, { databaseId: database, linkId }));
    }
    return out;
  }

  /** An http(s) address a bookmark keeps, else '' — reported `link:unsafe` when an address was there. */
  private webUrl(raw: string, object: string): string {
    const u = raw.trim();
    if (isWebUrl(u)) return u;
    if (u !== '') report(this.ctx, 'link:unsafe', object);
    return '';
  }

  /** A bookmark, and its Notion caption (which a bookmark cannot hold) as the paragraph after it. */
  private bookmark(b: NotionBlockTree, id: string, url: string): Block[] {
    const caption = transformRichText((payloadOf(b).caption as NotionRichTextItem[] | undefined) ?? [], this.ctx);
    const out = [mk('bookmark', id, { url: this.webUrl(url, b.id) })];
    if (caption.length > 0) out.push(mk('paragraph', uuidv5(`${id}:caption`), {}, caption));
    return out;
  }

  private media(type: BlockType, b: NotionBlockTree, id: string): Block[] {
    const p = payloadOf(b);
    const kind = str(p.type);
    if (kind !== 'file' && kind !== 'external') {
      // A payload type the import does not know (review 6): its file is not carried, never "empty".
      report(this.ctx, 'block:media_unknown', b.id, `${b.type}:${kind || '?'}`);
      return [this.warning(id, b.type, [])];
    }
    const source = kind === 'file' ? str(obj(p.file).url) : str(obj(p.external).url).trim();
    if (source === '') {
      // An empty placeholder: no file and no address, nothing to lose (P8-R95 e).
      report(this.ctx, 'block:empty_media', b.id, b.type);
      return [];
    }
    const url = kind === 'file' ? `ernfile:${fileSourceKey(source)}` : isWebUrl(source) ? source : '';
    if (url === '') {
      // An address the import refuses: lost, so loud (review 6).
      report(this.ctx, 'link:unsafe', b.id);
      return [this.warning(id, b.type, [])];
    }
    return [mk(type, id, { url, name: str(p.name) || fileName(source), caption: plainText(p.caption as NotionRichTextItem[]) })];
  }

  private code(b: NotionBlockTree, id: string): Block[] {
    const p = payloadOf(b);
    const source = plainText(richOf(p));
    const language = str(p.language).toLowerCase();
    if (language === 'mermaid') return [mk('mermaid', id, { source })];
    const known = Object.hasOwn(CODE_LANGUAGES, language) ? CODE_LANGUAGES[language] : undefined;
    if (!known && language !== '') report(this.ctx, 'code:language', b.id, language);
    return [mk('codeBlock', id, { language: known ?? 'text', caption: plainText(p.caption as NotionRichTextItem[]) }, run(source))];
  }

  private table(b: NotionBlockTree, id: string): Block {
    const p = payloadOf(b);
    const rows = b.children.filter((r) => r.type === 'table_row').map((r) => (Array.isArray(payloadOf(r).cells) ? (payloadOf(r).cells as NotionRichTextItem[][]) : []));
    const width = Math.max(1, Number(p.table_width) || 0, ...rows.map((r) => r.length));
    const cell = (rt: NotionRichTextItem[] | undefined): TableCell => ({
      type: 'tableCell',
      props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left', colspan: 1, rowspan: 1 },
      content: transformRichText(rt ?? [], this.ctx),
    });
    const content: TableContent = {
      type: 'tableContent',
      columnWidths: Array.from({ length: width }, () => null),
      rows: (rows.length > 0 ? rows : [[]]).map((r) => ({ cells: Array.from({ length: width }, (_, i) => cell(r[i])) })),
    };
    if (p.has_column_header === true) content.headerRows = 1;
    if (p.has_row_header === true) content.headerCols = 1;
    return mk('table', id, {}, content);
  }

  /** A column list: Notion's width ratios as BlockNote widths (ratio × columns, so equal columns are 1 each). */
  private columns(b: NotionBlockTree, id: string, ids: (n: string) => string, inCopy: boolean): Block[] {
    const cols = b.children.filter((c) => c.type === 'column');
    const others = this.list(b.children.filter((c) => c.type !== 'column'), ids, inCopy);
    const out = cols.map((c) => {
      const colId = ids(c.id.toLowerCase());
      // A column holds no layout block: a nested column list gives its columns' blocks in order.
      let inner = this.list(c.children, ids, inCopy).flatMap((x) => (x.type === 'columnList' ? x.children.flatMap((col) => col.children) : [x]));
      if (inner.length === 0) inner = [mk('paragraph', uuidv5(`${colId}:empty`), {}, [])];
      const ratio = Number(payloadOf(c).width_ratio);
      const width = Number.isFinite(ratio) && ratio > 0 ? Math.round(ratio * cols.length * 10_000) / 10_000 : 1;
      return mk('column', colId, { width }, undefined, inner);
    });
    if (out.length < 2) return [...out.flatMap((c) => c.children), ...others];
    return [mk('columnList', id, {}, undefined, out), ...others];
  }

  private synced(b: NotionBlockTree, id: string, ids: (n: string) => string, inCopy: boolean): Block[] {
    const from = obj(payloadOf(b).synced_from);
    // The original: its children in its place, with their own ids.
    if (!payloadOf(b).synced_from) return this.list(b.children, ids, inCopy);
    const originalId = str(from.block_id).toLowerCase();
    const original = this.originals.get(originalId) ?? this.ctx.synced?.get(originalId);
    // A reference: a copy of the original's children, ids uuidv5(reference + ':' + child) (parity §4.12).
    const copyIds = (n: string) => uuidv5(`${id}:${n}`);
    if (!original || this.copying.includes(originalId)) {
      // The original is outside the extract (or holds this reference): the children Notion read under the
      // reference are its content, copied the same way; the lost link is reported apart from a good copy.
      report(this.ctx, 'block:synced_missing', b.id, originalId);
      return b.children.length > 0 ? this.list(b.children, copyIds, true) : [this.warning(id, 'synced_block', [])];
    }
    report(this.ctx, 'block:synced_link', b.id, originalId);
    this.copying.push(originalId);
    try {
      return this.list(original.children, copyIds, true);
    } finally {
      this.copying.pop();
    }
  }

  /** A page or database link block, or — outside the migration — its Notion address as text. */
  private pageLink(b: NotionBlockTree, id: string, ids: (n: string) => string, inCopy: boolean): Block[] {
    const p = payloadOf(b);
    const target = str(p.page_id || p.database_id).toLowerCase();
    if (target !== '' && this.ctx.migrated.has(target)) return [mk('pageLink', id, { pageId: this.ctx.aliases?.get(target) ?? target, label: '' })];
    if (target === '') return this.unsupported(b, id, ids, inCopy);
    report(this.ctx, 'mention:unmigrated', b.id, target);
    const href = `https://www.notion.so/${target.replace(/-/g, '')}`;
    return [mk('paragraph', id, {}, [{ type: 'link', href, content: run(href) }])];
  }

  block(b: NotionBlockTree, ids: (notionId: string) => string, inCopy: boolean): Block[] {
    const id = ids(b.id.toLowerCase());
    const overridden = this.override(b, id);
    if (overridden) return overridden;
    const p = payloadOf(b);
    const kids = () => this.list(b.children, ids, inCopy);
    const colors = notionColor(p.color);
    switch (b.type) {
      case 'paragraph':
        return [mk('paragraph', id, colors, this.rich(p), kids())];
      case 'heading_1':
      case 'heading_2':
      case 'heading_3':
      case 'heading_4':
        return [mk('heading', id, { ...colors, level: Number(b.type.slice(-1)), isToggleable: p.is_toggleable === true }, this.rich(p), kids())];
      case 'bulleted_list_item':
        return [mk('bulletListItem', id, colors, this.rich(p), kids())];
      case 'numbered_list_item':
        return [mk('numberedListItem', id, colors, this.rich(p), kids())];
      case 'to_do':
        return [mk('checkListItem', id, { ...colors, checked: p.checked === true }, this.rich(p), kids())];
      case 'toggle':
        return [mk('toggleListItem', id, colors, this.rich(p), kids())];
      case 'quote':
        return [mk('quote', id, colors, this.rich(p), kids())];
      case 'callout': {
        const icon = calloutIcon((p.icon as NotionIcon | null | undefined) ?? null, { report: this.ctx.report, pageId: b.id }) ?? '💡';
        // The callout box has a background only: a text colour colours its text instead.
        const content = colors.textColor ? tint(this.rich(p), colors.textColor) : this.rich(p);
        return [mk('callout', id, { icon, backgroundColor: colors.backgroundColor ?? 'default' }, content, kids())];
      }
      case 'code':
        return this.code(b, id);
      case 'divider':
        return [mk('divider', id, {})];
      case 'equation':
        return [mk('equation', id, { latex: str(p.expression) })];
      case 'table':
        return [this.table(b, id)];
      case 'image':
      case 'video':
      case 'audio':
      case 'file':
      case 'pdf':
        return this.media(b.type as BlockType, b, id);
      case 'bookmark':
        return this.bookmark(b, id, str(p.url));
      case 'embed':
      case 'link_preview':
        if (str(p.url).trim() === '') {
          // An empty placeholder: nothing to keep but its caption.
          report(this.ctx, 'block:empty_media', b.id, b.type);
          return this.bookmark(b, id, '').slice(1);
        }
        report(this.ctx, b.type === 'embed' ? 'block:embed' : 'block:link_preview', b.id);
        return this.bookmark(b, id, str(p.url));
      case 'child_page':
        // The page's own blocks are its own body (Task 7 walks it); a copy links to it instead of owning it.
        // By id only (P5b-R45): ErNation draws each reader's title.
        return [mk(inCopy ? 'pageLink' : 'subpage', id, { pageId: b.id.toLowerCase(), label: '' })];
      case 'child_database': {
        const db = b.id.toLowerCase();
        if (inCopy) return [mk('pageLink', id, { pageId: db, label: '' })];
        if (this.ctx.inlineDatabases.has(db)) return [mk('database', id, { databaseId: db, linkId: '' })];
        return [mk('subpage', id, { pageId: db, label: '' })];
      }
      case 'link_to_page':
        return this.pageLink(b, id, ids, inCopy);
      case 'table_of_contents':
        return [mk('toc', id, {})];
      case 'breadcrumb':
        return [mk('breadcrumb', id, {})];
      case 'column_list':
        return this.columns(b, id, ids, inCopy);
      case 'column':
        // A column outside a column list: its blocks in its place.
        return kids();
      case 'synced_block':
        return this.synced(b, id, ids, inCopy);
      case 'template':
        report(this.ctx, 'block:template', b.id);
        return kids();
      default:
        return this.unsupported(b, id, ids, inCopy);
    }
  }
}

/**
 * Where a comment anchored to a Notion block of this page can point (review I1, re-review R1-I1).
 * The room anchors a thread only to a `blockContainer` (thread-ops.ts `blockElement`); a column
 * list and a column are layout elements, never one. `kept` holds every regular block id of the
 * output (layout blocks left out); `moved` maps a Notion block that is not a regular output block
 * to the regular block that stands for it:
 * - a table row → its table (the room anchors a table cell's comment to the table block, P6-R73;
 *   an import has no text position, so it takes the block anchor) — `via: 'table'`;
 * - an unwrapped container (column, column list, synced block, legacy template) → its nearest
 *   output ancestor — `via: 'parent'`;
 * - a column list or column of the output, or a container whose nearest output ancestor is one →
 *   the first regular block inside that column (a list's first column) — `via: 'column'`.
 * Any other block that did not survive (dropped media, a `drop` override), or a container with no
 * stand-in, has no entry: its comment goes to the page.
 */
export type BlockAnchors = { kept: ReadonlySet<string>; moved: ReadonlyMap<string, { block: string; via: 'table' | 'parent' | 'column' }> };

const UNWRAPPED: ReadonlySet<string> = new Set(['column', 'column_list', 'synced_block', 'template']);
const isLayout = (b: Block) => b.type === 'column' || b.type === 'columnList';

/** The first regular block inside a layout block, in document order, or null. */
function firstRegular(b: Block): string | null {
  for (const c of b.children) {
    if (!isLayout(c)) return c.id;
    const inner = firstRegular(c);
    if (inner) return inner;
  }
  return null;
}

function anchorsOf(tree: readonly NotionBlockTree[], blocks: Block[]): BlockAnchors {
  const out = new Map<string, Block>();
  const collect = (list: Block[]) => list.forEach((b) => (out.set(b.id, b), collect(b.children)));
  collect(blocks);
  const kept = new Set([...out.values()].filter((b) => !isLayout(b)).map((b) => b.id));
  const moved = new Map<string, { block: string; via: 'table' | 'parent' | 'column' }>();
  /** The stand-in for output block `id`: itself when regular, else the first regular block of its column. */
  const standIn = (id: string, via: 'table' | 'parent') => {
    const b = out.get(id)!;
    if (!isLayout(b)) return { block: id, via };
    const first = firstRegular(b);
    return first ? { block: first, via: 'column' as const } : null;
  };
  const visit = (list: readonly NotionBlockTree[], up: string[], parent: NotionBlockTree | null) => {
    for (const b of list) {
      const id = b.id.toLowerCase();
      let to: { block: string; via: 'table' | 'parent' | 'column' } | null = null;
      if (kept.has(id)) to = null;
      else if (out.has(id)) to = standIn(id, 'parent');
      else if (b.type === 'table_row' && parent?.type === 'table' && kept.has(parent.id.toLowerCase())) to = { block: parent.id.toLowerCase(), via: 'table' };
      else if (UNWRAPPED.has(b.type)) {
        const near = [...up].reverse().find((a) => out.has(a));
        to = near ? standIn(near, 'parent') : null;
      }
      if (to) moved.set(id, to);
      visit(b.children, [...up, id], b);
    }
  };
  visit(tree, [], null);
  return { kept, moved };
}

/**
 * A Notion page body → ErNation blocks with Notion's ids, and the `linked_view` records its linked
 * database views need (at most 50 per page, each set within 100 views / 256 KB; the rest is cut
 * and reported `linked_view:cut`), and the block anchors its comments may use (`transformThreads`).
 */
export function transformBlocks(tree: readonly NotionBlockTree[], ctx: BlocksCtx): { blocks: Block[]; linkedViews: LinkedViewRecord[]; anchors: BlockAnchors } {
  const walk = new Walk(ctx);
  walk.index(tree);
  const blocks = walk.list(tree, (n) => n, false);
  return { blocks, linkedViews: walk.linkedViews, anchors: anchorsOf(tree, blocks) };
}
