import {
  blocksToMarkdown, cursorJson, fillRefTitles, fromRichText, INACCESSIBLE_PAGE, isObj, markdownToBlocks, mergeHiddenRefs, refsOfHref, toRichText,
  type Block, type InlineContent, type Level, type NotionRichText, type ThreadData,
} from '@ernation/shared';
import { myAclsSql, pageAccess, pageSeenSql, type PageAccess } from '../acl/acl';
import { fail } from '../auth/http';
import type { AuthUser } from '../auth/session';
import type { Env } from '../env';
import { requireLive } from '../pages/write';
import { roomStub } from '../rooms/page-room';
import { threadActor } from './routes';
import type { ThreadOp, ThreadOpResult } from './thread-ops';

// Comment threads for agents (Plan 7 Task 6): what /v1/comments (v1/comments.ts) and the MCP comment
// tools (mcp/tools.ts) share. Reads come from the D1 copy (comment_threads, comments: the room
// writes D1 first, F23); writes go through `PageRoom.threadOp` as the REST thread routes do, with
// the agent's connection (comments.via, P7-R19/F12).
//
// Hidden and missing look the same (P7-R51, P7-R57): a page the caller cannot see, a template or a
// page under one answers as a page, thread or comment that does not exist; a list over them is
// empty. A comment body never names a page the reader cannot see: a page mention reads as the
// "Erişilemeyen sayfa" placeholder, a link to such a page (or a file of it) as its text only, or the
// placeholder when that text would name it (P7-R65); an attachment of such a page is left out. A
// write may not add a reference to a page the writer cannot see (`hidden_reference_changed`,
// P7-R52), and an edit keeps the hidden references it cannot see (Notion: placeholders in order;
// markdown: refused, it cannot carry them).

/** A comment as the D1 copy holds it, with its thread (one row of COMMENT_ROWS). */
export type CommentRow = {
  id: string;
  thread_id: string;
  page_id: string;
  anchor: 'page' | 'text' | 'block' | 'property';
  block_id: string | null;
  property_id: string | null;
  quote: string | null;
  resolved: number;
  t_created: number;
  author_id: string;
  author_name: string;
  body: string;
  reactions: string;
  created_at: number;
  edited_at: number | null;
};

/** Comments one /v1 page answers at most (Notion's page_size limit). */
export const COMMENTS_PAGE_MAX = 100;

/** Where a list stops: the sort key of the last comment returned (open threads first, then thread and comment order). */
type Key = [resolved: number, threadCreated: number, threadId: string, created: number, id: string];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BLOCK_ID = /^[A-Za-z0-9_-]{1,100}$/;

