import { blocksToSearchText, MAX_COMMENT_BODY_BYTES, MAX_COMMENT_CHARS, MAX_THREADS_MAP_BYTES, validateCommentBody } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import { fileSourceKey } from '../src/transform/icons';
import type { ReportItem } from '../src/transform/rich-text';
import { transformBlocks, type BlocksCtx, type NotionBlockTree } from '../src/transform/blocks';
import { transformThreads, type NotionComment, type ThreadsCtx } from '../src/transform/threads';

// Plan 8 Task 9 (F17, F48): Notion comments (unresolved only, page and block level) become
// ErNation thread records: one per discussion, Notion's ids kept, authors mapped, bodies within
// Plan 6's comment caps.

const PAGE = '1f000000-0000-4000-8000-000000000001';
const BLOCK = 'b1000000-0000-4000-8000-000000000001';
const OTHER_PAGE = '1f000000-0000-4000-8000-000000000002';
const DISC_1 = 'd1000000-0000-4000-8000-000000000001';
const DISC_2 = 'd1000000-0000-4000-8000-000000000002';
const NOTION_AYSE = '4e000000-0000-4000-8000-000000000001';
const NOTION_BORA = '4e000000-0000-4000-8000-000000000002';
const ERN_AYSE = '5e000000-0000-4000-8000-000000000001';
const ERN_BORA = '5e000000-0000-4000-8000-000000000002';

type Sink = { items: ReportItem[]; add(i: ReportItem): void };
const makeCtx = (anchors: ThreadsCtx['anchors'] = { kept: new Set([BLOCK]), moved: new Map() }): ThreadsCtx & { report: Sink } => ({
  anchors,
  people: new Map([
    [NOTION_AYSE, ERN_AYSE],
    [NOTION_BORA, ERN_BORA],
  ]),
  migrated: new Set([PAGE, OTHER_PAGE]),
  origin: 'https://ernation.test',
  tz: 'Europe/Istanbul',
  pageId: PAGE,
  report: { items: [], add(i) { this.items.push(i); } },
});

const ann = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default' };
const text = (content: string) => ({ type: 'text', text: { content, link: null }, annotations: ann, plain_text: content, href: null });

