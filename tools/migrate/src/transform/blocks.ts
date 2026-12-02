// Notion block trees (REST API, Notion-Version 2025-09-03, children fetched by Task 7's extract)
// → ErNation's BlockNote blocks (Plan 8 Task 9), with Notion's block ids kept. Plan 7's write-side
// fromNotionBlocks is not on this base, so the whole read-side mapping lives here. A block with no
// ErNation form is never dropped silently: an inventory override decides, or it becomes a warning
// callout that keeps its id and children, and it is reported.
import { BLOCK_SPECS, type Block, type BlockType, type FullView, type InlineContent, type StyledText, type TableCell, type TableContent } from '@ernation/shared';
import { fileSourceKey } from './icons';
import { fitViewSet, linkedViewId, MAX_LINKED_VIEWS_ON_PAGE, uuidv5, type LinkedViewRecord } from './linked-views';
import { notionColor, plainText, report, safeHref, transformRichText, type NotionRichTextItem, type ReportKey, type RichTextCtx } from './rich-text';

/**
 * A Notion block with its children (Task 7's NotionBlockTree). The type's own fields sit under the
 * key named by `type` (`paragraph: { rich_text, color }`), as Notion returns them.
 */
export type NotionBlockTree = { object?: 'block'; id: string; type: string; has_children?: boolean; children: NotionBlockTree[] };

/** Task 7's `Inventory['overrides']`: what the user decided for a block the API cannot read. */
export type BlockOverrides = Readonly<Record<string, { type: 'linked_view'; data_source_id: string; view?: object } | { type: 'bookmark'; url: string } | { type: 'drop' }>>;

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
  bash: 'shellscript', powershell: 'text', sql: 'sql', typescript: 'typescript', xml: 'xml', yaml: 'yaml', haskell: 'haskell',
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
    report(this.ctx, Object.hasOwn(UNSUPPORTED, b.type) ? UNSUPPORTED[b.type]! : 'block:unsupported', b.id, b.type);
    return [this.warning(id, b.type, children)];
  }

  private override(b: NotionBlockTree, id: string): Block[] | null {
    const o = Object.hasOwn(this.ctx.overrides, b.id) ? this.ctx.overrides[b.id] : undefined;
    if (!o) return null;
    if (o.type === 'drop') return [];
    if (o.type === 'bookmark') return [mk('bookmark', id, { url: isWebUrl(o.url) ? o.url.trim() : '' })];
    const database = this.ctx.dataSources.get(o.data_source_id)?.databaseId;
    if (!database) {
      report(this.ctx, 'block:unsupported', b.id, 'linked_view');
      return [this.warning(id, 'linked_view', [])];
    }
    if (this.linked >= MAX_LINKED_VIEWS_ON_PAGE) {
      report(this.ctx, 'linked_view:cut', b.id, 'page');
      return [this.warning(id, 'linked_view', [])];
    }
    this.linked++;
    const linkId = linkedViewId(this.ctx.pageId, id);
    const listed = this.ctx.views && Object.hasOwn(this.ctx.views, b.id) ? this.ctx.views[b.id] : undefined;
    const defs = listed ?? (o.view ? [o.view] : null);
    const fitted = fitViewSet(this.ctx.viewsOf(defs, database));
    if (fitted.cut) report(this.ctx, 'linked_view:cut', b.id, 'views');
    this.linkedViews.push({ kind: 'linked_view', id: linkId, host: this.ctx.pageId, block: id, database, views: fitted.views, hash: '' });
    return [mk('database', id, { databaseId: database, linkId })];
  }

  private media(type: BlockType, b: NotionBlockTree, id: string): Block[] {
    const p = payloadOf(b);
    const source = str(p.type) === 'file' ? str(obj(p.file).url) : str(p.type) === 'external' ? str(obj(p.external).url).trim() : '';
    const url = str(p.type) === 'file' ? (source ? `ernfile:${fileSourceKey(source)}` : '') : isWebUrl(source) ? source : '';
    if (url === '') {
      report(this.ctx, 'block:empty_media', b.id, b.type);
      return [];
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
    report(this.ctx, 'block:synced_link', b.id, originalId);
    const original = this.originals.get(originalId) ?? this.ctx.synced?.get(originalId);
    if (!original || this.copying.includes(originalId)) return [this.warning(id, 'synced_block', [])];
    // A reference: a copy of the original's children, ids uuidv5(reference + ':' + child) (parity §4.12).
    this.copying.push(originalId);
    try {
      return this.list(original.children, (n) => uuidv5(`${id}:${n}`), true);
    } finally {
      this.copying.pop();
    }
  }

  /** A page or database link block, or — outside the migration — its Notion address as text. */
  private pageLink(b: NotionBlockTree, id: string, ids: (n: string) => string, inCopy: boolean): Block[] {
    const p = payloadOf(b);
    const target = str(p.page_id || p.database_id).toLowerCase();
    if (target !== '' && this.ctx.migrated.has(target)) return [mk('pageLink', id, { pageId: target, label: '' })];
    if (target === '') return this.unsupported(b, id, ids, inCopy);
    report(this.ctx, 'mention:unmigrated', b.id, target);
    return [mk('paragraph', id, {}, run(`https://www.notion.so/${target.replace(/-/g, '')}`))];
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
        const icon = obj(p.icon);
        return [mk('callout', id, { icon: str(icon.type) === 'emoji' && str(icon.emoji) ? str(icon.emoji) : '💡', backgroundColor: colors.backgroundColor ?? colors.textColor ?? 'default' }, this.rich(p), kids())];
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
        return [mk('bookmark', id, { url: isWebUrl(str(p.url)) ? str(p.url).trim() : '' })];
      case 'embed':
      case 'link_preview':
        report(this.ctx, b.type === 'embed' ? 'block:embed' : 'block:link_preview', b.id);
        return [mk('bookmark', id, { url: isWebUrl(str(p.url)) ? str(p.url).trim() : '' })];
      case 'child_page':
        // The page's own blocks are its own body (Task 7 walks it); a copy links to it instead of owning it.
        return [mk(inCopy ? 'pageLink' : 'subpage', id, { pageId: b.id.toLowerCase(), label: str(p.title) })];
      case 'child_database': {
        const db = b.id.toLowerCase();
        if (inCopy) return [mk('pageLink', id, { pageId: db, label: str(p.title) })];
        if (this.ctx.inlineDatabases.has(db)) return [mk('database', id, { databaseId: db, linkId: '' })];
        return [mk('subpage', id, { pageId: db, label: str(p.title) })];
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
 * A Notion page body → ErNation blocks with Notion's ids, and the `linked_view` records its linked
 * database views need (at most 50 per page, each set within 100 views / 256 KB; the rest is cut
 * and reported `linked_view:cut`).
 */
export function transformBlocks(tree: readonly NotionBlockTree[], ctx: BlocksCtx): { blocks: Block[]; linkedViews: LinkedViewRecord[] } {
  const walk = new Walk(ctx);
  walk.index(tree);
  const blocks = walk.list(tree, (n) => n, false);
  return { blocks, linkedViews: walk.linkedViews };
}
