import { baseView, parseBlocks, structureProblem, type Block, type FullView, type InlineContent } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import { transformBlocks, type BlocksCtx, type NotionBlockTree } from '../src/transform/blocks';
import { linkedViewId, uuidv5 } from '../src/transform/linked-views';
import { transformRichText, type ReportItem } from '../src/transform/rich-text';
import { fileSourceKey } from '../src/transform/icons';

// Plan 8 Task 9: Notion block trees (the REST API's 2025-09-03 shapes, invented content) become
// ErNation's BlockNote blocks with Notion's ids; what has no ErNation form is a reported fallback.

const PAGE = '1f000000-0000-4000-8000-000000000001';
const OTHER_PAGE = '1f000000-0000-4000-8000-000000000002';
const UNMIGRATED = '1f000000-0000-4000-8000-0000000000ff';
const DB_FULL = '2d000000-0000-4000-8000-000000000001';
const DB_INLINE = '2d000000-0000-4000-8000-000000000002';
const DB_LINKED = '2d000000-0000-4000-8000-000000000003';
const DS_LINKED = '3d000000-0000-4000-8000-000000000003';
const NOTION_AYSE = '4e000000-0000-4000-8000-000000000001';
const ERN_AYSE = '5e000000-0000-4000-8000-000000000001';
const ORIGIN = 'https://ernation.test';

