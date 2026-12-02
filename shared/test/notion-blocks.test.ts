import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { applyBlockOps, readBlocks, writeBlocks } from '../src/blocks/yjs';
import type { Block, InlineContent } from '../src/blocks/types';
import {
  containerIds, fromNotionBlocks, fromNotionBlockUpdate, MAX_BLOCKS_PER_REQUEST, notionBlockType, notionChildren, tableRowId, toNotionBlock, type BlockCtx,
} from '../src/notion';

// Plan 7 Task 5: blocks in Notion's shape (Notion-Version 2025-09-03) and Notion's block inputs back
// to BlockNote blocks (P7-R46/F39, P7-R12/F5). An invented page: every mapped type both ways.

const ORIGIN = 'https://ernation.test';
const PAGE = '11111111-1111-4111-8111-111111111111';
const SEEN = '22222222-2222-4222-8222-222222222222';
const HIDDEN = '33333333-3333-4333-8333-333333333333';
const DB = '44444444-4444-4444-8444-444444444444';
const HIDDEN_DB = '55555555-5555-4555-8555-555555555555';
const ALI = '66666666-6666-4666-8666-666666666666';
const FILE = '77777777-7777-4777-8777-777777777777';
const visible = new Set([PAGE, SEEN, DB]);
const titles: Record<string, { title: string; kind: string }> = {
  [SEEN]: { title: 'Görünen sayfa', kind: 'page' },
  [DB]: { title: 'Görevler', kind: 'database' },
  [HIDDEN]: { title: 'Gizli bordro', kind: 'page' },
  [HIDDEN_DB]: { title: 'Gizli tablo', kind: 'database' },
};
const CTX: BlockCtx = {
  origin: ORIGIN, now: Date.UTC(2026, 11, 2, 10), tz: 'UTC', lang: 'tr', dataSourceOf: (id) => id,
  visible: (id) => visible.has(id),
  ref: (id) => (visible.has(id) ? titles[id] ?? null : null),
  pageId: PAGE,
  times: { created_at: Date.UTC(2026, 10, 1), edited_at: Date.UTC(2026, 11, 1), created_by: ALI, edited_by: ALI },
};

let n = 0;
const id = () => `aaaaaaaa-aaaa-4aaa-8aaa-${String(++n).padStart(12, '0')}`;
const t = (text: string, styles: Record<string, unknown> = {}): InlineContent => ({ type: 'text', text, styles } as InlineContent);
const blk = (type: Block['type'], props: Record<string, string | number | boolean> = {}, content?: Block['content'], children: Block[] = []): Block =>
  ({ id: id(), type, props, ...(content !== undefined ? { content } : {}), children }) as Block;

/** A request block (Notion's input shape) from a block object and its children, as a client copies what it read. */
function asInput(o: Record<string, unknown>, kids: Record<string, unknown>[] = []): Record<string, unknown> {
  const type = o.type as string;
  const value = { ...(o[type] as Record<string, unknown>) };
  if (kids.length) value.children = kids;
  return { object: 'block', type, [type]: value };
}
/** The whole subtree of `b` as Notion input (children through notionChildren, tables' rows included). */
function inputOf(b: Block): Record<string, unknown> {
  const o = toNotionBlock(b, CTX) as Record<string, unknown>;
  const kids = notionChildren(b, CTX).map((k, i) => {
    const child = b.type === 'table' ? null : b.children[i]!;
    return child ? inputOf(child) : asInput(k as Record<string, unknown>);
  });
  return asInput(o, kids);
}
/** Blocks without ids and with default props filled, for comparing a round trip. */
function shape(blocks: Block[]): unknown {
  const d = new Y.Doc();
  writeBlocks(d, blocks, 'replace');
  const strip = (b: Block): unknown => ({ ...b, id: '-', children: b.children.map(strip) });
  return readBlocks(d).map(strip);
}

