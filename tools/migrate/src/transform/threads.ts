// Notion comments → ErNation comment-thread records (Plan 8 Task 9, F17, F48). Notion's API reads
// unresolved comments only, page- and block-level, each with its `discussion_id`: one discussion is
// one thread (its id kept), anchored to the page or to the block (Notion's text range is not in
// the API, parity §4.13; there is no `property` anchor). Bodies stay within Plan 6's comment caps,
// which the room refuses past (Task 4's threadOp mode `import`): the transform cuts first.
import {
  blocksToSearchText,
  inlineSearchText,
  MAX_COMMENT_BODY_BYTES,
  MAX_COMMENT_CHARS,
  MAX_COMMENTS_PER_THREAD,
  MAX_THREADS_MAP_BYTES,
  stripRefTitles,
  MAX_THREADS_PER_PAGE,
  type Block,
  type InlineContent,
} from '@ernation/shared';
import { fileName, mk, type BlockAnchors } from './blocks';
import { fileSourceKey } from './icons';
import { uuidv5 } from './linked-views';
import { report, transformRichText, type NotionRichTextItem, type RichTextCtx } from './rich-text';

/** A Notion comment (Task 7's NotionComment), as `GET /v1/comments` reads it. */
export type NotionComment = {
  object?: 'comment';
  id: string;
  discussion_id: string;
  parent: { type: 'page_id'; page_id: string } | { type: 'block_id'; block_id: string };
  created_by: { object?: 'user'; id: string };
  created_time: string;
  last_edited_time?: string;
  rich_text: NotionRichTextItem[];
  attachments?: { category?: string; file?: { url: string; expiry_time?: string } }[];
};

/** Task 4's `thread` record; `hash` is set by the loader (Task 10's canonical record hash). */
export type ThreadRecord = {
  kind: 'thread';
  id: string;
  page: string;
  anchor: { kind: 'page' } | { kind: 'block'; block: string };
  resolved_at: number | null;
  comments: { id: string; author: string; body: Block[]; created_at: number; edited_at: number | null }[];
  hash: string;
};

/**
 * `pageId`: the page (or row) whose comments these are, as Task 7 extracts them (one file per
 * page); `anchors`: what transformBlocks gave for that page's body.
 */
export type ThreadsCtx = RichTextCtx & { anchors: BlockAnchors };

const enc = new TextEncoder();
const bytes = (v: unknown) => enc.encode(JSON.stringify(v)).length;
const chars = (s: string) => Array.from(s).length;

/** The first `n` characters (code points) of inline content, as search text counts them. */
function cutInline(items: InlineContent[], n: number): InlineContent[] {
  const out: InlineContent[] = [];
  let left = n;
  for (const i of items) {
    const len = chars(inlineSearchText([i]));
    if (len <= left) {
      out.push(i);
      left -= len;
      continue;
    }
    if (left > 0 && i.type === 'text') out.push({ ...i, text: Array.from(i.text).slice(0, left).join('') });
    if (left > 0 && i.type === 'link') {
      const content = cutInline(i.content, left) as typeof i.content;
      if (content.length > 0) out.push({ ...i, content });
    }
    break;
  }
  return out;
}

const fits = (body: Block[]) => chars(blocksToSearchText(body)) <= MAX_COMMENT_CHARS && bytes(body) <= MAX_COMMENT_BODY_BYTES;

/** No text, no attachment and no person mentioned: a body the room refuses (validateCommentBody without allowEmpty). */
const isEmpty = (body: Block[]) =>
  blocksToSearchText(body).trim() === '' &&
  body.every((b) => b.type === 'paragraph' && Array.isArray(b.content) && !b.content.some((i) => i.type === 'mention' && i.props.kind === 'user'));

/**
 * A comment's body: one paragraph of its text, then its attachments; cut to the caps (and
 * reported) when over; null when nothing is left that the room would take.
 */
function body(c: NotionComment, thread: string, ctx: ThreadsCtx): Block[] | null {
  // Comments hold no equations (Plan 6's comment schema): an inline equation reads as code text.
  const inline = transformRichText(c.rich_text, ctx).map((i): InlineContent => (i.type === 'inlineEquation' ? { type: 'text', text: i.props.latex, styles: { code: true } } : i));
  const files = (c.attachments ?? []).flatMap((a, n) => {
    const url = a.file?.url ?? '';
    if (url === '') return [];
    return [mk(a.category === 'image' ? 'image' : 'file', uuidv5(`${c.id}:attachment:${n}`), { url: `ernfile:${fileSourceKey(url)}`, name: fileName(url) })];
  });
  // A page mention keeps its page's id only (P5b-R45): comment bodies sit in the page's shared document.
  const make = (content: InlineContent[]) => stripRefTitles([mk('paragraph', uuidv5(`${c.id}:body`), {}, content), ...files]);
  const whole = make(inline);
  if (fits(whole)) return isEmpty(whole) ? null : whole;
  // The longest start of the text that fits both caps (a longer start never fits when a shorter one does not).
  let lo = 0;
  let hi = chars(inlineSearchText(inline));
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(make(cutInline(inline, mid)))) lo = mid;
    else hi = mid - 1;
  }
  report(ctx, 'comment:cut', c.id, thread);
  const cut = make(cutInline(inline, lo));
  return isEmpty(cut) ? null : cut;
}