let seq = 0;
const bid = () => `b1000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
const hex = (id: string) => id.replace(/-/g, '');

type Ann = Partial<{ bold: boolean; italic: boolean; strikethrough: boolean; underline: boolean; code: boolean; color: string }>;
const ann = (a: Ann = {}) => ({ bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default', ...a });
const text = (content: string, a: Ann = {}, url: string | null = null) => ({
  type: 'text',
  text: { content, link: url === null ? null : { url } },
  annotations: ann(a),
  plain_text: content,
  href: url,
});
const mention = (m: Record<string, unknown>, plain: string) => ({ type: 'mention', mention: m, annotations: ann(), plain_text: plain, href: null });

function nb(type: string, payload: Record<string, unknown>, children: NotionBlockTree[] = [], id = bid()): NotionBlockTree {
  return {
    object: 'block',
    id,
    parent: { type: 'page_id', page_id: PAGE },
    created_time: '2025-03-01T09:00:00.000Z',
    last_edited_time: '2025-03-01T09:00:00.000Z',
    has_children: children.length > 0,
    in_trash: false,
    type,
    [type]: payload,
    children,
  } as NotionBlockTree;
}
const para = (s: string, children: NotionBlockTree[] = [], id?: string) => nb('paragraph', { rich_text: [text(s)], color: 'default' }, children, id);
const fileObj = (url: string) => ({ type: 'file', file: { url, expiry_time: '2025-03-01T10:00:00.000Z' }, caption: [] });

type Sink = { items: ReportItem[]; add(i: ReportItem): void };
function makeCtx(over: Partial<BlocksCtx> = {}): BlocksCtx & { report: Sink } {
  const report: Sink = { items: [], add(i) { this.items.push(i); } };
  const views = (defs: object[] | null, databaseId: string): FullView[] =>
    (defs ?? [{ name: 'Tablo' }]).map((d, i) =>
      baseView('table', { properties: [], sub_items: null }, { id: uuidv5(`${databaseId}:view:${i}`), name: String((d as { name?: string }).name ?? 'Tablo') }),
    );
  return {
    people: new Map([[NOTION_AYSE, ERN_AYSE]]),
    migrated: new Set([PAGE, OTHER_PAGE, DB_FULL, DB_INLINE, DB_LINKED]),
    dataSources: new Map([[DS_LINKED, { databaseId: DB_LINKED }]]),
    origin: ORIGIN,
    tz: 'Europe/Istanbul',
    pageId: PAGE,
    overrides: {},
    inlineDatabases: new Set([DB_INLINE]),
    viewsOf: views,
    ...over,
    report,
  } as BlocksCtx & { report: Sink };
}

const byId = (blocks: Block[]): Map<string, Block> => {
  const out = new Map<string, Block>();
  const walk = (list: Block[]) => list.forEach((b) => (out.set(b.id, b), walk(b.children)));
  walk(blocks);
  return out;
};
const textOf = (b: Block) => (Array.isArray(b.content) ? b.content.map((i) => (i.type === 'text' ? i.text : i.type === 'link' ? i.content.map((c) => c.text).join('') : '')).join('') : '');
const whats = (ctx: { report: Sink }) => ctx.report.items.map((i) => i.what);

/** A tree with one block of every type the transform maps (and the fallbacks), for the round-trip checks. */
function everyType(): NotionBlockTree[] {
  return [
    nb('paragraph', { rich_text: [text('Kırmızı zemin')], color: 'red_background' }, [para('Alt paragraf')]),
    nb('heading_1', { rich_text: [text('Başlık 1')], is_toggleable: false, color: 'blue' }),
    nb('heading_2', { rich_text: [text('Açılır başlık')], is_toggleable: true, color: 'default' }, [para('Gizli içerik')]),
    nb('heading_3', { rich_text: [text('Başlık 3')], is_toggleable: false, color: 'default' }),
    nb('heading_4', { rich_text: [text('Başlık 4')], is_toggleable: false, color: 'default' }),
    nb('bulleted_list_item', { rich_text: [text('Madde')], color: 'default' }, [nb('bulleted_list_item', { rich_text: [text('İç madde')], color: 'default' })]),
    nb('numbered_list_item', { rich_text: [text('Bir')], color: 'default' }),
    nb('to_do', { rich_text: [text('Yapıldı')], checked: true, color: 'default' }),
    nb('toggle', { rich_text: [text('Aç')], color: 'default' }, [para('İçeride')]),
    nb('quote', { rich_text: [text('Söz')], color: 'gray' }),
    nb('callout', { rich_text: [text('Not')], icon: { type: 'emoji', emoji: '📌' }, color: 'green_background' }),
    nb('code', { rich_text: [text('print("merhaba")')], language: 'python', caption: [text('örnek')] }),
    nb('code', { rich_text: [text('graph TD; A-->B')], language: 'mermaid', caption: [] }),
    nb('code', { rich_text: [text('main = putStrLn')], language: 'elixir', caption: [] }),
    nb('divider', {}),
    nb('equation', { expression: 'e^{i\\pi}+1=0' }),
    nb('table', { table_width: 2, has_column_header: true, has_row_header: false }, [
      nb('table_row', { cells: [[text('Ad')], [text('Puan')]] }),
      nb('table_row', { cells: [[text('Ayşe')], [text('9', { bold: true })]] }),
    ]),
    nb('image', fileObj('https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/f1/kapak.png?X-Amz-Signature=abc')),
    nb('video', { type: 'external', external: { url: 'https://videos.example.test/tanitim.mp4' }, caption: [text('Tanıtım')] }),
    nb('audio', fileObj('https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/f2/ses.mp3?X-Amz-Signature=def')),
    nb('file', { ...fileObj('https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/f3/rapor.xlsx?sig=1'), name: 'rapor.xlsx' }),
    nb('pdf', fileObj('https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/f4/sozlesme.pdf?sig=2')),
    nb('bookmark', { url: 'https://example.test/makale', caption: [text('Açıklama')] }),
    nb('embed', { url: 'https://example.test/gomulu' }),
    nb('link_preview', { url: 'https://example.test/onizleme' }),
    nb('child_page', { title: 'Alt sayfa' }, [], OTHER_PAGE),
    nb('child_database', { title: 'Tam sayfa veritabanı' }, [], DB_FULL),
    nb('child_database', { title: 'Satır içi veritabanı' }, [], DB_INLINE),
    nb('link_to_page', { type: 'page_id', page_id: OTHER_PAGE }),
    nb('link_to_page', { type: 'page_id', page_id: UNMIGRATED }),
    nb('table_of_contents', { color: 'default' }),
    nb('breadcrumb', {}),
    nb('column_list', {}, [nb('column', { width_ratio: 0.25 }, [para('Sol')]), nb('column', { width_ratio: 0.75 }, [para('Sağ')])]),
    nb('template', { rich_text: [text('Şablon')] }, [para('Şablon içeriği')]),
    nb('button', { name: 'Görev ekle' }),
    nb('unsupported', {}),
    nb('ai_block', {}),
    nb('meeting_notes', {}),
    nb('transcription', {}),
    nb('tab', {}, [para('Sekme içeriği')]),
    nb('form', {}),
    nb('kanban_magic', {}),
    nb('paragraph', { rich_text: [mention({ type: 'date', date: { start: '2025-03-01', end: '2025-03-05', time_zone: null } }, 'x')], color: 'default' }),
  ];
}

describe('transformBlocks', () => {
  it('every mapped type keeps its Notion id and props', () => {
    const tree = everyType();
    const ctx = makeCtx();
    const { blocks } = transformBlocks(tree, ctx);
    const out = byId(blocks);
    const at = (i: number) => out.get(tree[i]!.id)!;

    expect(at(0)).toMatchObject({ type: 'paragraph', props: { backgroundColor: 'red', textColor: 'default' } });
    expect(at(0).children.map((c) => c.id)).toEqual([tree[0]!.children[0]!.id]);
    expect(at(1)).toMatchObject({ type: 'heading', props: { level: 1, isToggleable: false, textColor: 'blue' } });
    expect(at(2)).toMatchObject({ type: 'heading', props: { level: 2, isToggleable: true } });
    expect(at(2).children).toHaveLength(1);
    expect(at(3).props.level).toBe(3);
    expect(at(4)).toMatchObject({ type: 'heading', props: { level: 4 } });
    expect(at(5).type).toBe('bulletListItem');
    expect(at(5).children[0]).toMatchObject({ id: tree[5]!.children[0]!.id, type: 'bulletListItem' });
    expect(at(6).type).toBe('numberedListItem');
    expect(at(7)).toMatchObject({ type: 'checkListItem', props: { checked: true } });
    expect(at(8).type).toBe('toggleListItem');
    expect(at(9)).toMatchObject({ type: 'quote', props: { textColor: 'gray' } });
    expect(at(10)).toMatchObject({ type: 'callout', props: { icon: '📌', backgroundColor: 'green' } });
    expect(at(11)).toMatchObject({ type: 'codeBlock', props: { language: 'python', caption: 'örnek' } });
    expect(at(11).content).toEqual([{ type: 'text', text: 'print("merhaba")', styles: {} }]);
    expect(at(14).type).toBe('divider');
    expect(at(15)).toMatchObject({ type: 'equation', props: { latex: 'e^{i\\pi}+1=0' } });
    const table = at(16);
    expect(table.type).toBe('table');
    expect(table.content).toMatchObject({ type: 'tableContent', headerRows: 1, columnWidths: [null, null] });
    const cells = (table.content as { rows: { cells: { content: InlineContent[] }[] }[] }).rows;
    expect(cells[1]!.cells[1]!.content).toEqual([{ type: 'text', text: '9', styles: { bold: true } }]);
    const imageKey = fileSourceKey('https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/f1/kapak.png');
    expect(at(17)).toMatchObject({ type: 'image', props: { url: `ernfile:${imageKey}`, name: 'kapak.png' } });
    expect(at(18)).toMatchObject({ type: 'video', props: { url: 'https://videos.example.test/tanitim.mp4', caption: 'Tanıtım' } });
    expect(at(19).type).toBe('audio');
    expect(at(20)).toMatchObject({ type: 'file', props: { name: 'rapor.xlsx' } });
    expect(String(at(20).props.url)).toMatch(/^ernfile:[0-9a-f]{64}$/);
    expect(at(21).type).toBe('pdf');
    expect(at(22)).toMatchObject({ type: 'bookmark', props: { url: 'https://example.test/makale' } });
    // By id only (P5b-R45): ErNation draws each reader's title.
    expect(at(25)).toMatchObject({ type: 'subpage', props: { pageId: OTHER_PAGE, label: '' } });
    expect(at(26)).toMatchObject({ type: 'subpage', props: { pageId: DB_FULL, label: '' } });
    expect(at(28)).toMatchObject({ type: 'pageLink', props: { pageId: OTHER_PAGE } });
    // A link to a page outside the migration keeps its address as text and is reported.
    expect(at(29).type).toBe('paragraph');
    expect(textOf(at(29))).toBe(`https://www.notion.so/${hex(UNMIGRATED)}`);
    expect(ctx.report.items).toContainEqual(expect.objectContaining({ what: 'mention:unmigrated', object: tree[29]!.id }));
    expect(at(30).type).toBe('toc');
    expect(at(31).type).toBe('breadcrumb');
  });

  it('an unknown code language becomes plain code and is reported', () => {
    const tree = [
      nb('code', { rich_text: [text('IO.puts 1')], language: 'elixir', caption: [] }),
      nb('code', { rich_text: [text('a')], language: 'c++', caption: [] }),
      nb('code', { rich_text: [text('b')], language: 'constructor', caption: [] }),
    ];
    const ctx = makeCtx();
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks[0]).toMatchObject({ type: 'codeBlock', props: { language: 'text' } });
    expect(blocks[1]!.props.language).toBe('cpp');
    expect(blocks[2]!.props.language).toBe('text');
    expect(ctx.report.items).toEqual([
      { kind: 'unsupported', object: tree[0]!.id, what: 'code:language', detail: 'elixir' },
      { kind: 'unsupported', object: tree[2]!.id, what: 'code:language', detail: 'constructor' },
    ]);
  });

  it('a column layout keeps widths', () => {
    const tree = [
      nb('column_list', {}, [nb('column', { width_ratio: 0.25 }, [para('Sol')]), nb('column', { width_ratio: 0.75 }, [para('Sağ')])]),
      nb('column_list', {}, [nb('column', {}, [para('A')]), nb('column', {}, [para('B')]), nb('column', {}, [para('C')])]),
    ];
    const { blocks } = transformBlocks(tree, makeCtx());
    expect(blocks[0]).toMatchObject({ id: tree[0]!.id, type: 'columnList' });
    expect(blocks[0]!.children.map((c) => [c.id, c.type, c.props.width])).toEqual([
      [tree[0]!.children[0]!.id, 'column', 0.5],
      [tree[0]!.children[1]!.id, 'column', 1.5],
    ]);
    expect(blocks[1]!.children.map((c) => c.props.width)).toEqual([1, 1, 1]);
    expect(blocks[0]!.children[1]!.children[0]!.id).toBe(tree[0]!.children[1]!.children[0]!.id);
  });

  it('a synced reference becomes a stable copy and is reported', () => {
    const original = nb('synced_block', { synced_from: null }, [para('Ortak 1'), nb('toggle', { rich_text: [text('Ortak 2')], color: 'default' }, [para('Derin')])]);
    const reference = nb('synced_block', { synced_from: { type: 'block_id', block_id: original.id } });
    const run = () => {
      const ctx = makeCtx();
      return { ctx, out: transformBlocks([original, reference], ctx).blocks };
    };
    const a = run();
    const b = run();
    // The original's children stand in its place with their own ids.
    expect(a.out.slice(0, 2).map((x) => x.id)).toEqual(original.children.map((c) => c.id));
    // The reference: a copy, ids derived from the reference and each original child.
    const copy = a.out.slice(2);
    expect(copy.map((x) => x.id)).toEqual(original.children.map((c) => uuidv5(`${reference.id}:${c.id}`)));
    expect(copy[1]!.children[0]!.id).toBe(uuidv5(`${reference.id}:${original.children[1]!.children[0]!.id}`));
    expect(textOf(copy[1]!.children[0]!)).toBe('Derin');
    expect(b.out).toEqual(a.out);
    expect(a.ctx.report.items).toEqual([{ kind: 'unsupported', object: reference.id, what: 'block:synced_link', detail: original.id }]);
  });

  it('a synced reference to an original on another page copies it from ctx.synced', () => {
    const original = nb('synced_block', { synced_from: null }, [para('Başka sayfadan')]);
    const reference = nb('synced_block', { synced_from: { type: 'block_id', block_id: original.id } });
    const ctx = makeCtx({ synced: new Map([[original.id, original]]) });
    const { blocks } = transformBlocks([reference], ctx);
    expect(blocks.map((x) => [x.id, textOf(x)])).toEqual([[uuidv5(`${reference.id}:${original.children[0]!.id}`), 'Başka sayfadan']]);
  });

  it('a synced reference whose original is missing keeps its own children and is reported as missing', () => {
    const missing = '5c000000-0000-4000-8000-0000000000aa';
    const withKids = nb('synced_block', { synced_from: { type: 'block_id', block_id: missing } }, [para('Notion okudu'), para('İkinci')]);
    const bare = nb('synced_block', { synced_from: { type: 'block_id', block_id: missing } });
    const ctx = makeCtx();
    const { blocks } = transformBlocks([withKids, bare], ctx);
    expect(blocks.map((x) => [x.id, x.type, textOf(x)])).toEqual([
      [uuidv5(`${withKids.id}:${withKids.children[0]!.id}`), 'paragraph', 'Notion okudu'],
      [uuidv5(`${withKids.id}:${withKids.children[1]!.id}`), 'paragraph', 'İkinci'],
      [bare.id, 'callout', "Notion'daki «synced_block» bloğu taşınamadı."],
    ]);
    // A lost link is never reported as a good copy (block:synced_link).
    expect(ctx.report.items).toEqual([
      { kind: 'dropped', object: withKids.id, what: 'block:synced_missing', detail: missing },
      { kind: 'dropped', object: bare.id, what: 'block:synced_missing', detail: missing },
    ]);
  });

  it("a callout keeps an emoji icon, takes a Notion icon's emoji fallback, and reports any other icon", () => {
    const tree = [
      nb('callout', { rich_text: [text('a')], icon: { type: 'external', external: { url: 'https://www.notion.so/icons/soccer_gray.svg' } }, color: 'gray_background' }),
      nb('callout', { rich_text: [text('b')], icon: { type: 'external', external: { url: 'https://www.notion.so/icons/checklist_green.svg' } }, color: 'gray_background' }),
      nb('callout', { rich_text: [text('c')], icon: { type: 'external', external: { url: 'https://example.test/i.png' } }, color: 'gray_background' }),
    ];
    const ctx = makeCtx();
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks.map((x) => x.props.icon)).toEqual(['⚽', '💡', '💡']);
    expect(ctx.report.items).toEqual([
      { kind: 'mapped', object: tree[0]!.id, what: 'icon:emoji_fallback', detail: 'soccer' },
      { kind: 'unsupported', object: tree[1]!.id, what: 'icon:notion', detail: 'checklist' },
      { kind: 'unsupported', object: tree[2]!.id, what: 'icon:notion', detail: 'external' },
    ]);
  });

  it("a callout's text colour colours its text, not its box", () => {
    const tree = [nb('callout', { rich_text: [text('Kırmızı'), text('mavi', { color: 'blue' }), text('bağ', {}, 'https://example.test')], icon: { type: 'emoji', emoji: '🔥' }, color: 'red' })];
    const { blocks } = transformBlocks(tree, makeCtx());
    expect(blocks[0]!.props.backgroundColor).toBe('default');
    expect(blocks[0]!.content).toEqual([
      { type: 'text', text: 'Kırmızı', styles: { textColor: 'red' } },
      { type: 'text', text: 'mavi', styles: { textColor: 'blue' } },
      { type: 'link', href: 'https://example.test', content: [{ type: 'text', text: 'bağ', styles: { textColor: 'red' } }] },
    ]);
  });

  it('PowerShell code is plain code and reported like any language the code block lacks', () => {
    const tree = [nb('code', { rich_text: [text('Get-Item .')], language: 'powershell', caption: [] })];
    const ctx = makeCtx();
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks[0]!.props.language).toBe('text');
    expect(ctx.report.items).toEqual([{ kind: 'unsupported', object: tree[0]!.id, what: 'code:language', detail: 'powershell' }]);
  });

  it("a bookmark's caption follows it as a paragraph; an unsafe address is emptied and reported without the address", () => {
    const tree = [
      nb('bookmark', { url: 'https://example.test/makale', caption: [text('Okunacak', { bold: true })] }),
      nb('embed', { url: 'javascript:alert(1)', caption: [] }),
      nb('unsupported', {}),
    ];
    const ctx = makeCtx({ overrides: { [tree[2]!.id]: { type: 'bookmark', url: 'data:text/html,x' } } });
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks.map((x) => [x.id, x.type, x.props.url ?? textOf(x)])).toEqual([
      [tree[0]!.id, 'bookmark', 'https://example.test/makale'],
      [uuidv5(`${tree[0]!.id}:caption`), 'paragraph', 'Okunacak'],
      [tree[1]!.id, 'bookmark', ''],
      [tree[2]!.id, 'bookmark', ''],
    ]);
    expect(blocks[1]!.content).toEqual([{ type: 'text', text: 'Okunacak', styles: { bold: true } }]);
    expect(ctx.report.items).toEqual([
      { kind: 'mapped', object: tree[1]!.id, what: 'block:embed' },
      { kind: 'dropped', object: tree[1]!.id, what: 'link:unsafe' },
      { kind: 'dropped', object: tree[2]!.id, what: 'link:unsafe' },
    ]);
  });

  it('a link block to an unmigrated page is a paragraph linking to its Notion address', () => {
    const tree = [nb('link_to_page', { type: 'page_id', page_id: UNMIGRATED })];
    const { blocks } = transformBlocks(tree, makeCtx());
    const href = `https://www.notion.so/${hex(UNMIGRATED)}`;
    expect(blocks[0]!.content).toEqual([{ type: 'link', href, content: [{ type: 'text', text: href, styles: {} }] }]);
  });

  it('a mermaid code block becomes a mermaid block', () => {
    const tree = [nb('code', { rich_text: [text('graph TD;\n'), text('A-->B')], language: 'mermaid', caption: [] })];
    const { blocks } = transformBlocks(tree, makeCtx());
    expect(blocks).toEqual([{ id: tree[0]!.id, type: 'mermaid', props: { source: 'graph TD;\nA-->B' }, children: [] }]);
  });

  // Task 11b: ErNation has no embed block; a bookmark keeps the address and shows it (Notion-closest).
  it('an embed and a link preview become bookmarks and are reported as mapped', () => {
    const tree = [nb('embed', { url: 'https://example.test/gomulu' }), nb('link_preview', { url: 'https://example.test/onizleme' })];
    const ctx = makeCtx();
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks.map((b) => [b.id, b.type, b.props.url])).toEqual([
      [tree[0]!.id, 'bookmark', 'https://example.test/gomulu'],
      [tree[1]!.id, 'bookmark', 'https://example.test/onizleme'],
    ]);
    expect(ctx.report.items).toEqual([
      { kind: 'mapped', object: tree[0]!.id, what: 'block:embed' },
      { kind: 'mapped', object: tree[1]!.id, what: 'block:link_preview' },
    ]);
  });

  it('a button becomes a warning callout with its label and a report naming the Button block', () => {
    const tree = [nb('button', { name: 'Görev ekle' })];
    const ctx = makeCtx();
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks[0]).toMatchObject({ id: tree[0]!.id, type: 'callout', props: { icon: '⚠️', backgroundColor: 'yellow' } });
    expect(textOf(blocks[0]!)).toContain("Notion'daki «button» bloğu taşınamadı.");
    expect(textOf(blocks[0]!)).toContain('Görev ekle');
    expect(ctx.report.items).toEqual([{ kind: 'manual', object: tree[0]!.id, what: 'block:button', detail: 'button' }]);
  });

  it('every unsupported type becomes the warning callout with its id and a block:<type> report; children stay inside', () => {
    const tree = [nb('unsupported', {}), nb('ai_block', {}), nb('meeting_notes', {}), nb('transcription', {}), nb('tab', {}, [para('Sekme içeriği')]), nb('form', {}), nb('kanban_magic', {})];
    const ctx = makeCtx();
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks.map((b) => [b.id, b.type, b.props.icon, b.props.backgroundColor])).toEqual(tree.map((t) => [t.id, 'callout', '⚠️', 'yellow']));
    expect(textOf(blocks[6]!)).toBe("Notion'daki «kanban_magic» bloğu taşınamadı.");
    expect(blocks[4]!.children.map(textOf)).toEqual(['Sekme içeriği']);
    expect(ctx.report.items.map((i) => [i.what, i.detail])).toEqual([
      ['block:unsupported', 'unsupported'],
      ['block:ai', 'ai_block'],
      ['block:meeting_notes', 'meeting_notes'],
      ['block:transcription', 'transcription'],
      ['block:tab', 'tab'],
      ['block:form', 'form'],
      ['block:unsupported', 'kanban_magic'],
    ]);
  });

  it('an override wins: bookmark keeps the id as a bookmark, drop leaves nothing', () => {
    const tree = [nb('unsupported', {}), nb('unsupported', {}), para('Kalan')];
    const ctx = makeCtx({ overrides: { [tree[0]!.id]: { type: 'bookmark', url: 'https://example.test/pano' }, [tree[1]!.id]: { type: 'drop' } } });
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks.map((b) => [b.id, b.type])).toEqual([
      [tree[0]!.id, 'bookmark'],
      [tree[2]!.id, 'paragraph'],
    ]);
    expect(blocks[0]!.props.url).toBe('https://example.test/pano');
  });

  it('a legacy template block gives its children and is reported', () => {
    const tree = [nb('template', { rich_text: [text('Şablon')] }, [para('Bir'), para('İki')])];
    const ctx = makeCtx();
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks.map((b) => b.id)).toEqual(tree[0]!.children.map((c) => c.id));
    expect(whats(ctx)).toEqual(['block:template']);
  });

  it('an override turns an unsupported linked view into a database block and a linked_view record with id uuidv5(host:block)', () => {
    const block = nb('unsupported', {});
    const defs = [{ name: 'Panom', type: 'board' }, { name: 'Liste', type: 'list' }];
    const seen: [object[] | null, string][] = [];
    const ctx = makeCtx({
      overrides: { [block.id]: { type: 'linked_view', data_source_id: DS_LINKED } },
      views: { [block.id]: defs },
      viewsOf: (d, db) => (seen.push([d, db]), makeCtx().viewsOf(d, db)),
    });
    const { blocks, linkedViews } = transformBlocks([block], ctx);
    const linkId = uuidv5(`${PAGE}:${block.id}`);
    expect(linkedViewId(PAGE, block.id)).toBe(linkId);
    // RFC 4122's own example: the name-based id of www.example.com in the DNS namespace.
    expect(uuidv5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
    expect(blocks).toEqual([{ id: block.id, type: 'database', props: { databaseId: DB_LINKED, linkId }, children: [] }]);
    expect(seen).toEqual([[defs, DB_LINKED]]);
    expect(linkedViews).toHaveLength(1);
    expect(linkedViews[0]).toMatchObject({ kind: 'linked_view', id: linkId, host: PAGE, block: block.id, database: DB_LINKED });
    expect(linkedViews[0]!.views.map((v) => v.name)).toEqual(['Panom', 'Liste']);
    expect(ctx.report.items).toEqual([]);
  });

  it("a linked view's own view definition is used when the inventory has none", () => {
    const block = nb('unsupported', {});
    const seen: (object[] | null)[] = [];
    const ctx = makeCtx({
      overrides: { [block.id]: { type: 'linked_view', data_source_id: DS_LINKED, view: { name: 'Tek' } } },
      viewsOf: (d, db) => (seen.push(d), makeCtx().viewsOf(d, db)),
    });
    transformBlocks([block], ctx);
    expect(seen).toEqual([[{ name: 'Tek' }]]);
  });

  it('a linked view of a data source outside the extract is the warning callout and reported', () => {
    const block = nb('unsupported', {});
    const ctx = makeCtx({ overrides: { [block.id]: { type: 'linked_view', data_source_id: '3d000000-0000-4000-8000-0000000000aa' } } });
    const { blocks, linkedViews } = transformBlocks([block], ctx);
    expect(blocks[0]).toMatchObject({ id: block.id, type: 'callout' });
    expect(linkedViews).toEqual([]);
    expect(whats(ctx)).toEqual(['block:unsupported']);
  });

  it('an inline child database becomes a database block with an empty linkId', () => {
    const tree = [nb('child_database', { title: 'Satır içi' }, [], DB_INLINE)];
    const { blocks, linkedViews } = transformBlocks(tree, makeCtx());
    expect(blocks).toEqual([{ id: DB_INLINE, type: 'database', props: { databaseId: DB_INLINE, linkId: '' }, children: [] }]);
    expect(linkedViews).toEqual([]);
  });

  it('51 linked views on a page → 50 kept and linked_view:cut', () => {
    const tree = Array.from({ length: 51 }, () => nb('unsupported', {}));
    const ctx = makeCtx({ overrides: Object.fromEntries(tree.map((b) => [b.id, { type: 'linked_view' as const, data_source_id: DS_LINKED }])) });
    const { blocks, linkedViews } = transformBlocks(tree, ctx);
    expect(linkedViews).toHaveLength(50);
    expect(blocks.filter((b) => b.type === 'database')).toHaveLength(50);
    expect(blocks[50]).toMatchObject({ id: tree[50]!.id, type: 'callout' });
    expect(ctx.report.items).toEqual([{ kind: 'dropped', object: tree[50]!.id, what: 'linked_view:cut', detail: 'page' }]);
  });

  it('a view set over 100 views is cut to 100 and reported', () => {
    const block = nb('unsupported', {});
    const defs = Array.from({ length: 101 }, (_, i) => ({ name: `Görünüm ${i}` }));
    const ctx = makeCtx({ overrides: { [block.id]: { type: 'linked_view', data_source_id: DS_LINKED } }, views: { [block.id]: defs } });
    const { linkedViews } = transformBlocks([block], ctx);
    expect(linkedViews[0]!.views).toHaveLength(100);
    expect(ctx.report.items).toEqual([{ kind: 'dropped', object: block.id, what: 'linked_view:cut', detail: 'views' }]);
  });

  // Task 11b (P8-R95 e): an empty media placeholder holds nothing to lose, so it is `mapped`; an
  // embed with no address is the same placeholder. Review 6 (P8-R99): only a truly empty one — an
  // address the import refuses is `link:unsafe`, a payload type it does not know is unsupported.
  it('an empty PDF or embed block is left out and reported as mapped; a refused address or an unknown payload type is not empty', () => {
    const tree = [
      nb('pdf', { type: 'external', external: { url: '' }, caption: [] }),
      nb('image', { type: 'external', external: { url: 'javascript:alert(1)' }, caption: [] }),
      nb('embed', { url: '', caption: [] }),
      nb('embed', { url: '  ', caption: [text('Alt yazı')] }),
      nb('video', { type: 'file_upload', file_upload: { id: 'f0000000-0000-4000-8000-000000000001' }, caption: [] }),
      nb('file', { type: 'file', file: { url: '' }, caption: [] }),
      para('Sonra'),
    ];
    const ctx = makeCtx();
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks.map((b) => [b.id, b.type])).toEqual([
      [tree[1]!.id, 'callout'],
      [uuidv5(`${tree[3]!.id}:caption`), 'paragraph'],
      [tree[4]!.id, 'callout'],
      [tree[6]!.id, 'paragraph'],
    ]);
    expect(ctx.report.items).toEqual([
      { kind: 'mapped', object: tree[0]!.id, what: 'block:empty_media', detail: 'pdf' },
      { kind: 'dropped', object: tree[1]!.id, what: 'link:unsafe' },
      { kind: 'mapped', object: tree[2]!.id, what: 'block:empty_media', detail: 'embed' },
      { kind: 'mapped', object: tree[3]!.id, what: 'block:empty_media', detail: 'embed' },
      { kind: 'dropped', object: tree[4]!.id, what: 'block:media_unknown', detail: 'video:file_upload' },
      { kind: 'mapped', object: tree[5]!.id, what: 'block:empty_media', detail: 'file' },
    ]);
  });

  // Task 11b (P8-R95 c): the API answers a block it cannot give as `unsupported` with the real type
  // in `unsupported.block_type`; the report and the warning name that type.
  it('an unsupported block is reported and named by its block_type', () => {
    const tree = [nb('unsupported', { block_type: 'ai_block' }), nb('unsupported', {})];
    const ctx = makeCtx();
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks.map((b) => [b.id, b.type])).toEqual(tree.map((t) => [t.id, 'callout']));
    expect(ctx.report.items.map((i) => [i.kind, i.what, i.detail])).toEqual([
      ['unsupported', 'block:ai', 'ai_block'],
      ['unsupported', 'block:unsupported', 'unsupported'],
    ]);
  });

  // P8-R108: a Google Drive block has no address in the API; it becomes a labelled empty bookmark to fill in, and is mapped (never a diff).
  it('a drive block becomes a label and an empty bookmark, reported as mapped', () => {
    const tree = [nb('unsupported', { block_type: 'drive' })];
    const ctx = makeCtx();
    const { blocks } = transformBlocks(tree, ctx);
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'bookmark']);
    expect(textOf(blocks[0]!)).toBe("Google Drive bağlantısı — Notion'dan taşınamadı, buraya ekleyin");
    expect(blocks[1]!.id).toBe(tree[0]!.id);
    expect((blocks[1]!.props as { url: string }).url).toBe('');
    expect(ctx.report.items.map((i) => [i.kind, i.what, i.detail])).toEqual([['mapped', 'block:drive', 'drive']]);
    expect(structureProblem(blocks)).toBeNull();
  });

  it('the output passes parseBlocks and structureProblem', () => {
    const original = nb('synced_block', { synced_from: null }, [para('Ortak')]);
    const tree = [...everyType(), original, nb('synced_block', { synced_from: { type: 'block_id', block_id: original.id } })];
    const linked = nb('unsupported', {});
    tree.push(linked);
    const { blocks } = transformBlocks(tree, makeCtx({ overrides: { [linked.id]: { type: 'linked_view', data_source_id: DS_LINKED } } }));
    const json = JSON.parse(JSON.stringify(blocks));
    // parseBlocks gives every block back unchanged: no unknown type, no prop of the wrong kind, no repeated id.
    expect(parseBlocks(json)).toEqual(blocks);
    expect(structureProblem(blocks)).toBeNull();
    expect(new Set([...byId(blocks).keys()]).size).toBe(byId(blocks).size);
  });

  it('a one-column list is unwrapped and an empty column gets an empty paragraph', () => {
    const tree = [
      nb('column_list', {}, [nb('column', {}, [para('Tek')])]),
      nb('column_list', {}, [nb('column', {}, [para('Dolu')]), nb('column', {}, [])]),
    ];
    const { blocks } = transformBlocks(tree, makeCtx());
    expect(blocks[0]).toMatchObject({ id: tree[0]!.children[0]!.children[0]!.id, type: 'paragraph' });
    expect(blocks[1]!.type).toBe('columnList');
    expect(blocks[1]!.children[1]!.children).toHaveLength(1);
    expect(structureProblem(blocks)).toBeNull();
  });
});

