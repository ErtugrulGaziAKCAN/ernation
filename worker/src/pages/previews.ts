import type { Block, InlineContent } from '@ernation/shared';
import { Hono } from 'hono';
import { rankOnPageSql } from '../acl/acl';
import { fail, jsonBody, requireJson, UUID } from '../auth/http';
import { requireUser } from '../auth/session';
import type { AppEnv } from '../env';
import { INACCESSIBLE } from '../export/csv-rows';
import { VISIBLE_SQL } from '../export/export';

// Card previews (Plan 5 Task 6, F12): POST /api/pages/previews { ids } → { previews: [{ id, blocks }] }.
// A board or gallery asks once per window of visible cards for the start of each card's body, not
// one GET /api/pages/:id/content (up to 1.8 MB) per card. One D1 statement after the session
// check: the caller's rank on each page in SQL (`rankOnPageSql`, as every read), so a page they
// cannot see, a trashed one or an unknown id is simply absent (never an error, never its title).
// D1 builds the answer: each body's first top-level blocks (at most PREVIEW_BLOCKS of them, read
// by index) while their JSON stays within PREVIEW_BYTES; a first block alone above that is kept up
// to FIRST_BLOCK_BYTES (a long first paragraph still previews), else the preview is empty; and the
// body's own edit time (`edited_at`), which a card's cache compares (a body saved after the row's
// last property write). SQLite still parses each body it reads (up to 50 × 1.8 MB a call, D1's
// CPU, not the Worker's). The Worker passes the text on, unless a preview names a page: then the
// references its reader cannot see are masked (backport of Plan 7's final review F3, P7-R113): a
// page mention, a link to a page, a sub-page, page link or database block, or a file of a page the
// reader cannot see (hidden, trashed or missing alike) keeps neither id nor title. One more D1 call
// (VISIBLE_SQL), only when a preview names a page. Plan 7's version (shared maskBlocks) supersedes this.

/** Ids one call may ask for. */
export const MAX_PREVIEW_IDS = 50;
/** The bytes of block JSON a preview keeps (whole blocks only). */
export const PREVIEW_BYTES = 2048;
/** A first block longer than PREVIEW_BYTES is still kept up to this size. */
export const FIRST_BLOCK_BYTES = 4096;
/** Top-level blocks a preview looks at. */
export const PREVIEW_BLOCKS = 12;

const MAX_BODY = 4096;

const RANGE = Array.from({ length: PREVIEW_BLOCKS }, (_, i) => i);
/** A body's first blocks by index, each as JSON text (`$[0]` … `$[11]`: the body's order, no `json_each` rows). */
const BLOCKS = RANGE.map((i) => `json_extract(body, '$[${i}]') AS v${i}`).join(', ');
const SIZES = RANGE.map((i) => `COALESCE(length(CAST(v${i} AS BLOB)), 0) AS l${i}`).join(', ');
/** Block i is kept while the running size of blocks 0..i stays within PREVIEW_BYTES (the first alone up to FIRST_BLOCK_BYTES): a prefix. */
const KEPT = (i: number) => `v${i} IS NOT NULL AND (${RANGE.slice(0, i + 1).map((j) => `l${j}`).join(' + ')} <= ${PREVIEW_BYTES}${i === 0 ? ` OR l0 <= ${FIRST_BLOCK_BYTES}` : ''})`;
/** The kept blocks joined as one JSON array's text. */
const JOINED = `'[' || ${RANGE.map((i) => `CASE WHEN ${KEPT(i)} THEN ${i ? "',' || " : ''}v${i} ELSE '' END`).join(' || ')} || ']'`;

/**
 * The pages asked for (`?1`, a JSON id list): their access columns and body time only, read once
 * (`AS MATERIALIZED`); the caller's (`?2`) rank once per distinct (ACL, space) of them, since a rank
 * depends only on those columns (`rankOnPageSql`) and a database's rows nearly always share one
 * (review M1, as moves.ts does). A trashed page is ranked like any other and left out after, so it
 * costs what a page the caller cannot see costs. Only then, for each visible page, its body is read
 * (by id) and its first blocks taken by index, kept while their running JSON size stays within
 * PREVIEW_BYTES (plain expressions: a window or `json_each` would read a temporary row per block,
 * review M1/M12): a page out of reach never has its body read or copied (re-review N1). With the
 * body's own edit time (review M2).
 */
const PREVIEWS_SQL = `
WITH pg AS MATERIALIZED (
  SELECT p.id, p.acl_id, p.space_kind, p.space_id, p.trashed_at, COALESCE(p.content_edited_at, p.created_at) AS edited_at
  FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1))
),
acc AS MATERIALIZED (SELECT t.acl_id, t.space_kind, t.space_id, ${rankOnPageSql('t', '?2')} AS r FROM (SELECT DISTINCT acl_id, space_kind, space_id FROM pg) t)
SELECT json_object('previews', COALESCE(json_group_array(json_object('id', x.id, 'edited_at', x.edited_at, 'blocks', json(x.blocks))), json('[]'))) AS answer
FROM (
  SELECT pg.id, pg.edited_at,
    (SELECT ${JOINED} FROM (SELECT *, ${SIZES} FROM (SELECT ${BLOCKS} FROM (SELECT COALESCE(b.content_json, '[]') AS body FROM pages b WHERE b.id = pg.id)))) AS blocks
  FROM pg JOIN acc ON acc.acl_id = pg.acl_id AND acc.space_kind = pg.space_kind AND acc.space_id IS pg.space_id
  -- One term, so the planner never checks the trash before the rank: a trashed page costs a hidden one's reads.
  WHERE (acc.r > 0) + (pg.trashed_at IS NULL) = 2
) x`;

