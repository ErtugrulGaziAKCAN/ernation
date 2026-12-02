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
  MAX_THREADS_PER_PAGE,
  type Block,
  type InlineContent,
} from '@ernation/shared';
import { fileName, mk } from './blocks';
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

/** `pageId`: the page (or row) whose comments these are, as Task 7 extracts them (one file per page). */
export type ThreadsCtx = RichTextCtx;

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

/** A comment's body: one paragraph of its text, then its attachments; cut to the caps (and reported) when over. */
function body(c: NotionComment, thread: string, ctx: ThreadsCtx): Block[] {
  // Comments hold no equations (Plan 6's comment schema): an inline equation reads as code text.
  const inline = transformRichText(c.rich_text, ctx).map((i): InlineContent => (i.type === 'inlineEquation' ? { type: 'text', text: i.props.latex, styles: { code: true } } : i));
  const files = (c.attachments ?? []).flatMap((a, n) => {
    const url = a.file?.url ?? '';
    if (url === '') return [];
    return [mk(a.category === 'image' ? 'image' : 'file', uuidv5(`${c.id}:attachment:${n}`), { url: `ernfile:${fileSourceKey(url)}`, name: fileName(url) })];
  });
  const make = (content: InlineContent[]) => [mk('paragraph', uuidv5(`${c.id}:body`), {}, content), ...files];
  const whole = make(inline);
  if (fits(whole)) return whole;
  // The longest start of the text that fits both caps (a longer start never fits when a shorter one does not).
  let lo = 0;
  let hi = chars(inlineSearchText(inline));
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(make(cutInline(inline, mid)))) lo = mid;
    else hi = mid - 1;
  }
  report(ctx, 'comment:cut', c.id, thread);
  return make(cutInline(inline, lo));
}

const timeOf = (s: string | undefined): number | null => {
  const ms = s ? Date.parse(s) : NaN;
  return Number.isNaN(ms) ? null : ms;
};

/**
 * A page's Notion comments → thread records: grouped by `discussion_id` (threads and their
 * comments in creation order), anchored to the page or the commented block, authors through the
 * people map (an author missing from it throws: preflight lists people before any transform),
 * bodies cut to 10,000 characters and 16 KB of JSON, and the page's threads within one 1 MB map,
 * 200 comments a thread and 1,000 threads; every cut is reported `comment:cut`.
 */
export function transformThreads(comments: readonly NotionComment[], ctx: ThreadsCtx): ThreadRecord[] {
  const groups = new Map<string, NotionComment[]>();
  for (const c of comments) {
    const key = c.discussion_id.toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const first = (list: NotionComment[]) => timeOf(list[0]!.created_time) ?? 0;
  const ordered = [...groups.entries()]
    .map(([id, list]) => [id, [...list].sort((a, b) => (timeOf(a.created_time) ?? 0) - (timeOf(b.created_time) ?? 0))] as const)
    .sort((a, b) => first(a[1]) - first(b[1]));

  const out: ThreadRecord[] = [];
  let used = 2; // the map's own brackets
  for (const [id, list] of ordered) {
    const parent = list[0]!.parent;
    const thread: ThreadRecord = {
      kind: 'thread',
      id,
      page: ctx.pageId,
      anchor: parent.type === 'block_id' ? { kind: 'block', block: parent.block_id.toLowerCase() } : { kind: 'page' },
      resolved_at: null,
      comments: [],
      hash: '',
    };
    if (out.length >= MAX_THREADS_PER_PAGE) {
      report(ctx, 'comment:cut', id, String(list.length));
      continue;
    }
    used += bytes(thread) + 1;
    for (const c of list) {
      if (thread.comments.length >= MAX_COMMENTS_PER_THREAD) break;
      const author = ctx.people.get(c.created_by.id);
      if (!author) throw new Error(`unmapped_user: ${c.created_by.id}`);
      const created = timeOf(c.created_time) ?? 0;
      const edited = timeOf(c.last_edited_time);
      const comment = { id: c.id.toLowerCase(), author, body: body(c, id, ctx), created_at: created, edited_at: edited !== null && edited !== created ? edited : null };
      const size = bytes(comment) + 1;
      if (used + size > MAX_THREADS_MAP_BYTES) break;
      used += size;
      thread.comments.push(comment);
    }
    if (thread.comments.length < list.length) report(ctx, 'comment:cut', id, String(list.length - thread.comments.length));
    if (thread.comments.length > 0) out.push(thread);
  }
  return out;
}