describe('transformRichText', () => {
  const ctx = () => makeCtx();

  it('a mention of an unmigrated page becomes plain text and is reported', () => {
    const c = ctx();
    const out = transformRichText([text('Bkz. '), mention({ type: 'page', page: { id: UNMIGRATED } }, 'Eski plan')], c);
    expect(out).toEqual([
      { type: 'text', text: 'Bkz. ', styles: {} },
      { type: 'text', text: 'Eski plan', styles: {} },
    ]);
    expect(c.report.items).toEqual([{ kind: 'dropped', object: PAGE, what: 'mention:unmigrated', detail: UNMIGRATED }]);
  });

  it('a mention of a migrated page or database keeps its id', () => {
    const c = ctx();
    const out = transformRichText([mention({ type: 'page', page: { id: OTHER_PAGE } }, 'Alt sayfa'), mention({ type: 'database', database: { id: DB_FULL } }, 'Görevler')], c);
    expect(out).toEqual([
      { type: 'mention', props: { kind: 'page', id: OTHER_PAGE, date: '', label: 'Alt sayfa' }, content: undefined },
      { type: 'mention', props: { kind: 'page', id: DB_FULL, date: '', label: 'Görevler' }, content: undefined },
    ]);
    expect(c.report.items).toEqual([]);
  });

  it('a notion.so link to a migrated page becomes ${origin}/p/<id> with its #block anchor', () => {
    const block = 'b2000000-0000-4000-8000-000000000001';
    const out = transformRichText(
      [
        text('bağlantı', {}, `https://www.notion.so/workspace/Alt-sayfa-${hex(OTHER_PAGE)}?pvs=4#${hex(block)}`),
        text('kısa', {}, `/${hex(OTHER_PAGE)}`),
      ],
      ctx(),
    );
    expect(out).toEqual([
      { type: 'link', href: `${ORIGIN}/p/${OTHER_PAGE}#b-${block}`, content: [{ type: 'text', text: 'bağlantı', styles: {} }] },
      { type: 'link', href: `${ORIGIN}/p/${OTHER_PAGE}`, content: [{ type: 'text', text: 'kısa', styles: {} }] },
    ]);
  });

  it('a notion.so link to an unmigrated page keeps its absolute address and is reported', () => {
    const c = ctx();
    const out = transformRichText([text('eski', {}, `/${hex(UNMIGRATED)}`)], c);
    expect(out).toEqual([{ type: 'link', href: `https://www.notion.so/${hex(UNMIGRATED)}`, content: [{ type: 'text', text: 'eski', styles: {} }] }]);
    expect(c.report.items).toEqual([{ kind: 'dropped', object: PAGE, what: 'mention:unmigrated', detail: UNMIGRATED }]);
  });

  it('only http, https, mailto, tel and relative links are kept', () => {
    const out = transformRichText(
      [
        text('a', {}, 'https://example.test/x'),
        text('b', {}, 'mailto:ayse@ernation.test'),
        text('c', {}, 'tel:+900000000000'),
        text('d', {}, 'java\tscript:alert(1)'),
        text('e', {}, ' data:text/html,x'),
        text('f', {}, '/docs/rehber'),
      ],
      ctx(),
    );
    expect(out.map((i) => (i.type === 'link' ? i.href : `text:${(i as { text: string }).text}`))).toEqual([
      'https://example.test/x',
      'mailto:ayse@ernation.test',
      'tel:+900000000000',
      'text:d',
      'text:e',
      '/docs/rehber',
    ]);
  });

  it('an unsafe link keeps its text and is reported without its address', () => {
    const c = ctx();
    transformRichText([text('x', {}, 'javascript:alert(1)')], c);
    expect(c.report.items).toEqual([{ kind: 'dropped', object: PAGE, what: 'link:unsafe' }]);
  });

  it('a date range mention reads as two date mentions with an arrow', () => {
    const out = transformRichText([mention({ type: 'date', date: { start: '2025-03-01', end: '2025-03-05', time_zone: null } }, 'x')], ctx());
    expect(out).toEqual([
      { type: 'mention', props: { kind: 'date', id: '', date: '2025-03-01', label: '' }, content: undefined },
      { type: 'text', text: ' → ', styles: {} },
      { type: 'mention', props: { kind: 'date', id: '', date: '2025-03-05', label: '' }, content: undefined },
    ]);
  });

  it('a user mention keeps the mapped id', () => {
    const c = ctx();
    const out = transformRichText([mention({ type: 'user', user: { object: 'user', id: NOTION_AYSE } }, '@Ayşe Yılmaz')], c);
    expect(out).toEqual([{ type: 'mention', props: { kind: 'user', id: ERN_AYSE, date: '', label: 'Ayşe Yılmaz' }, content: undefined }]);
  });

  it('bold red text keeps both styles', () => {
    const out = transformRichText([text('Acil', { bold: true, color: 'red' }), text('zemin', { italic: true, strikethrough: true, underline: true, code: true, color: 'yellow_background' })], ctx());
    expect(out).toEqual([
      { type: 'text', text: 'Acil', styles: { bold: true, textColor: 'red' } },
      { type: 'text', text: 'zemin', styles: { italic: true, strike: true, underline: true, code: true, backgroundColor: 'yellow' } },
    ]);
  });

  it('a date mention, a link mention and an inline equation', () => {
    const out = transformRichText(
      [
        mention({ type: 'date', date: { start: '2025-03-14', end: null, time_zone: null } }, 'March 14, 2025'),
        mention({ type: 'date', date: { start: '2025-03-14T10:30:00.000+03:00', end: null, time_zone: null } }, 'x'),
        mention({ type: 'date', date: { start: '2025-03-14T10:30:00.000+05:00', end: null, time_zone: null } }, 'y'),
        mention({ type: 'link_preview', link_preview: { url: 'https://example.test/pr/1' } }, 'https://example.test/pr/1'),
        mention({ type: 'link_mention', link_mention: { href: 'https://example.test/doc', title: 'Belge' } }, 'Belge'),
        { type: 'equation', equation: { expression: 'x^2' }, annotations: ann(), plain_text: 'x^2', href: null },
      ],
      ctx(),
    );
    expect(out).toEqual([
      { type: 'mention', props: { kind: 'date', id: '', date: '2025-03-14', label: '' }, content: undefined },
      { type: 'mention', props: { kind: 'date', id: '', date: '2025-03-14T10:30', label: '' }, content: undefined },
      { type: 'mention', props: { kind: 'date', id: '', date: '2025-03-14T05:30', label: '' }, content: undefined },
      { type: 'link', href: 'https://example.test/pr/1', content: [{ type: 'text', text: 'https://example.test/pr/1', styles: {} }] },
      { type: 'link', href: 'https://example.test/doc', content: [{ type: 'text', text: 'Belge', styles: {} }] },
      { type: 'inlineEquation', props: { latex: 'x^2' }, content: undefined },
    ]);
  });
});
