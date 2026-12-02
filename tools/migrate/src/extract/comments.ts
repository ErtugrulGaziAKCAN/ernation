// Comments (Plan 8 Task 7, F21): the crawl is sized by calls, not by blocks. Every page and row gets a
// page-level `GET /v1/comments?block_id=<page>`; every block with text on a plain page gets its own
// call; blocks of rows are scanned only when `blockComments` is `all`, or `auto` and the call estimate
// stays within `blockCommentCallCap` — otherwise `comment:block_unscanned` is noted once per database.
// Notion returns open comments only; resolved ones are a reported gap (P8-R4). Cached as
// `extract/comments/<page>.json` when the page has any.
import type { NotionComment } from '../notion/types';
import type { FileOwner } from './files';
import { cursorParam, pool, type Walk } from './walk';

export async function listComments(w: Walk, blockId: string): Promise<NotionComment[]> {
  const out: NotionComment[] = [];
  const pages = w.client.paginate<NotionComment>((cursor) => {
    w.commentCalls++;
    return w.client.get(`/v1/comments?block_id=${blockId}&page_size=100${cursorParam(cursor)}`);
  });
  for await (const c of pages) out.push(c);
  return out;
}

/** The page-level comments of a page or row, plus those of `blockIds` (the page's text blocks; none for a row). */
export async function extractPageComments(w: Walk, pageId: string, blockIds: readonly string[]): Promise<void> {
  const comments = await listComments(w, pageId);
  for (const id of blockIds) comments.push(...(await listComments(w, id)));
  await w.files.downloadAll(comments.map((c) => commentFileOwner(w, c)));
  await writeComments(w, pageId, comments);
}

/** After the walk: block-level comments of rows, when the configured budget allows them. */
export async function extractRowBlockComments(w: Walk): Promise<void> {
  const estimate = w.rows.reduce((n, r) => n + r.blocks.length, 0);
  const mode = w.config.blockComments;
  const scan = mode === 'all' || (mode === 'auto' && estimate <= w.config.blockCommentCallCap);
  if (!scan) {
    for (const r of w.rows) {
      if (r.blocks.length > 0) w.note({ key: 'comment:block_unscanned', id: r.database, detail: `${estimate} çağrı tahmini; blockComments ${mode}` });
    }
    return;
  }
  await pool(w.rows, 3, async (r) => {
    if (r.blocks.length === 0) return;
    const key = `extract:block_comments:${r.row}`;
    const done = w.ledger.get(key);
    if (done?.stage === 'extracted' && done.edited === r.edited) return;
    await w.unit(key, async () => {
      const found: NotionComment[] = [];
      for (const id of r.blocks) found.push(...(await listComments(w, id)));
      await w.files.downloadAll(found.map((c) => commentFileOwner(w, c)));
      const pageLevel = w.store.has('comments', r.row) ? (await w.store.read<NotionComment[]>('comments', r.row)).filter((c) => c.parent.type !== 'block_id') : [];
      await writeComments(w, r.row, [...pageLevel, ...found]);
      return r.edited;
    });
  });
}

async function writeComments(w: Walk, pageId: string, comments: NotionComment[]): Promise<void> {
  const unique = [...new Map(comments.map((c) => [c.id, c])).values()];
  if (unique.length === 0) await w.store.remove('comments', pageId);
  else await w.store.write('comments', pageId, unique);
}

function commentFileOwner(w: Walk, c: NotionComment): FileOwner {
  return { value: c.attachments ?? [], refresh: () => w.client.get(`/v1/comments/${c.id}`) };
}