export function encodeCommentCursor(k: Key): string {
  let bin = '';
  for (const b of new TextEncoder().encode(JSON.stringify(k))) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A cursor encodeCommentCursor made, or 400 `invalid_cursor`. */
export function decodeCommentCursor(raw: string | undefined): Key | null {
  if (raw === undefined || raw === '') return null;
  if (raw.length > 400 || !/^[A-Za-z0-9_-]+$/.test(raw)) fail(400, 'invalid_cursor');
  const k = cursorJson(raw);
  if (Array.isArray(k) && k.length === 5 && (k[0] === 0 || k[0] === 1) && Number.isSafeInteger(k[1]) && typeof k[2] === 'string' && UUID_RE.test(k[2])
    && Number.isSafeInteger(k[3]) && typeof k[4] === 'string' && UUID_RE.test(k[4])) return k as Key;
  return fail(400, 'invalid_cursor');
}

/** The page row aliased `p` may show its comments to the reader (`my_acl` in scope): theirs, not template content, not a database. */
const COMMENTS_VISIBLE = (p: string) =>
  `${pageSeenSql(p, 'my_acl')} AND ${p}.template = 0 AND ${p}.under_template = 0 AND ${p}.kind <> 'database'`;

/**
 * The comments of `target` the reader ?1 can see: a page's threads (?2 a page id) or a block's
 * (?2 a block id: `comment_threads.block_id`, through comment_threads_block), live comments of live
 * threads, reaction-only threads left out; resolved threads only with ?3 = 1; one thread with ?4.
 * Ordered open threads first, then by thread and comment; after the cursor ?5..?9; at most ?10 rows.
 * One statement; the page's ACL is tested against the reader's (`my_acl`), so a page they cannot see
 * reads no comment.
 */
const COMMENT_ROWS = `WITH my_acl AS MATERIALIZED (${myAclsSql('?1')}),
  th AS (
    SELECT t.* FROM comment_threads t WHERE t.page_id = ?2
    UNION ALL
    SELECT t.* FROM comment_threads t WHERE t.block_id = ?2 AND t.page_id <> ?2),
  rows AS (
    SELECT (th.resolved_at IS NOT NULL) AS rs, th.created_at AS tc, th.id AS thread_id, c.created_at AS created_at, c.id AS id,
           th.page_id AS page_id, th.anchor AS anchor, th.block_id AS block_id, th.property_id AS property_id, th.quote AS quote,
           c.author_id AS author_id, COALESCE(u.name, '') AS author_name, c.body AS body, c.reactions AS reactions, c.edited_at AS edited_at
    FROM th JOIN pages p ON p.id = th.page_id
      JOIN comments c ON c.thread_id = th.id AND c.deleted_at IS NULL
      LEFT JOIN users u ON u.id = c.author_id
    WHERE th.deleted_at IS NULL AND th.reaction_only = 0 AND (?3 = 1 OR th.resolved_at IS NULL) AND (?4 IS NULL OR th.id = ?4)
      AND ${COMMENTS_VISIBLE('p')})
  SELECT id, thread_id, page_id, anchor, block_id, property_id, quote, rs AS resolved, tc AS t_created, author_id, author_name, body, reactions,
         created_at, edited_at
  FROM rows WHERE ?5 IS NULL OR (rs, tc, thread_id, created_at, id) > (?5, ?6, ?7, ?8, ?9)
  ORDER BY rs, tc, thread_id, created_at, id LIMIT ?10`;

export type CommentList = { rows: CommentRow[]; more: boolean; next: string | null };

/** The statement of COMMENT_ROWS for `me` (limit + 1 rows read: the extra one says more exist). */
export function commentRowsStmt(db: D1Database, me: AuthUser, target: string, opts: { includeResolved: boolean; thread?: string; after?: Key | null; limit: number }): D1PreparedStatement {
  const k = opts.after ?? null;
  return db.prepare(COMMENT_ROWS).bind(me.id, target, opts.includeResolved ? 1 : 0, opts.thread ?? null, ...(k ? k : [null, null, null, null, null]), opts.limit + 1);
}

/** The rows a COMMENT_ROWS statement read, cut to `limit`, with the next cursor. */
export function commentList(res: D1Result | undefined, limit: number): CommentList {
  const all = (res?.results ?? []) as CommentRow[];
  const rows = all.slice(0, limit);
  const last = rows[rows.length - 1];
  const more = all.length > limit;
  return { rows, more, next: more && last ? encodeCommentCursor([last.resolved, last.t_created, last.thread_id, last.created_at, last.id]) : null };
}

// --- bodies -----------------------------------------------------------------------------------

const parseBody = (json: string): Block[] => {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? (v as Block[]) : [];
  } catch {
    return [];
  }
};

const inlineOf = (b: Block): InlineContent[] => (Array.isArray(b.content) ? (b.content as InlineContent[]) : []);

/** Every block of `blocks`, depth first in document order. */
function walk(blocks: Block[], out: Block[] = []): Block[] {
  for (const b of blocks) {
    out.push(b);
    walk(b.children ?? [], out);
  }
  return out;
}

/** The pages a body names: page mentions, links to pages, rows or files of pages, attachments of a page. */
function refsOf(blocks: Block[], origin: string, out: Set<string>): void {
  for (const b of walk(blocks)) {
    if ((b.type === 'image' || b.type === 'file') && typeof b.props.url === 'string') for (const id of refsOfHref(b.props.url, origin)) out.add(id);
    for (const i of inlineOf(b)) {
      if (i.type === 'mention' && i.props.kind === 'page') out.add(i.props.id);
      else if (i.type === 'link') for (const id of refsOfHref(i.href, origin)) out.add(id);
    }
  }
}