describe('toNotionBlock and fromNotionBlocks', () => {
  it('every mapped type both ways on an invented page', () => {
    const page: Block[] = [
      blk('paragraph', { textColor: 'red' }, [t('Merhaba '), t('dünya', { bold: true })], [blk('paragraph', {}, [t('iç içe')])]),
      blk('heading', { level: 1 }, [t('Bir')]),
      blk('heading', { level: 2, isToggleable: true }, [t('İki')], [blk('paragraph', {}, [t('açılır')])]),
      blk('heading', { level: 3, backgroundColor: 'blue' }, [t('Üç')]),
      blk('bulletListItem', {}, [t('madde')]),
      blk('numberedListItem', {}, [t('sıra')]),
      blk('checkListItem', { checked: true }, [t('bitti')]),
      blk('quote', {}, [t('alıntı')]),
      blk('callout', { icon: '🚀', backgroundColor: 'green' }, [t('not')]),
      blk('toggleListItem', {}, [t('aç')], [blk('bulletListItem', {}, [t('içeride')])]),
      blk('codeBlock', { language: 'text' }, [t('düz')]),
      blk('codeBlock', { language: 'typescript', caption: 'örnek' }, [t('const x = 1;')]),
      blk('divider'),
      blk('table', {}, {
        type: 'tableContent', columnWidths: [null, null], headerRows: 1,
        rows: [
          { cells: [{ type: 'tableCell', props: {}, content: [t('A')] }, { type: 'tableCell', props: {}, content: [t('B')] }] },
          { cells: [{ type: 'tableCell', props: {}, content: [t('1')] }, { type: 'tableCell', props: {}, content: [t('2')] }] },
        ],
      } as never),
      blk('columnList', {}, undefined, [blk('column', {}, undefined, [blk('paragraph', {}, [t('sol')])]), blk('column', {}, undefined, [blk('paragraph', {}, [t('sağ')])])]),
      blk('image', { url: 'https://ornek.test/resim.png', caption: 'Resim' }),
      blk('image', { url: `/api/files/${PAGE}/${FILE}` }),
      blk('file', { url: `/api/files/${PAGE}/${FILE}`, name: 'rapor.pdf' }),
      blk('video', { url: 'https://ornek.test/v.mp4' }),
      blk('audio', { url: 'https://ornek.test/a.mp3' }),
      blk('pdf', { url: 'https://ornek.test/b.pdf' }),
      blk('bookmark', { url: 'https://ornek.test/makale' }),
      blk('equation', { latex: 'e^{i\\pi}+1=0' }),
      // A page link's label is the app's cached title; Notion's link_to_page has none (the room fills it on a write).
      blk('pageLink', { pageId: SEEN }),
    ];
    const out = page.map((b) => toNotionBlock(b, CTX)) as Record<string, any>[];
    expect(out.map((o) => o.type)).toEqual([
      'paragraph', 'heading_1', 'heading_2', 'heading_3', 'bulleted_list_item', 'numbered_list_item', 'to_do', 'quote', 'callout', 'toggle', 'code', 'code',
      'divider', 'table', 'column_list', 'image', 'image', 'file', 'video', 'audio', 'pdf', 'bookmark', 'equation', 'link_to_page',
    ]);
    // The envelope every block carries: the page's times, its parent, never trashed.
    expect(out[0]).toEqual({
      object: 'block', id: page[0]!.id, parent: { type: 'page_id', page_id: PAGE },
      created_time: '2026-11-01T00:00:00.000Z', last_edited_time: '2026-12-01T00:00:00.000Z',
      created_by: { object: 'user', id: ALI }, last_edited_by: { object: 'user', id: ALI },
      has_children: true, archived: false, in_trash: false, type: 'paragraph',
      paragraph: {
        rich_text: [
          expect.objectContaining({ type: 'text', plain_text: 'Merhaba ', annotations: expect.objectContaining({ bold: false }) }),
          expect.objectContaining({ plain_text: 'dünya', annotations: expect.objectContaining({ bold: true }) }),
        ],
        color: 'red',
      },
    });
    expect(out[2]!.heading_2).toMatchObject({ is_toggleable: true, color: 'default' });
    expect(out[3]!.heading_3.color).toBe('blue_background');
    expect(out[6]!.to_do.checked).toBe(true);
    expect(out[8]!.callout).toMatchObject({ icon: { type: 'emoji', emoji: '🚀' }, color: 'green_background' });
    expect(out[10]!.code).toMatchObject({ language: 'plain text', caption: [] });
    expect(out[11]!.code).toMatchObject({ language: 'typescript', caption: [expect.objectContaining({ plain_text: 'örnek' })] });
    expect(out[13]!).toMatchObject({ has_children: true, table: { table_width: 2, has_column_header: true, has_row_header: false } });
    expect(out[15]!.image).toEqual({ caption: [expect.objectContaining({ plain_text: 'Resim' })], type: 'external', external: { url: 'https://ornek.test/resim.png' } });
    expect(out[16]!.image).toEqual({ caption: [], type: 'file', file: { url: `${ORIGIN}/api/files/${PAGE}/${FILE}`, expiry_time: '2026-12-02T11:00:00.000Z' } });
    expect(out[17]!.file).toMatchObject({ name: 'rapor.pdf', type: 'file' });
    expect(out[22]!.equation).toEqual({ expression: 'e^{i\\pi}+1=0' });
    expect(out[23]!.link_to_page).toEqual({ type: 'page_id', page_id: SEEN });
    // A table's rows are its children, with ids derived from the table's.
    const rows = notionChildren(page[13]!, CTX) as Record<string, any>[];
    expect(rows.map((r) => r.id)).toEqual([tableRowId(page[13]!.id, 0), tableRowId(page[13]!.id, 1)]);
    expect(rows[1]).toMatchObject({ type: 'table_row', has_children: false, parent: { type: 'block_id', block_id: page[13]!.id } });
    expect(rows[1]!.table_row.cells.map((c: any[]) => c.map((x) => x.plain_text).join(''))).toEqual(['1', '2']);
    // A column list's children are columns, whose children are blocks.
    const cols = notionChildren(page[14]!, CTX) as Record<string, any>[];
    expect(cols.map((c) => [c.type, c.has_children, c.parent])).toEqual([
      ['column', true, { type: 'block_id', block_id: page[14]!.id }],
      ['column', true, { type: 'block_id', block_id: page[14]!.id }],
    ]);

    // Back: the same blocks (new ids), every prop as it was (a `file` address must be one of the workspace's files).
    const r = fromNotionBlocks(page.map(inputOf), id, { origin: ORIGIN });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(shape(r.blocks)).toEqual(shape(page));
  });

  it('Notion inputs the read side does not give: heading_4, an external callout icon, colours, a database link', () => {
    const r = fromNotionBlocks([
      { heading_4: { rich_text: [{ text: { content: 'Dört' } }] } },
      { type: 'callout', callout: { rich_text: [], icon: { type: 'external', external: { url: 'https://x.test/i.png' } }, color: 'red' } },
      { type: 'paragraph', paragraph: { rich_text: [], color: 'purple_background' } },
      { type: 'link_to_page', link_to_page: { type: 'database_id', database_id: DB.replace(/-/g, '') } },
      { type: 'divider', divider: {} },
    ], id);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.blocks.map((b) => [b.type, b.props])).toEqual([
      ['heading', expect.objectContaining({ level: 4 })],
      ['callout', expect.objectContaining({ icon: '💡', backgroundColor: 'red' })],
      ['paragraph', expect.objectContaining({ backgroundColor: 'purple', textColor: 'default' })],
      ['pageLink', { pageId: DB, label: '' }],
      ['divider', {}],
    ]);
    // Levels 4–6 read as heading_3 (Notion has three).
    expect(toNotionBlock(r.blocks[0]!, CTX).type).toBe('heading_3');
  });

  it('an inline database → child_database; a linked view → unsupported; a button → unsupported', () => {
    const inline = blk('database', { databaseId: DB, linkId: '' });
    const linked = blk('database', { databaseId: DB, linkId: id() });
    const button = blk('button', { name: 'Ekle', blocks: '[]' });
    expect(toNotionBlock(inline, CTX)).toMatchObject({ id: DB, type: 'child_database', child_database: { title: 'Görevler' }, has_children: false });
    expect(toNotionBlock(linked, CTX)).toMatchObject({ id: linked.id, type: 'unsupported', unsupported: {}, has_children: false });
    expect(toNotionBlock(button, CTX)).toMatchObject({ id: button.id, type: 'unsupported', unsupported: {} });
    // A child page is the page itself: its block id is the page's id.
    expect(toNotionBlock(blk('subpage', { pageId: SEEN, label: 'Eski ad' }), CTX)).toMatchObject({ id: SEEN, type: 'child_page', child_page: { title: 'Görünen sayfa' }, has_children: true });
  });

  it('child_page, link_to_page and child_database of hidden pages carry no id or title; a hidden page and a missing one read alike', () => {
    const missing = '99999999-9999-4999-8999-999999999999';
    const label = 'Erişilemeyen sayfa';
    const read = (target: string, dbTarget: string) => {
      const blocks = [
        { ...blk('subpage', { pageId: target, label: 'Gizli bordro' }), id: 'b1' },
        { ...blk('pageLink', { pageId: target, label: 'Gizli bordro' }), id: 'b2' },
        { ...blk('database', { databaseId: dbTarget, linkId: '' }), id: 'b3' },
        { ...blk('image', { url: `/api/files/${target}/${FILE}`, caption: 'bordro' }), id: 'b4' },
        { ...blk('bookmark', { url: `${ORIGIN}/p/${target}` }), id: 'b5' },
        { ...blk('paragraph', {}, [t('bak '), { type: 'mention', props: { kind: 'page', id: target, date: '', label: 'Gizli bordro' }, content: undefined }]), id: 'b6' },
      ] as Block[];
      return blocks.map((b) => toNotionBlock(b, CTX));
    };
    const hidden = read(HIDDEN, HIDDEN_DB);
    expect(JSON.stringify(hidden)).toEqual(JSON.stringify(read(missing, missing)));
    const text = JSON.stringify(hidden);
    for (const leak of [HIDDEN, HIDDEN_DB, 'Gizli', 'bordro', FILE]) expect(text).not.toContain(leak);
    expect(hidden.map((o) => o.type)).toEqual(['child_page', 'paragraph', 'child_database', 'paragraph', 'paragraph', 'paragraph']);
    expect(hidden[0]).toMatchObject({ id: 'b1', child_page: { title: label }, has_children: false });
    expect((hidden[1] as any).paragraph.rich_text).toEqual([expect.objectContaining({ plain_text: label, href: null })]);
    expect(hidden[2]).toMatchObject({ id: 'b3', child_database: { title: label }, has_children: false });
    // The mention is a placeholder a write may bring back ($hidden, P7-R52).
    expect((hidden[5] as any).paragraph.rich_text[1]).toMatchObject({ plain_text: label, $hidden: 0 });
    // English labels follow the reader's language.
    expect(toNotionBlock({ ...blk('subpage', { pageId: HIDDEN }), id: 'x' }, { ...CTX, lang: 'en' })).toMatchObject({ child_page: { title: 'Inaccessible page' } });
  });

  it('a file_upload media block names its upload (`file_upload:<id>`), for Task 7 to resolve before any write', () => {
    const upload = '88888888-8888-4888-8888-888888888888';
    const r = fromNotionBlocks([{ type: 'image', image: { type: 'file_upload', file_upload: { id: upload } } }], id);
    expect(r).toEqual({ ok: true, blocks: [expect.objectContaining({ type: 'image', props: expect.objectContaining({ url: `file_upload:${upload}` }) })] });
    // Anything else that is not an address ErNation holds is refused.
    expect(fromNotionBlocks([{ type: 'image', image: { type: 'file_upload', file_upload: { id: 'nope' } } }], id)).toEqual({ ok: false, code: 'invalid_block' });
    expect(fromNotionBlocks([{ type: 'image', image: { type: 'external', external: { url: 'javascript:alert(1)' } } }], id)).toEqual({ ok: false, code: 'invalid_block' });
    expect(fromNotionBlocks([{ type: 'file', file: { type: 'file', file: { url: 'https://elsewhere.test/a.pdf' } } }], id)).toEqual({ ok: false, code: 'invalid_block' });
  });

  it(`a ${MAX_BLOCKS_PER_REQUEST + 1}-block request → too_many_blocks {max: ${MAX_BLOCKS_PER_REQUEST}}; a text over 2,000 characters → text_too_long`, () => {
    const para = { type: 'paragraph', paragraph: { rich_text: [{ text: { content: 'x' } }] } };
    expect(fromNotionBlocks(Array(MAX_BLOCKS_PER_REQUEST).fill(para), id).ok).toBe(true);
    expect(fromNotionBlocks(Array(MAX_BLOCKS_PER_REQUEST + 1).fill(para), id)).toEqual({ ok: false, code: 'too_many_blocks', params: { max: MAX_BLOCKS_PER_REQUEST } });
    // A nested list counts too (Notion: 100 per children array).
    expect(fromNotionBlocks([{ type: 'toggle', toggle: { rich_text: [], children: Array(MAX_BLOCKS_PER_REQUEST + 1).fill(para) } }], id)).toEqual({ ok: false, code: 'too_many_blocks', params: { max: MAX_BLOCKS_PER_REQUEST } });
    expect(fromNotionBlocks([{ type: 'paragraph', paragraph: { rich_text: [{ text: { content: 'y'.repeat(2001) } }] } }], id)).toEqual({ ok: false, code: 'text_too_long', params: { max: 2000 } });
  });

  it('three nesting levels → invalid_block (columns do not count as a level)', () => {
    const leaf = { type: 'paragraph', paragraph: { rich_text: [] } };
    const two = { type: 'toggle', toggle: { rich_text: [], children: [leaf] } };
    expect(fromNotionBlocks([two], id).ok).toBe(true);
    expect(fromNotionBlocks([{ type: 'toggle', toggle: { rich_text: [], children: [two] } }], id)).toEqual({ ok: false, code: 'invalid_block' });
    const col = { type: 'column', column: { children: [leaf] } };
    expect(fromNotionBlocks([{ type: 'column_list', column_list: { children: [col, col] } }], id).ok).toBe(true);
    // A column outside a column list, or a list of one column, is no layout BlockNote holds.
    expect(fromNotionBlocks([col], id)).toEqual({ ok: false, code: 'invalid_block' });
    expect(fromNotionBlocks([{ type: 'column_list', column_list: { children: [col] } }], id)).toEqual({ ok: false, code: 'invalid_block' });
  });

  it('an unknown Notion type → invalid_block; so are the types a block write cannot create', () => {
    for (const input of [
      { type: 'synced_block', synced_block: {} },
      { type: 'child_page', child_page: { title: 'Yeni' } },
      { type: 'child_database', child_database: { title: 'Yeni' } },
      { type: 'unsupported', unsupported: {} },
      { type: 'paragraph' },
      { paragraph: {}, toggle: {} },
      { type: 'table', table: { table_width: 2, children: [{ type: 'table_row', table_row: { cells: [[]] } }] } },
      'paragraph',
    ]) expect(fromNotionBlocks([input], id), JSON.stringify(input)).toEqual({ ok: false, code: 'invalid_block' });
    expect(fromNotionBlocks({ not: 'a list' }, id)).toEqual({ ok: false, code: 'invalid_block' });
  });

  it('an unknown BlockNote type → unsupported', () => {
    for (const type of ['mermaid', 'toc', 'breadcrumb', 'gelecekteki_tur']) {
      expect(toNotionBlock(blk(type as Block['type']), CTX)).toMatchObject({ type: 'unsupported', unsupported: {}, has_children: false });
    }
  });
});