let seq = 0;
function comment(o: { discussion: string; author: string; at: string; body: string[]; block?: string; edited?: string; attachments?: object[] }): NotionComment {
  return {
    object: 'comment',
    id: `c1000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
    discussion_id: o.discussion,
    parent: o.block ? { type: 'block_id', block_id: o.block } : { type: 'page_id', page_id: PAGE },
    created_by: { object: 'user', id: o.author },
    created_time: o.at,
    last_edited_time: o.edited ?? o.at,
    rich_text: o.body.map(text),
    ...(o.attachments ? { attachments: o.attachments } : {}),
  } as NotionComment;
}

const bodyText = (blocks: Parameters<typeof blocksToSearchText>[0]) => blocksToSearchText(blocks);

describe('transformThreads', () => {
  it('two comments with one discussion_id become one thread with both comments in order', () => {
    const first = comment({ discussion: DISC_1, author: NOTION_AYSE, at: '2025-03-01T09:00:00.000Z', body: ['İlk yorum'] });
    const reply = comment({ discussion: DISC_1, author: NOTION_BORA, at: '2025-03-01T10:00:00.000Z', edited: '2025-03-01T11:00:00.000Z', body: ['Yanıt'] });
    const other = comment({ discussion: DISC_2, author: NOTION_BORA, at: '2025-03-02T09:00:00.000Z', body: ['Ayrı'] });
    const ctx = makeCtx();
    // Input out of order: the thread orders by creation time.
    const threads = transformThreads([reply, other, first], ctx);
    expect(threads.map((t) => t.id)).toEqual([DISC_1, DISC_2]);
    const t = threads[0]!;
    expect(t).toMatchObject({ kind: 'thread', id: DISC_1, page: PAGE, anchor: { kind: 'page' }, resolved_at: null });
    expect(t.comments.map((c) => [c.id, c.author, c.created_at, c.edited_at])).toEqual([
      [first.id, ERN_AYSE, Date.parse('2025-03-01T09:00:00.000Z'), null],
      [reply.id, ERN_BORA, Date.parse('2025-03-01T10:00:00.000Z'), Date.parse('2025-03-01T11:00:00.000Z')],
    ]);
    expect(bodyText(t.comments[0]!.body)).toBe('İlk yorum');
    expect(t.comments[0]!.body).toHaveLength(1);
    expect(t.comments[0]!.body[0]!.type).toBe('paragraph');
    // Every body is one the room's comment check accepts.
    for (const c of t.comments) expect(validateCommentBody(c.body, { allowEmpty: false }).ok).toBe(true);
    // Stable ids for the body blocks: the same input gives the same records (the loader hashes them).
    expect(transformThreads([reply, other, first], makeCtx())).toEqual(threads);
    expect(ctx.report.items).toEqual([]);
  });

  it('a block comment is anchored to the block', () => {
    const c = comment({ discussion: DISC_1, author: NOTION_AYSE, at: '2025-03-01T09:00:00.000Z', body: ['Bu satıra bak'], block: BLOCK });
    const [t] = transformThreads([c], makeCtx());
    expect(t!.anchor).toEqual({ kind: 'block', block: BLOCK });
    expect(t!.page).toBe(PAGE);
  });

  it('a 12,000-character comment is cut at 10,000 and reported comment:cut', () => {
    const long = comment({ discussion: DISC_1, author: NOTION_AYSE, at: '2025-03-01T09:00:00.000Z', body: Array.from({ length: 6 }, (_, i) => String(i).repeat(2000)) });
    const ctx = makeCtx();
    const [t] = transformThreads([long], ctx);
    const text = bodyText(t!.comments[0]!.body);
    expect(Array.from(text)).toHaveLength(MAX_COMMENT_CHARS);
    expect(text).toBe(['0', '1', '2', '3', '4'].map((d) => d.repeat(2000)).join(''));
    expect(validateCommentBody(t!.comments[0]!.body, { allowEmpty: false }).ok).toBe(true);
    expect(ctx.report.items).toEqual([{ kind: 'dropped', object: long.id, what: 'comment:cut', detail: DISC_1 }]);
  });

  it('a comment over 16 KB of JSON is cut to fit', () => {
    // 2-byte letters: 9,000 characters are 18,000 bytes.
    const wide = comment({ discussion: DISC_1, author: NOTION_AYSE, at: '2025-03-01T09:00:00.000Z', body: Array.from({ length: 5 }, () => 'ğ'.repeat(1800)) });
    const ctx = makeCtx();
    const [t] = transformThreads([wide], ctx);
    const bytes = new TextEncoder().encode(JSON.stringify(t!.comments[0]!.body)).length;
    expect(bytes).toBeLessThanOrEqual(MAX_COMMENT_BODY_BYTES);
    expect(bytes).toBeGreaterThan(MAX_COMMENT_BODY_BYTES - 100);
    expect(validateCommentBody(t!.comments[0]!.body, { allowEmpty: false }).ok).toBe(true);
    expect(ctx.report.items.map((i) => i.what)).toEqual(['comment:cut']);
  });

  it("threads over the page's 1 MB map keep the comments that fit and are reported", () => {
    const big = Array.from({ length: 150 }, (_, i) =>
      comment({ discussion: DISC_1, author: NOTION_AYSE, at: new Date(Date.UTC(2025, 2, 1, 0, i)).toISOString(), body: Array.from({ length: 4 }, () => 'a'.repeat(2000)) }),
    );
    const ctx = makeCtx();
    const [t] = transformThreads(big, ctx);
    const bytes = new TextEncoder().encode(JSON.stringify(t!.comments)).length;
    expect(bytes).toBeLessThanOrEqual(MAX_THREADS_MAP_BYTES);
    // The room's own accounting (thread-ops.ts ENTRY_BYTES): body JSON + 400 a comment, + 800 for the thread's first.
    const charged = t!.comments.reduce((n, c, i) => n + JSON.stringify(c.body).length + (i === 0 ? 800 : 400), 0);
    expect(charged).toBeLessThanOrEqual(MAX_THREADS_MAP_BYTES);
    expect(t!.comments.length).toBeLessThan(150);
    expect(t!.comments.map((c) => c.id)).toEqual(big.slice(0, t!.comments.length).map((c) => c.id));
    expect(ctx.report.items).toEqual([{ kind: 'dropped', object: DISC_1, what: 'comment:cut', detail: String(150 - t!.comments.length) }]);
  });

  it('attachments become file blocks with ernfile: addresses; an image attachment an image block', () => {
    const url = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/a1/ekran.png';
    const c = comment({
      discussion: DISC_1,
      author: NOTION_AYSE,
      at: '2025-03-01T09:00:00.000Z',
      body: ['Ekte'],
      attachments: [
        { category: 'image', file: { url: `${url}?X-Amz-Signature=1`, expiry_time: '2025-03-01T10:00:00.000Z' } },
        { category: 'productivity', file: { url: 'https://prod-files-secure.s3.us-west-2.amazonaws.com/ws/a2/tablo.xlsx?sig=2', expiry_time: '2025-03-01T10:00:00.000Z' } },
      ],
    });
    const [t] = transformThreads([c], makeCtx());
    const body = t!.comments[0]!.body;
    expect(body.map((b) => b.type)).toEqual(['paragraph', 'image', 'file']);
    expect(body[1]!.props).toMatchObject({ url: `ernfile:${fileSourceKey(url)}`, name: 'ekran.png' });
    expect(body[2]!.props.name).toBe('tablo.xlsx');
  });

  it('an inline equation in a comment reads as code text (comments hold no equations)', () => {
    const c = {
      ...comment({ discussion: DISC_1, author: NOTION_AYSE, at: '2025-03-01T09:00:00.000Z', body: [] }),
      rich_text: [text('Formül: '), { type: 'equation', equation: { expression: 'a+b' }, annotations: ann, plain_text: 'a+b', href: null }],
    } as NotionComment;
    const [t] = transformThreads([c], makeCtx());
    expect(t!.comments[0]!.body[0]!.content).toEqual([
      { type: 'text', text: 'Formül: ', styles: {} },
      { type: 'text', text: 'a+b', styles: { code: true } },
    ]);
    expect(validateCommentBody(t!.comments[0]!.body, { allowEmpty: false }).ok).toBe(true);
  });

  it('an author missing from the people map stops the transform (preflight lists people first)', () => {
    const c = comment({ discussion: DISC_1, author: '4e000000-0000-4000-8000-0000000000ee', at: '2025-03-01T09:00:00.000Z', body: ['?'] });
    expect(() => transformThreads([c], makeCtx())).toThrow(/unmapped_user/);
  });

  it("a Turkish thread near the 1 MB map stays within the room's UTF-8 byte count", () => {
    // 2-byte letters: each body is about 14 KB of UTF-8 but about 7 K UTF-16 units.
    const many = Array.from({ length: 120 }, (_, i) =>
      comment({ discussion: DISC_1, author: NOTION_AYSE, at: new Date(Date.UTC(2025, 2, 1, 0, i)).toISOString(), body: ['ğüşıöç'.repeat(1166)] }),
    );
    const ctx = makeCtx();
    const [t] = transformThreads(many, ctx);
    const enc = new TextEncoder();
    const charged = t!.comments.reduce((n, c, i) => n + enc.encode(JSON.stringify(c.body)).length + (i === 0 ? 800 : 400), 0);
    expect(charged).toBeLessThanOrEqual(MAX_THREADS_MAP_BYTES);
    // The stored entries alone (UTF-8, as threadsMapBytes measures) fit too.
    expect(enc.encode(JSON.stringify(t!.comments)).length).toBeLessThanOrEqual(MAX_THREADS_MAP_BYTES);
    // Near the cap: one more comment would not have fitted.
    expect(charged + enc.encode(JSON.stringify(t!.comments[0]!.body)).length + 400).toBeGreaterThan(MAX_THREADS_MAP_BYTES);
    expect(t!.comments.length).toBeLessThan(120);
    expect(ctx.report.items).toEqual([{ kind: 'dropped', object: DISC_1, what: 'comment:cut', detail: String(120 - t!.comments.length) }]);
  });

  it('mentions of a person and of a migrated page stay in a comment body the room accepts', () => {
    const c = {
      ...comment({ discussion: DISC_1, author: NOTION_AYSE, at: '2025-03-01T09:00:00.000Z', body: ['Bak '] }),
      rich_text: [
        text('Bak '),
        { type: 'mention', mention: { type: 'user', user: { object: 'user', id: NOTION_BORA } }, annotations: ann, plain_text: '@Bora Kaya', href: null },
        text(' ve '),
        { type: 'mention', mention: { type: 'page', page: { id: OTHER_PAGE } }, annotations: ann, plain_text: 'Plan', href: null },
      ],
    } as NotionComment;
    const [t] = transformThreads([c], makeCtx());
    const content = t!.comments[0]!.body[0]!.content as { type: string; props?: { kind: string; id: string } }[];
    expect(content.filter((i) => i.type === 'mention').map((i) => [i.props!.kind, i.props!.id])).toEqual([
      ['user', ERN_BORA],
      ['page', OTHER_PAGE],
    ]);
    const checked = validateCommentBody(t!.comments[0]!.body, { allowEmpty: false });
    expect(checked.ok && checked.mentions).toEqual([ERN_BORA]);
    // The page mention is written by id only (P5b-R45): Notion's text of it is not kept; a person keeps their name.
    const labels = content.filter((i) => i.type === 'mention').map((i) => (i.props as { label?: string }).label);
    expect(labels).toEqual(['Bora Kaya', '']);
  });

  it('a comment with nothing the room would take is dropped and reported; its thread goes when it was the only one', () => {
    const empty = comment({ discussion: DISC_1, author: NOTION_AYSE, at: '2025-03-01T09:00:00.000Z', body: [] });
    const kept = comment({ discussion: DISC_2, author: NOTION_AYSE, at: '2025-03-01T10:00:00.000Z', body: ['Var'] });
    const ctx = makeCtx();
    const threads = transformThreads([empty, kept], ctx);
    expect(threads.map((t) => t.id)).toEqual([DISC_2]);
    expect(ctx.report.items).toEqual([{ kind: 'dropped', object: DISC_1, what: 'comment:cut', detail: '1' }]);
  });

  it("a comment time that does not parse takes the time before it and is reported", () => {
    const a = comment({ discussion: DISC_1, author: NOTION_AYSE, at: '2025-03-01T09:00:00.000Z', body: ['Bir'] });
    const b = comment({ discussion: DISC_1, author: NOTION_BORA, at: 'dün', body: ['İki'] });
    const ctx = makeCtx();
    const [t] = transformThreads([b, a], ctx);
    expect(t!.comments.map((c) => [c.id, c.created_at])).toEqual([
      [a.id, Date.parse('2025-03-01T09:00:00.000Z')],
      [b.id, Date.parse('2025-03-01T09:00:00.000Z')],
    ]);
    expect(ctx.report.items).toEqual([{ kind: 'mapped', object: b.id, what: 'comment:time_invalid', detail: DISC_1 }]);
  });
});

describe('thread anchors against the blocks the page keeps (review I1)', () => {
  let n = 0;
  const id = () => `b9000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
  const nb = (type: string, payload: Record<string, unknown>, children: NotionBlockTree[] = []) =>
    ({ object: 'block', id: id(), type, [type]: payload, has_children: children.length > 0, children }) as NotionBlockTree;
  const para = (s: string) => nb('paragraph', { rich_text: [text(s)], color: 'default' });

  // A page body with a table, a one-column list (unwrapped), a synced original and its reference, a
  // legacy template, a column list that stays, an empty image (dropped) and a dropped override.
  const row = nb('table_row', { cells: [[text('Ad')], [text('Puan')]] });
  const table = nb('table', { table_width: 2, has_column_header: false, has_row_header: false }, [row]);
  const lone = nb('column', {}, [para('Yalnız')]);
  const loneList = nb('column_list', {}, [lone]);
  const original = nb('synced_block', { synced_from: null }, [para('Ortak')]);
  const reference = nb('synced_block', { synced_from: { type: 'block_id', block_id: original.id } });
  const template = nb('template', { rich_text: [] }, [para('Şablon')]);
  const left = nb('column', {}, [para('Sol')]);
  const twoCols = nb('column_list', {}, [left, nb('column', {}, [para('Sağ')])]);
  const toggle = nb('toggle', { rich_text: [text('Aç')], color: 'default' }, [nb('column_list', {}, [nb('column', {}, [para('İç')])])]);
  const emptyImage = nb('image', { type: 'external', external: { url: '' }, caption: [] });
  const dropped = nb('unsupported', {});
  const kept = para('Yorumlanan');
  const tree = [kept, table, loneList, original, reference, template, twoCols, toggle, emptyImage, dropped];

  const blocksCtx = (report: Sink) =>
    ({
      people: new Map(), migrated: new Set([PAGE]), origin: 'https://ernation.test', tz: 'Europe/Istanbul', pageId: PAGE, report,
      dataSources: new Map(), overrides: { [dropped.id]: { type: 'drop' } }, inlineDatabases: new Set(), viewsOf: () => [],
    }) as BlocksCtx;

  it('each comment points at a kept block, its stand-in or the page, and every move is reported', () => {
    const sink: Sink = { items: [], add(i) { this.items.push(i); } };
    const { anchors } = transformBlocks(tree, blocksCtx(sink));
    const on = (block: string, d: string) => comment({ discussion: d, author: NOTION_AYSE, at: '2025-03-01T09:00:00.000Z', body: ['Not'], block });
    const disc = (i: number) => `d9000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const cases: [NotionBlockTree, { kind: 'page' } | { kind: 'block'; block: string }, string | null][] = [
      [kept, { kind: 'block', block: kept.id }, null],
      [row, { kind: 'block', block: table.id }, 'comment:anchor_table'],
      [lone, { kind: 'page' }, 'comment:anchor_page'],
      [loneList, { kind: 'page' }, 'comment:anchor_page'],
      [reference, { kind: 'page' }, 'comment:anchor_page'],
      [template, { kind: 'page' }, 'comment:anchor_page'],
      [left, { kind: 'block', block: left.children[0]!.id }, 'comment:anchor_column'],
      [twoCols, { kind: 'block', block: left.children[0]!.id }, 'comment:anchor_column'],
      [toggle.children[0]!, { kind: 'block', block: toggle.id }, 'comment:anchor_parent'],
      [toggle.children[0]!.children[0]!, { kind: 'block', block: toggle.id }, 'comment:anchor_parent'],
      [emptyImage, { kind: 'page' }, 'comment:anchor_page'],
      [dropped, { kind: 'page' }, 'comment:anchor_page'],
    ];
    const ctx = makeCtx(anchors);
    const threads = transformThreads(cases.map(([b], i) => on(b.id, disc(i))), ctx);
    expect(threads.map((t) => t.anchor)).toEqual(cases.map(([, a]) => a));
    // Every block anchor names a block the transformed page holds (the room's comment_anchor_invalid check).
    for (const t of threads) if (t.anchor.kind === 'block') expect(anchors.kept.has(t.anchor.block)).toBe(true);
    expect(ctx.report.items).toEqual(
      cases.flatMap(([b, , what], i) => (what === null ? [] : [{ kind: what === 'comment:anchor_page' ? 'dropped' : 'mapped', object: disc(i), what, detail: b.id }])),
    );
    // No thread is ever anchored to a layout block (the room finds blockContainers only).
    const layout = new Set([twoCols.id, ...twoCols.children.map((c) => c.id)]);
    for (const t of threads) if (t.anchor.kind === 'block') expect(layout.has(t.anchor.block)).toBe(false);
  });

  it('a synced block, a template and a nested column list inside a column point at the first regular block of that column', () => {
    const first = para('İlk');
    const synced = nb('synced_block', { synced_from: null }, [para('Ortak')]);
    const tmpl = nb('template', { rich_text: [] }, [para('Şablon')]);
    const nested = nb('column_list', {}, [nb('column', {}, [para('İç sol')]), nb('column', {}, [para('İç sağ')])]);
    const colA = nb('column', {}, [first, synced, tmpl, nested]);
    const onlyContainers = nb('column', {}, [nb('template', { rich_text: [] }, [para('B şablon')])]);
    const list = nb('column_list', {}, [colA, onlyContainers]);
    const sink: Sink = { items: [], add(i) { this.items.push(i); } };
    const { blocks, anchors } = transformBlocks([list], blocksCtx(sink));
    const bFirst = blocks[0]!.children[1]!.children[0]!.id;
    expect(bFirst).toBe(onlyContainers.children[0]!.children[0]!.id);
    for (const x of [synced, tmpl, nested, nested.children[0]!, colA, list]) expect(anchors.moved.get(x.id)).toEqual({ block: first.id, via: 'column' });
    // A column whose own blocks are all containers: its first regular block is the first one they gave.
    expect(anchors.moved.get(onlyContainers.children[0]!.id)).toEqual({ block: bFirst, via: 'column' });
    expect(anchors.kept.has(colA.id) || anchors.kept.has(list.id)).toBe(false);
    const ctx = makeCtx(anchors);
    const d = 'd9100000-0000-4000-8000-000000000001';
    const [t] = transformThreads([comment({ discussion: d, author: NOTION_AYSE, at: '2025-03-01T09:00:00.000Z', body: ['Not'], block: tmpl.id })], ctx);
    expect(t!.anchor).toEqual({ kind: 'block', block: first.id });
    expect(ctx.report.items).toEqual([{ kind: 'mapped', object: d, what: 'comment:anchor_column', detail: tmpl.id }]);
  });

  it('an unwrapped container inside a kept block points at that block', () => {
    const inner = nb('template', { rich_text: [] }, [para('İç şablon')]);
    const host = nb('toggle', { rich_text: [text('Kap')], color: 'default' }, [inner, nb('synced_block', { synced_from: null }, [para('Ortak')])]);
    const sink: Sink = { items: [], add(i) { this.items.push(i); } };
    const { anchors } = transformBlocks([host], blocksCtx(sink));
    expect(anchors.moved.get(inner.id)).toEqual({ block: host.id, via: 'parent' });
    expect(anchors.moved.get(host.children[1]!.id)).toEqual({ block: host.id, via: 'parent' });
  });
});