const timeOf = (s: string | undefined): number | null => {
  const ms = s ? Date.parse(s) : NaN;
  return Number.isNaN(ms) ? null : ms;
};

/**
 * What a comment costs against the page's 1 MB threads map, which the room measures in UTF-8 bytes
 * (worker/src/comments/thread-ops.ts `threadsMapBytes`, `checkBudget`, `ENTRY_BYTES`): its body's
 * JSON in UTF-8 bytes plus 400, twice that for a thread's first. Never below the room's own add
 * (which counts the JSON's UTF-16 units) and above what the stored entry takes, so a page the
 * transform passes is never `comments_full`, Turkish text included (re-review R1-M7).
 */
const ROOM_ENTRY_BYTES = 400;

/** A thread's anchor: the page, the commented block when the page keeps it, else its stand-in or the page — the move reported. */
function anchorOf(parent: NotionComment['parent'], thread: string, ctx: ThreadsCtx): ThreadRecord['anchor'] {
  if (parent.type !== 'block_id') return { kind: 'page' };
  const block = parent.block_id.toLowerCase();
  if (ctx.anchors.kept.has(block)) return { kind: 'block', block };
  const moved = ctx.anchors.moved.get(block);
  if (moved) {
    report(ctx, moved.via === 'table' ? 'comment:anchor_table' : moved.via === 'column' ? 'comment:anchor_column' : 'comment:anchor_parent', thread, block);
    return { kind: 'block', block: moved.block };
  }
  report(ctx, 'comment:anchor_page', thread, block);
  return { kind: 'page' };
}

/**
 * A page's Notion comments → thread records: grouped by `discussion_id` (threads and their
 * comments in creation order), anchored to the page or the commented block (a block the page does
 * not keep, or a column: its stand-in from `ctx.anchors`, else the page — reported
 * `comment:anchor_table`, `comment:anchor_parent`, `comment:anchor_column` or `comment:anchor_page`), authors through the people map (an author
 * missing from it throws: preflight lists people before any transform), bodies cut to 10,000
 * characters and 16 KB of JSON, and the page's threads within the room's 1 MB map budget, 200
 * comments a thread and 1,000 threads; every cut, and every comment left empty, is reported
 * `comment:cut`.
 */
export function transformThreads(comments: readonly NotionComment[], ctx: ThreadsCtx): ThreadRecord[] {
  const groups = new Map<string, NotionComment[]>();
  for (const c of comments) {
    const key = c.discussion_id.toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  // Creation order; a comment whose time does not parse goes after the ones that do.
  const at = (c: NotionComment) => timeOf(c.created_time) ?? Number.POSITIVE_INFINITY;
  const ordered = [...groups.entries()].map(([id, list]) => [id, [...list].sort((a, b) => at(a) - at(b))] as const).sort((a, b) => at(a[1][0]!) - at(b[1][0]!));

  const out: ThreadRecord[] = [];
  let used = 0;
  for (const [id, list] of ordered) {
    if (out.length >= MAX_THREADS_PER_PAGE) {
      report(ctx, 'comment:cut', id, String(list.length));
      continue;
    }
    const thread: ThreadRecord = { kind: 'thread', id, page: ctx.pageId, anchor: anchorOf(list[0]!.parent, id, ctx), resolved_at: null, comments: [], hash: '' };
    let lastTime = 0;
    let full = false;
    let dropped = 0;
    for (const c of list) {
      if (full || thread.comments.length >= MAX_COMMENTS_PER_THREAD) {
        dropped++;
        continue;
      }
      const author = ctx.people.get(c.created_by.id);
      if (!author) throw new Error(`unmapped_user: ${c.created_by.id}`);
      const given = timeOf(c.created_time);
      if (given === null) report(ctx, 'comment:time_invalid', c.id, id);
      const created = given ?? lastTime;
      lastTime = created;
      const text = body(c, id, ctx);
      if (text === null) {
        dropped++;
        continue;
      }
      const cost = bytes(text) + ROOM_ENTRY_BYTES * (thread.comments.length === 0 ? 2 : 1);
      if (used + cost > MAX_THREADS_MAP_BYTES) {
        full = true;
        dropped++;
        continue;
      }
      used += cost;
      const edited = timeOf(c.last_edited_time);
      thread.comments.push({ id: c.id.toLowerCase(), author, body: text, created_at: created, edited_at: edited !== null && edited !== created ? edited : null });
    }
    if (dropped > 0) report(ctx, 'comment:cut', id, String(dropped));
    if (thread.comments.length > 0) out.push(thread);
  }
  return out;
}