/**
 * The ids among `ids` of pages `me` can see now (live, not template content): one D1 statement,
 * none when there is nothing to check.
 */
export function visiblePagesStmt(db: D1Database, me: AuthUser, ids: readonly string[]): D1PreparedStatement {
  return db.prepare(
    `WITH my_acl AS MATERIALIZED (${myAclsSql('?1')})
     SELECT p.id, p.title FROM pages p WHERE p.id IN (SELECT value FROM json_each(?2)) AND +p.trashed_at IS NULL
       AND ${pageSeenSql('p', 'my_acl')} AND p.template = 0 AND p.under_template = 0`,
  ).bind(me.id, JSON.stringify(ids));
}

/**
 * Which pages a reader sees, as a predicate; `titleOf` gives each one's title (a body names pages by
 * id only, P5b-R45, and a read shows the titles of the pages its reader sees).
 */
export type Visibility = ((id: string) => boolean) & { titleOf?: (id: string) => string | undefined };

/** Whether `me` sees every page the bodies of `rows` name, with their titles: read with at most one D1 call. */
export async function visibilityOf(db: D1Database, me: AuthUser, bodies: Block[][], origin: string): Promise<Visibility> {
  const refs = new Set<string>();
  for (const b of bodies) refsOf(b, origin, refs);
  if (refs.size === 0) return () => true;
  const rows = ((await visiblePagesStmt(db, me, [...refs]).all()).results ?? []) as { id: string; title: string | null }[];
  const ok = new Map(rows.map((r) => [r.id, r.title ?? '']));
  return Object.assign((id: string) => ok.has(id), { titleOf: (id: string) => ok.get(id) });
}

/** `blocks` with the titles of the pages `visible` knows (P5b-R45). */
const titled = (blocks: Block[], visible: Visibility): Block[] => (visible.titleOf ? fillRefTitles(blocks, visible.titleOf) : blocks);

type LinkItem = Extract<InlineContent, { type: 'link' }>;

/**
 * Whether a link's text names its target (P7-R65): its address, or the id of a page it refers to,
 * dashed or not, in any case. Such text is never shown for a target the reader cannot see.
 */
export function revealsTarget(i: LinkItem, origin: string): boolean {
  const text = i.content.map((c) => c.text).join('').toLowerCase();
  if (text === '') return false;
  if (text.includes(i.href.trim().toLowerCase())) return true;
  return refsOfHref(i.href, origin).some((id) => text.includes(id) || text.includes(id.replace(/-/g, '')));
}

/** Whether a link refers to a page (or a file of one) the reader cannot see. */
const hiddenLink = (i: LinkItem, visible: (id: string) => boolean, origin: string) => refsOfHref(i.href, origin).some((id) => !visible(id));

/** A hidden link whose text would name its target, with the generic placeholder as its text (the address stays for the marker). */
const placeholderLink = (i: LinkItem, lang: 'tr' | 'en'): LinkItem => ({ ...i, content: [{ type: 'text', text: INACCESSIBLE_PAGE[lang], styles: {} }] });

/** A hidden link's text, unless it would name the hidden page (its id or address, P7-R65). */
function linkText(i: LinkItem, origin: string, lang: 'tr' | 'en'): InlineContent[] {
  const empty = i.content.every((c) => c.text === '');
  return empty || revealsTarget(i, origin) ? [{ type: 'text', text: INACCESSIBLE_PAGE[lang], styles: {} }] : i.content;
}