export const previews = new Hono<AppEnv>();

previews.post('/', async (c) => {
  const me = await requireUser(c);
  requireJson(c);
  const { ids } = await jsonBody(c, MAX_BODY);
  if (!Array.isArray(ids) || ids.length > MAX_PREVIEW_IDS || ids.some((id) => typeof id !== 'string' || !UUID.test(id))) fail(400, 'invalid_request');
  const unique = [...new Set(ids as string[])];
  if (unique.length === 0) return c.json({ previews: [] });
  const row = await c.env.DB.prepare(PREVIEWS_SQL).bind(JSON.stringify(unique), me.id).first<{ answer: string }>();
  const lang = (c.req.header('accept-language') ?? '').trim().toLowerCase().startsWith('en') ? 'en' : 'tr';
  const answer = await masked(c.env.DB, me.id, row?.answer ?? '{"previews":[]}', INACCESSIBLE[lang]);
  return c.body(answer, 200, { 'content-type': 'application/json; charset=UTF-8' });
});

type Preview = { id: string; edited_at: number; blocks: Block[] };

/** A link to a page of this app (`/p/<uuid>`, any origin), or a workspace file (`/api/files/<page>/…`): the page's id. */
const PAGE_PATH = /^(?:[a-z][a-z0-9+.-]*:\/\/[^/?#]*)?\/(?:p|api\/files)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[/?#]|$)/i;
const pageOf = (href: unknown): string | null => (typeof href === 'string' ? PAGE_PATH.exec(href.trim())?.[1]?.toLowerCase() ?? null : null);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

/** Every page a list of blocks names, or (with `see`) the blocks with each one the reader cannot see masked. */
function walk(blocks: unknown, named: Set<string>, see?: { visible: (id: string) => boolean; label: string }): Block[] {
  if (!Array.isArray(blocks)) return blocks as Block[];
  const hidden = (id: unknown) => typeof id === 'string' && id !== '' && (see ? !see.visible(id.toLowerCase()) : (named.add(id.toLowerCase()), false));
  const inline = (items: unknown): unknown =>
    !Array.isArray(items)
      ? items
      : (items as InlineContent[]).flatMap((i): unknown[] => {
          if (!isObj(i)) return [i];
          if (i.type === 'mention' && isObj(i.props) && i.props.kind === 'page' && hidden(i.props.id)) return [{ type: 'mention', props: { kind: 'page', id: '', date: '', label: see!.label } }];
          if (i.type === 'link' && hidden(pageOf(i.href))) return Array.isArray(i.content) ? i.content : [];
          return [i];
        });
  return (blocks as Block[]).map((b) => {
    if (!isObj(b)) return b;
    const out = { ...b } as Record<string, unknown>;
    const props = isObj(b.props) ? (b.props as Record<string, unknown>) : null;
    if (props) {
      if ((b.type === 'subpage' || b.type === 'pageLink') && hidden(props.pageId)) out.props = { ...props, pageId: '', label: see!.label };
      else if (b.type === 'database' && hidden(props.databaseId)) out.props = { ...props, databaseId: '', linkId: '' };
      else if (hidden(pageOf(props.url))) out.props = { ...props, url: '' };
    }
    const c = b.content as unknown;
    if (Array.isArray(c)) out.content = inline(c);
    else if (isObj(c) && c.type === 'tableContent' && Array.isArray(c.rows)) {
      out.content = { ...c, rows: c.rows.map((r: unknown) => (isObj(r) && Array.isArray(r.cells) ? { ...r, cells: r.cells.map((cell: unknown) => (isObj(cell) ? { ...cell, content: inline(cell.content) } : cell)) } : r)) };
    }
    out.children = walk(b.children, named, see);
    return out as unknown as Block;
  });
}

/** The answer as user `uid` may see it: unchanged when no preview names a page they cannot see. */
async function masked(db: D1Database, uid: string, answer: string, label: string): Promise<string> {
  const { previews: list } = JSON.parse(answer) as { previews: Preview[] };
  const named = new Set<string>();
  for (const p of list) walk(p.blocks, named);
  const ask = [...named].filter((id) => UUID.test(id));
  if (named.size === 0) return answer;
  const seen = new Set<string>();
  if (ask.length > 0) {
    const r = await db.prepare(VISIBLE_SQL).bind(JSON.stringify(ask), uid).first<{ j: string }>();
    for (const id of (JSON.parse(r?.j ?? '{"visible":[]}') as { visible: string[] }).visible) seen.add(id.toLowerCase());
  }
  if ([...named].every((id) => seen.has(id))) return answer;
  const see = { visible: (id: string) => seen.has(id), label };
  return JSON.stringify({ previews: list.map((p) => ({ ...p, blocks: walk(p.blocks, named, see) })) });
}
