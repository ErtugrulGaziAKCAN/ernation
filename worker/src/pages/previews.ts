import { maskBlocks, placeholdersWithoutIds, refIdsOf, stripRefTitles, type Block } from '@ernation/shared';
import { Hono } from 'hono';
import { aclRankSql, hidesTemplates, rowGrantRankSql, templateFreeSql } from '../acl/acl';
import { fail, jsonBody, requireJson, UUID } from '../auth/http';
import { requireUser } from '../auth/session';
import { langOf, visibleIds } from '../content/content';
import type { AppEnv } from '../env';

// Card previews (Plan 5 Task 6, F12): POST /api/pages/previews { ids } → { previews: [{ id, blocks }] }.
// A board or gallery asks once per window of visible cards for the start of each card's body, not
// one GET /api/pages/:id/content (up to 1.8 MB) per card. One D1 statement after the session
// check: the caller's rank on each page in SQL (`rankOnPageSql`'s rule, as every read), so a page they
// cannot see, a trashed one or an unknown id is simply absent (never an error, never its title).
// D1 builds the answer: each body's first top-level blocks (at most PREVIEW_BLOCKS of them, read
// by index) while their JSON stays within PREVIEW_BYTES; a first block alone above that is kept up
// to FIRST_BLOCK_BYTES (a long first paragraph still previews), else the preview is empty; and the
// body's own edit time (`edited_at`), which a card's cache compares (a body saved after the row's
// last property write). SQLite still parses each body it reads (up to 50 × 1.8 MB a call, D1's
// CPU, not the Worker's). The Worker passes the text on, unless a preview names a page: then it
// masks the references its reader cannot see, for every caller (final review F3, P7-R113): a
// mention, link, sub-page, page link, database or file of a hidden page (or one of template content,
// for a token) reads exactly as one of a page that does not exist, with neither id nor title, as
// content reads mask them (`maskBlocks`). One more D1 call, only when a preview names a page.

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
 * (`AS MATERIALIZED`); the caller's (`?2`) ACL rank once per distinct (ACL, space) of them, since an
 * ACL rank depends only on those columns (`aclRankSql`) and a database's rows nearly always share one
 * (review M1, as moves.ts does), and each row's own grant (Plan 5b, `rowGrantRankSql`: a row with
 * none costs its primary-key probe, a page none). A trashed page is ranked like any other and left out after, so it
 * costs what a page the caller cannot see costs. Only then, for each visible page, its body is read
 * (by id) and its first blocks taken by index, kept while their running JSON size stays within
 * PREVIEW_BYTES (plain expressions: a window or `json_each` would read a temporary row per block,
 * review M1/M12): a page out of reach never has its body read or copied (re-review N1). With the
 * body's own edit time (review M2). A token asks no template content (`noTemplates`, P7-R68): left out
 * as a missing page (final review F2).
 */
const previewsSql = (noTemplates: boolean) => `
WITH pg AS MATERIALIZED (
  SELECT p.id, p.kind, p.parent_id, p.template, p.under_template, p.acl_id, p.space_kind, p.space_id, p.trashed_at, COALESCE(p.content_edited_at, p.created_at) AS edited_at
  FROM pages p WHERE p.id IN (SELECT value FROM json_each(?1))${noTemplates ? ` AND ${templateFreeSql('p')}` : ''}
),
acc AS MATERIALIZED (SELECT t.acl_id, t.space_kind, t.space_id, ${aclRankSql('t', '?2')} AS r FROM (SELECT DISTINCT acl_id, space_kind, space_id FROM pg) t)
SELECT json_object('previews', COALESCE(json_group_array(json_object('id', x.id, 'edited_at', x.edited_at, 'blocks', json(x.blocks))), json('[]'))) AS answer
FROM (
  SELECT pg.id, pg.edited_at,
    (SELECT ${JOINED} FROM (SELECT *, ${SIZES} FROM (SELECT ${BLOCKS} FROM (SELECT COALESCE(b.content_json, '[]') AS body FROM pages b WHERE b.id = pg.id)))) AS blocks
  FROM pg JOIN acc ON acc.acl_id = pg.acl_id AND acc.space_kind = pg.space_kind AND acc.space_id IS pg.space_id
  -- One term, so the planner never checks the trash before the rank: a trashed page costs a hidden one's reads.
  WHERE (MAX(acc.r, ${rowGrantRankSql('pg', '?2')}) > 0) + (pg.trashed_at IS NULL) = 2
) x`;

export const previews = new Hono<AppEnv>();

previews.post('/', async (c) => {
  const me = await requireUser(c);
  requireJson(c);
  const { ids } = await jsonBody(c, MAX_BODY);
  if (!Array.isArray(ids) || ids.length > MAX_PREVIEW_IDS || ids.some((id) => typeof id !== 'string' || !UUID.test(id))) fail(400, 'invalid_request');
  const unique = [...new Set(ids as string[])];
  if (unique.length === 0) return c.json({ previews: [] });
  const row = await c.env.DB.prepare(previewsSql(hidesTemplates(me))).bind(JSON.stringify(unique), me.id).first<{ answer: string }>();
  const answer = row?.answer ?? '{"previews":[]}';
  const out = REFERS.test(answer) ? await masked(c.env.DB, me, answer, new URL(c.req.url).origin, langOf(c.req.header('accept-language'))) : answer;
  return c.body(out, 200, { 'content-type': 'application/json; charset=UTF-8' });
});

/** Text a preview holds only when one of its blocks may name a page: a page reference, a page mention, an address of this workspace. */
const REFERS = /"pageId"|"databaseId"|"kind":"page"|\/p\/|\/api\/files\//;

type Preview = { id: string; edited_at: number; blocks: Block[] };

/**
 * The answer as `me` may see it (P5b-R43, P5b-R45: hidden == missing): a title a body stored before
 * P5b-R45 is dropped (the card draws titles from the reader's tree or the titles route), and a
 * reference to a page they cannot see (or, for a token, template content) is a placeholder with no
 * id (`maskBlocks`; the card draws "Erişilemeyen sayfa"). One D1 read more, only when a preview
 * names a page.
 */
async function masked(db: D1Database, me: { id: string; via?: string }, answer: string, origin: string, lang: 'tr' | 'en'): Promise<string> {
  const { previews: list } = JSON.parse(answer) as { previews: Preview[] };
  const own = list.map((p) => ({ ...p, blocks: stripRefTitles(p.blocks) }));
  const refs = new Set<string>();
  for (const p of own) for (const id of refIdsOf(p.blocks, origin)) refs.add(id);
  const seen = refs.size ? await visibleIds(db, [...refs], me) : new Map<string, string>();
  const view = { visible: (id: string) => seen.has(id), origin, lang };
  return JSON.stringify({
    previews: own.map((p) => (refIdsOf(p.blocks, origin).every((id) => seen.has(id)) ? p : { ...p, blocks: placeholdersWithoutIds(maskBlocks(p.blocks, view)) })),
  });
}
