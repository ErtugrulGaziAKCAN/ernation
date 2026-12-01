import type { Block } from '@ernation/shared';
import { Hono } from 'hono';
import { rankOnPageSql } from '../acl/acl';
import { fail, jsonBody, requireJson, UUID } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';

// POST /api/pages/previews { ids } (F12; Plan 5 Task 12, the gallery's "Sayfa içeriği" card
// previews): the first ~2 KB of each page's body, cut at a block boundary, for up to 50 pages in
// one D1 call. The rank is checked in SQL (`rankOnPageSql > 0`, live pages only): a page the caller
// cannot see, an unknown id and a page in the trash are simply absent, never an error, so the
// answer tells nothing about pages out of reach. Only top-level blocks are read (json_each, at most
// PREVIEW_BLOCKS, at most PAGE_READ bytes in D1); nested blocks are left out, a column list gives
// its columns' blocks; page references keep their ids but not their stored labels: the web app
// names them as the editor does (a page out of reach is masked). Task 6 owns this endpoint; this
// copy goes when Task 6 merges (P5-R74).

/** Ids in one call. */
export const MAX_PREVIEW_IDS = 50;
/** The preview of one page, in UTF-8 bytes of its blocks' JSON. */
export const PREVIEW_BYTES = 2048;
/** Top-level blocks read per page (the budget ends long before on any real page). */
const PREVIEW_BLOCKS = 24;
/**
 * What D1 hands over per page (review I4): the first blocks while their JSON adds up to this many
 * bytes, and a first block alone up to FIRST_BLOCK_READ (shortened here); a longer first block
 * gives no preview. So one call of 50 pages reads at most 50 × FIRST_BLOCK_READ into the Worker.
 */
const PAGE_READ = 8192;
const FIRST_BLOCK_READ = 16384;
/** A request body: 50 ids of 36 characters with their quotes and commas. */
const MAX_BODY = 4096;

export type PagePreview = { id: string; blocks: Block[] };

const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength;

/**
 * A block as a preview holds it: without the stored labels of page references (a page mention's,
 * a page link's, a subpage's: the web app names them from what the reader can see, review M8).
 */
function unlabelled(block: Block): Block {
  const props = (block.type === 'subpage' || block.type === 'pageLink') && block.props ? (({ label: _label, ...rest }) => rest)(block.props as Record<string, unknown>) : block.props;
  const content = Array.isArray(block.content)
    ? (block.content as { type: string; props?: Record<string, unknown> }[]).map((c) =>
        c.type === 'mention' && c.props?.kind === 'page' ? { ...c, props: (({ label: _label, ...rest }) => rest)(c.props) } : c,
      )
    : block.content;
  return { ...block, props, content, children: [] } as Block;
}

/** A block without its children (a column list: its columns' top blocks instead, in order). */
function flat(block: Block): Block[] {
  if (block.type === 'columnList') return (block.children ?? []).flatMap((col) => (col.children ?? []).map(unlabelled));
  return [unlabelled(block)];
}

/** `block` with its inline text cut so its JSON fits in `room` bytes (a single block longer than the whole preview). */
function shorten(block: Block, room: number): Block | null {
  if (!Array.isArray(block.content)) return bytes(block) <= room ? block : null;
  let keep = 1000;
  while (keep > 0) {
    let left = keep;
    const content = (block.content as { type: string; text?: string }[]).flatMap((c) => {
      if (left <= 0) return [];
      if (c.type !== 'text' || typeof c.text !== 'string') return [c];
      const text = c.text.slice(0, left);
      left -= text.length;
      return [{ ...c, text }];
    });
    const out = { ...block, content } as Block;
    if (bytes(out) <= room) return out;
    keep = Math.floor(keep / 2);
  }
  return null;
}

/** The blocks of a preview: whole blocks in order while they fit in PREVIEW_BYTES; a first block too long alone is shortened. */
export function cutPreview(blocks: Block[]): Block[] {
  const out: Block[] = [];
  let used = 2; // the array's brackets
  for (const b of blocks.flatMap(flat)) {
    const size = bytes(b) + (out.length ? 1 : 0);
    if (used + size > PREVIEW_BYTES) {
      if (out.length === 0) {
        const cut = shorten(b, PREVIEW_BYTES - used);
        if (cut) out.push(cut);
      }
      break;
    }
    out.push(b);
    used += size;
  }
  return out;
}

/** The previews of `ids` the caller may see, in the order asked. One D1 call. */
export async function previewsBody(db: D1Database, me: { id: string }, ids: string[]): Promise<{ previews: PagePreview[] }> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return { previews: [] };
  const r = await db
    .prepare(
      `SELECT p.id AS id,
         (SELECT json_group_array(json(b.value)) FROM (
            SELECT value, key, SUM(length(value)) OVER (ORDER BY CAST(key AS INTEGER)) AS run
            FROM json_each(CASE WHEN json_valid(p.content_json) THEN p.content_json ELSE '[]' END)
            ORDER BY CAST(key AS INTEGER) LIMIT ${PREVIEW_BLOCKS}) b
          WHERE b.run <= ${PAGE_READ} OR (b.key = 0 AND length(b.value) <= ${FIRST_BLOCK_READ})) AS blocks
       FROM pages p
       WHERE p.id IN (SELECT value FROM json_each(?1)) AND p.trashed_at IS NULL AND p.kind <> 'database'
         AND ${rankOnPageSql('p', '?2')} > 0`,
    )
    .bind(JSON.stringify(unique), me.id)
    .all<{ id: string; blocks: string | null }>();
  const found = new Map(r.results.map((row) => [row.id, row.blocks]));
  const previews: PagePreview[] = [];
  for (const id of unique) {
    if (!found.has(id)) continue;
    let blocks: Block[] = [];
    try {
      const parsed = JSON.parse(found.get(id) ?? '[]') as unknown;
      blocks = Array.isArray(parsed) ? (parsed.filter((b) => b && typeof b === 'object' && typeof (b as Block).type === 'string') as Block[]) : [];
    } catch {
      blocks = [];
    }
    previews.push({ id, blocks: cutPreview(blocks) });
  }
  return { previews };
}

/** Mounted at /api/pages. */
export const previews = new Hono<AppEnv>();

previews.post('/previews', async (c) => {
  const me = await requireUser(c);
  requireJson(c);
  const { ids } = await jsonBody(c, MAX_BODY);
  if (!Array.isArray(ids) || ids.length > MAX_PREVIEW_IDS || !ids.every((x) => typeof x === 'string' && UUID.test(x))) fail(400, 'invalid_request');
  return c.json(await previewsBody(c.env.DB, me, ids as string[]));
});