/** `blocks` as a reader who sees only `visible` pages may read them (see the header). */
export function maskBody(blocks: Block[], visible: Visibility, origin: string, lang: 'tr' | 'en'): Block[] {
  const hidden = (href: string) => refsOfHref(href, origin).some((id) => !visible(id));
  const mask = (list: Block[]): Block[] =>
    list.flatMap((b): Block[] => {
      if ((b.type === 'image' || b.type === 'file') && typeof b.props.url === 'string' && hidden(b.props.url)) return [];
      const content = Array.isArray(b.content)
        ? (b.content as InlineContent[]).flatMap((i): InlineContent[] => {
            if (i.type === 'mention' && i.props.kind === 'page' && !visible(i.props.id)) return [{ type: 'text', text: INACCESSIBLE_PAGE[lang], styles: {} }];
            if (i.type === 'link' && hidden(i.href)) return linkText(i, origin, lang);
            return [i];
          })
        : b.content;
      return [{ ...b, ...(content !== undefined ? { content } : {}), children: mask(b.children ?? []) }];
    });
  return titled(mask(blocks), visible);
}

/** A comment body as Notion rich text: each block's text in document order, a newline between blocks; attachments as links. */
export function bodyRichText(blocks: Block[], ctx: { origin: string; lang: 'tr' | 'en'; visible: Visibility }): NotionRichText[] {
  const nctx = { origin: ctx.origin, now: Date.now(), tz: 'UTC', lang: ctx.lang, dataSourceOf: (id: string) => id, visible: ctx.visible };
  const inline: InlineContent[] = [];
  const all = walk(titled(blocks, ctx.visible));
  all.forEach((b, n) => {
    if (n > 0) inline.push({ type: 'text', text: '\n', styles: {} });
    if ((b.type === 'image' || b.type === 'file') && typeof b.props.url === 'string') {
      // An attachment of a page the reader cannot see is left out (its place stays a newline).
      if (refsOfHref(b.props.url, ctx.origin).some((id) => !ctx.visible(id))) return;
      const url = b.props.url.startsWith('/') ? ctx.origin.replace(/\/+$/, '') + b.props.url : b.props.url;
      const name = typeof b.props.name === 'string' && b.props.name ? b.props.name : url;
      inline.push({ type: 'link', href: url, content: [{ type: 'text', text: name, styles: {} }] });
    } else {
      // A hidden link whose text names its target reads as the placeholder (P7-R65; toRichText marks it).
      for (const i of inlineOf(b)) inline.push(i.type === 'link' && hiddenLink(i, ctx.visible, ctx.origin) && revealsTarget(i, ctx.origin) ? placeholderLink(i, ctx.lang) : i);
    }
  });
  return toRichText(inline, nctx);
}

/** Inline content as comment paragraphs: one per line (a newline in a text run starts the next). */
function paragraphs(inline: InlineContent[]): Block[] {
  const out: InlineContent[][] = [[]];
  for (const i of inline) {
    if (i.type !== 'text' || !i.text.includes('\n')) {
      out[out.length - 1]!.push(i);
      continue;
    }
    i.text.split('\n').forEach((part, n) => {
      if (n > 0) out.push([]);
      if (part !== '') out[out.length - 1]!.push({ ...i, text: part });
    });
  }
  return out.map((content) => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content, children: [] }) as Block);
}

/** The flat inline content of a stored body (blocks in order), as the hidden-reference merge reads it. */
const flatInline = (blocks: Block[]): InlineContent[] => walk(blocks).flatMap(inlineOf);

/** The comment editor's block types; anything else with text becomes a paragraph, other blocks are dropped. */
const COMMENT_TYPES = new Set(['paragraph', 'bulletListItem', 'numberedListItem', 'image', 'file']);
function commentBlocks(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of walk(blocks)) {
    if (COMMENT_TYPES.has(b.type)) out.push({ ...b, children: [] });
    else if (Array.isArray(b.content) && b.content.length > 0) out.push({ id: b.id, type: 'paragraph', props: {}, content: b.content, children: [] });
  }
  return out;
}

/** A body's references to pages the writer cannot see refuse the write (P7-R52). */
function checkRefs(blocks: Block[], visible: (id: string) => boolean, origin: string, field: string): void {
  const refs = new Set<string>();
  refsOf(blocks, origin, refs);
  for (const id of refs) if (!visible(id)) fail(409, 'hidden_reference_changed', { params: { property: field } });
}