describe('the container index and block updates', () => {
  it('containerIds: blocks with children, tables and layout blocks; never a sub-page or database block, nor a button template', () => {
    const inner = blk('paragraph', {}, [t('a')]);
    const toggle = blk('toggleListItem', {}, [t('t')], [inner]);
    const table = blk('table', {}, { type: 'tableContent', columnWidths: [null], rows: [{ cells: [{ type: 'tableCell', props: {}, content: [] }] }] } as never);
    const col1 = blk('column', {}, undefined, [blk('paragraph')]);
    const col2 = blk('column', {}, undefined, [blk('paragraph')]);
    const list = blk('columnList', {}, undefined, [col1, col2]);
    const sub = blk('subpage', { pageId: SEEN }, undefined, [blk('paragraph')]);
    const button = blk('button', { blocks: JSON.stringify([blk('toggleListItem', {}, [], [blk('paragraph')])]) });
    expect(containerIds([toggle, table, list, sub, button, blk('paragraph')])).toEqual([toggle.id, table.id, list.id, col1.id, col2.id].sort());
  });

  it('fromNotionBlockUpdate: the fields of the type, nothing else; notionBlockType tells whether it matches', () => {
    expect(fromNotionBlockUpdate('to_do', { rich_text: [{ text: { content: 'yeni' } }], checked: true, color: 'blue' })).toEqual({
      ok: true, props: { checked: true, textColor: 'blue', backgroundColor: 'default' }, content: [{ type: 'text', text: 'yeni', styles: {} }],
    });
    expect(fromNotionBlockUpdate('heading_2', { is_toggleable: false })).toEqual({ ok: true, props: { isToggleable: false } });
    expect(fromNotionBlockUpdate('code', { language: 'plain text' })).toEqual({ ok: true, props: { language: 'text' } });
    expect(fromNotionBlockUpdate('to_do', { checked: 'yes' })).toEqual({ ok: false, code: 'invalid_block' });
    expect(fromNotionBlockUpdate('image', { caption: [] })).toEqual({ ok: false, code: 'invalid_block' });
    expect(fromNotionBlockUpdate('paragraph', { rich_text: [{ text: { content: 'z'.repeat(2001) } }] })).toEqual({ ok: false, code: 'text_too_long', params: { max: 2000 } });
    expect(notionBlockType(blk('heading', { level: 5 }))).toBe('heading_3');
    expect(notionBlockType(blk('toggleListItem'))).toBe('toggle');
  });

  it('applyBlockOps: appends after a block inside a container, updates a block in place, deletes a nested one (its empty group goes)', () => {
    const doc = new Y.Doc();
    const a = blk('paragraph', {}, [t('a')]);
    const b = blk('paragraph', {}, [t('b')]);
    const toggle = blk('toggleListItem', {}, [t('t')], [a, b]);
    const last = blk('paragraph', {}, [t('son')], [blk('paragraph', {}, [t('tek')])]);
    writeBlocks(doc, [toggle, last], 'replace');
    const x = blk('paragraph', {}, [t('x')]);
    applyBlockOps(doc, [
      { op: 'append', parent: toggle.id, after: a.id, blocks: [x] },
      { op: 'update', id: toggle.id, block: { ...toggle, props: { ...toggle.props, textColor: 'red' }, content: [t('T')] }, content: true },
      { op: 'delete', id: last.children[0]!.id },
    ]);
    const got = readBlocks(doc);
    expect(got[0]!.children.map((c) => (c.content as InlineContent[])[0]).map((i) => (i as { text: string }).text)).toEqual(['a', 'x', 'b']);
    expect(got[0]!.props.textColor).toBe('red');
    expect(got[0]!.content).toEqual([t('T')]);
    expect(got[1]!.children).toEqual([]);
    // An append to the page (no parent) without `after` goes to the end; an append to a leaf opens its group.
    applyBlockOps(doc, [{ op: 'append', parent: null, after: null, blocks: [blk('divider')] }, { op: 'append', parent: last.id, after: null, blocks: [blk('paragraph', {}, [t('yeni')])] }]);
    const again = readBlocks(doc);
    expect(again.map((c) => c.type)).toEqual(['toggleListItem', 'paragraph', 'divider']);
    expect(again[1]!.children).toHaveLength(1);
    // An unknown block throws before anything is written.
    const before = JSON.stringify(readBlocks(doc));
    expect(() => applyBlockOps(doc, [{ op: 'delete', id: a.id }, { op: 'delete', id: 'yok' }])).toThrow();
    expect(JSON.stringify(readBlocks(doc))).toBe(before);
  });
});
