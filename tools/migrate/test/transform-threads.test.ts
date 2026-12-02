import { blocksToSearchText, MAX_COMMENT_BODY_BYTES, MAX_COMMENT_CHARS, MAX_THREADS_MAP_BYTES, validateCommentBody } from '@ernation/shared';
import { describe, expect, it } from 'vitest';
import { fileSourceKey } from '../src/transform/icons';
import type { ReportItem } from '../src/transform/rich-text';
import { transformThreads, type NotionComment, type ThreadsCtx } from '../src/transform/threads';

// Plan 8 Task 9 (F17, F48): Notion comments (unresolved only, page and block level) become
// ErNation thread records: one per discussion, Notion's ids kept, authors mapped, bodies within
// Plan 6's comment caps.

const PAGE = '1f000000-0000-4000-8000-000000000001';
const BLOCK = 'b1000000-0000-4000-8000-000000000001';
const DISC_1 = 'd1000000-0000-4000-8000-000000000001';
const DISC_2 = 'd1000000-0000-4000-8000-000000000002';
const NOTION_AYSE = '4e000000-0000-4000-8000-000000000001';
const NOTION_BORA = '4e000000-0000-4000-8000-000000000002';
const ERN_AYSE = '5e000000-0000-4000-8000-000000000001';
const ERN_BORA = '5e000000-0000-4000-8000-000000000002';

type Sink = { items: ReportItem[]; add(i: ReportItem): void };
const makeCtx = (): ThreadsCtx & { report: Sink } => ({
  people: new Map([
    [NOTION_AYSE, ERN_AYSE],
    [NOTION_BORA, ERN_BORA],
  ]),
  migrated: new Set([PAGE]),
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
});