export type BodyInput = { kind: 'rich_text'; value: unknown } | { kind: 'markdown'; value: string };

/**
 * The page ids a body input names, and those of the `stored` body it replaces (an edit), before it
 * is written: they are checked in the write's access batch.
 */
export function inputRefs(input: BodyInput, origin: string, stored: Block[] | null = null): { blocks: Block[] | null; inline: ReturnType<typeof fromRichText> | null; refs: string[] } {
  const refs = new Set<string>();
  if (stored) refsOf(stored, origin, refs);
  if (input.kind === 'markdown') {
    const blocks = commentBlocks(markdownToBlocks(input.value, () => crypto.randomUUID()));
    refsOf(blocks, origin, refs);
    return { blocks, inline: null, refs: [...refs] };
  }
  const inline = fromRichText(input.value);
  if (inline.ok) {
    for (const i of inline.inline) {
      if (i.type === 'mention' && i.props.kind === 'page') refs.add(i.props.id);
      else if (i.type === 'link') for (const id of refsOfHref(i.href, origin)) refs.add(id);
    }
  }
  return { blocks: null, inline, refs: [...refs] };
}

/**
 * The body to store for `input`: Notion rich text through mergeHiddenRefs over the `stored` body's
 * references (none for a new comment), markdown checked for unseen pages (an edit of a body holding
 * a reference the writer cannot see is refused: markdown cannot keep it).
 */
export function bodyToStore(parsed: ReturnType<typeof inputRefs>, stored: Block[] | null, visible: (id: string) => boolean, origin: string, lang: 'tr' | 'en' = 'tr'): Block[] {
  if (parsed.blocks) {
    checkRefs(parsed.blocks, visible, origin, 'markdown');
    if (stored) checkRefs(stored, visible, origin, 'markdown');
    return parsed.blocks;
  }
  const r = parsed.inline!;
  if (!r.ok) fail(400, r.code, r.params ? { params: r.params } : {});
  // A hidden link the reader saw as the generic placeholder (its text named it) is merged as that text
  // and stored back as it was (the same object maps back).
  const original = new Map<InlineContent, InlineContent>();
  const asRead = stored
    ? flatInline(stored).map((i) => {
        if (i.type !== 'link' || !hiddenLink(i, visible, origin) || !revealsTarget(i, origin)) return i;
        const shown = placeholderLink(i, lang);
        original.set(shown, i);
        return shown;
      })
    : null;
  const merged = mergeHiddenRefs(asRead, (r as Extract<typeof r, { ok: true }>).inline, { visible, origin });
  if (!merged.ok) fail(409, 'hidden_reference_changed', { params: { property: 'rich_text' } });
  return paragraphs((merged as Extract<typeof merged, { ok: true }>).inline.map((i) => original.get(i) ?? i));
}

// --- targets ----------------------------------------------------------------------------------

/** What a write needs of its page: the access (comment level on a live page that is not template content). */
function writable(access: PageAccess | null, missing: 'page_not_found' | 'thread_not_found' | 'comment_not_found'): PageAccess & { level: Level } {
  // Hidden, template content or missing: one answer (P7-R51, P7-R57).
  if (!access || access.level === 'none' || access.page.template || access.page.under_template) fail(404, missing);
  if (access.page.trashed_at !== null) fail(404, missing);
  const a = requireLive(access, 'comment');
  if (a.page.kind === 'database') fail(400, 'database_has_no_content');
  return a;
}

/** A thread's place: its page and block (a block or text thread's), or null when there is none. */
type ThreadPlace = { page_id: string; block_id: string | null; anchor: string };
type CommentPlace = ThreadPlace & { thread_id: string; author_id: string; body: string };

export async function threadPlace(db: D1Database, thread: string): Promise<ThreadPlace | null> {
  if (!UUID_RE.test(thread)) return null;
  return db.prepare('SELECT page_id, block_id, anchor FROM comment_threads WHERE id = ?1 AND deleted_at IS NULL').bind(thread).first<ThreadPlace>();
}

export async function commentPlace(db: D1Database, comment: string): Promise<CommentPlace | null> {
  if (!UUID_RE.test(comment)) return null;
  return db.prepare(
    `SELECT c.page_id, c.thread_id, c.author_id, c.body, t.block_id, t.anchor FROM comments c JOIN comment_threads t ON t.id = c.thread_id
     WHERE c.id = ?1 AND c.deleted_at IS NULL AND t.deleted_at IS NULL`,
  ).bind(comment).first<CommentPlace>();
}

/**
 * Checks `me` may comment on `pageId` (404 `missing` when hidden, template content or gone), with the
 * pages `refs` names checked in the same D1 call; returns the level and which of them `me` sees.
 */
export async function writeAccess(db: D1Database, me: AuthUser, pageId: string, refs: string[], missing: 'page_not_found' | 'thread_not_found' | 'comment_not_found') {
  const { access, extra } = await pageAccess(db, me, pageId, refs.length ? [visiblePagesStmt(db, me, refs)] : []);
  const a = writable(access, missing);
  const seen = new Map(((extra[0]?.results ?? []) as { id: string; title: string | null }[]).map((r) => [r.id, r.title ?? '']));
  const visible: Visibility = Object.assign((id: string) => seen.has(id), { titleOf: (id: string) => seen.get(id) });
  return { level: a.level, visible };
}

/** Runs `op` in the page's room for `me` at `level` (the room's refusals are the answer's). */
export async function runOp(env: Env, me: AuthUser, pageId: string, level: Level, op: ThreadOp): Promise<ThreadData> {
  const r = (await roomStub(env, pageId).threadOp(op, threadActor(me, level), pageId)) as ThreadOpResult;
  if (!r.ok) fail(r.status, r.code, r.params ? { params: r.params } : {});
  return (r as Extract<ThreadOpResult, { ok: true }>).thread;
}

// --- shapes -----------------------------------------------------------------------------------

const iso = (ms: number) => new Date(ms).toISOString();

/** A block or text thread's comments have a block parent; page and property threads the page. */
const parentOf = (page: string, anchor: string, block: string | null) =>
  (anchor === 'block' || anchor === 'text') && block ? { type: 'block_id', block_id: block } : { type: 'page_id', page_id: page };

/** Notion's comment object (with ErNation's `resolved`). */
export function notionComment(
  c: { id: string; thread_id: string; page_id: string; anchor: string; block_id: string | null; author_id: string; author_name: string; created_at: number; edited_at: number | null; resolved: boolean },
  rich: NotionRichText[],
): Record<string, unknown> {
  return {
    object: 'comment',
    id: c.id,
    parent: parentOf(c.page_id, c.anchor, c.block_id),
    discussion_id: c.thread_id,
    created_time: iso(c.created_at),
    last_edited_time: iso(c.edited_at ?? c.created_at),
    created_by: { object: 'user', id: c.author_id },
    rich_text: rich,
    display_name: { type: 'user', resolved_name: c.author_name },
    resolved: c.resolved,
  };
}

/** The comment `id` of a thread the room answered, as a CommentRow-like record. */
export function fromThread(t: ThreadData, id: string, place: { page_id: string; anchor: string; block_id: string | null }) {
  const c = t.comments.find((x) => x.id === id);
  if (!c) return fail(404, 'comment_not_found');
  return {
    comment: {
      id: c.id, thread_id: t.id, page_id: place.page_id, anchor: place.anchor, block_id: place.block_id, author_id: c.userId,
      author_name: c.metadata?.author?.name ?? '', created_at: c.createdAt.getTime(),
      edited_at: c.updatedAt.getTime() === c.createdAt.getTime() ? null : c.updatedAt.getTime(), resolved: t.resolved,
    },
    body: (c.body ?? []) as Block[],
  };
}

export const bodyOf = (row: { body: string }): Block[] => parseBody(row.body);
export const markdownOf = (blocks: Block[]): string => blocksToMarkdown(blocks);
export const isBlockRef = (v: string) => BLOCK_ID.test(v);
export { isObj };
