import { DefaultThreadStoreAuth, type CommentBody, type CommentData, type ThreadData } from '@blocknote/core/comments';
import { YjsThreadStoreBase } from '@blocknote/core/yjs';
import { atLeast, yToThread, type CommentMeta, type Level, type ThreadMeta } from '@ernation/shared';
import { absolutePositionToRelativePosition, ySyncPluginKey } from 'y-prosemirror';
import * as Y from 'yjs';
import type { Person, ThreadsApi, ThreadWire } from '../api';
import { errorText, messages } from '../i18n';
import { currentUser } from '../me';
import { toast } from '../ui/toast';
import { CommentTime } from './comment-time';
import { announce, confirmDelete } from './feedback';

// The page's comment threads for BlockNote's comments (Plan 6 Task 4): reads come from the room's
// `threads` map (YjsThreadStoreBase; the room is its only writer, F2), and every write goes to the
// thread routes (Task 3), which write D1 and then the map; the change comes back over the room's
// socket like any other. Ids are made here (`crypto.randomUUID()`), so a retried request finds
// what the first one wrote. A refused request shows the server's text and rejects, so BlockNote's
// composer keeps what was typed.

/** What BlockNote's editor gives `addThreadToDocument` (the editor's ProseMirror state is read for the Yjs binding). */
type EditorLike = { prosemirrorState: unknown };

/** The rights of the reader, BlockNote's DefaultThreadStoreAuth for `comment` and `editor`; `view` may do nothing. */
export class ErnThreadStoreAuth extends DefaultThreadStoreAuth {
  readonly canWrite: boolean;

  constructor(userId: string, role: 'view' | 'comment' | 'editor') {
    super(userId, role === 'editor' ? 'editor' : 'comment');
    this.canWrite = role !== 'view';
  }

  override canCreateThread(): boolean {
    return this.canWrite;
  }
  override canAddComment(thread: ThreadData): boolean {
    return this.canWrite && super.canAddComment(thread);
  }
  // A deleted comment (shown as "Bu yorum silindi") takes no edit, delete or reaction.
  override canUpdateComment(comment: CommentData): boolean {
    return this.canWrite && !comment.deletedAt && super.canUpdateComment(comment);
  }
  override canDeleteComment(comment: CommentData): boolean {
    return this.canWrite && !comment.deletedAt && super.canDeleteComment(comment);
  }
  override canDeleteThread(thread: ThreadData): boolean {
    return this.canWrite && super.canDeleteThread(thread);
  }
  override canResolveThread(thread: ThreadData): boolean {
    return this.canWrite && super.canResolveThread(thread);
  }
  override canUnresolveThread(thread: ThreadData): boolean {
    return this.canWrite && super.canUnresolveThread(thread);
  }
  override canAddReaction(comment: CommentData, emoji?: string): boolean {
    return this.canWrite && !comment.deletedAt && super.canAddReaction(comment, emoji);
  }
  override canDeleteReaction(comment: CommentData, emoji?: string): boolean {
    return this.canWrite && super.canDeleteReaction(comment, emoji);
  }
}

/** The comment right of a level: `editor` from `edit_content` up, `comment` from `comment`, else `view`. On a database template (or under one) every write needs `edit` (P6-R68). */
export function commentRole(level: Level, template = false): 'view' | 'comment' | 'editor' {
  if (template) return atLeast(level, 'edit') ? 'editor' : 'view';
  if (atLeast(level, 'edit_content')) return 'editor';
  return atLeast(level, 'comment') ? 'comment' : 'view';
}

/**
 * The reader's comment right on an open page (its detail): their level's role, `edit` on a template
 * or a page under one (P6-R68: `template` or `under_template`), nothing on a trashed page or a
 * database, or once the room ended. Locked pages take comments (Notion). The web app always writes
 * with the web session, which the thread routes require.
 */
export function pageCommentRole(detail: { level: Level; template?: boolean; under_template?: boolean; trashed_at: number | null; kind: string }, ended = false): 'view' | 'comment' | 'editor' {
  if (detail.trashed_at !== null || detail.kind === 'database' || ended) return 'view';
  return commentRole(detail.level, !!detail.template || !!detail.under_template);
}

/** BlockNote's `auth` for the reader: DefaultThreadStoreAuth's rules, nothing at all below `comment`. */
export const commentAuth = (userId: string, level: Level, template = false) => new ErnThreadStoreAuth(userId, commentRole(level, template));

const date = (v: unknown): Date | undefined => (typeof v === 'string' || typeof v === 'number' ? new Date(v) : undefined);

/** A thread from the routes' JSON (ISO times) as BlockNote's ThreadData. */
export function threadFromWire(w: ThreadWire): ThreadData {
  const comments = w.comments.map((c) => {
    const out: Record<string, unknown> = { ...c, createdAt: date(c.createdAt), updatedAt: date(c.updatedAt) };
    if (c.deletedAt) out.deletedAt = date(c.deletedAt);
    else delete out.deletedAt;
    out.reactions = ((c.reactions as { emoji: string; createdAt: string; userIds: string[] }[] | undefined) ?? []).map((r) => ({ ...r, createdAt: date(r.createdAt)! }));
    return out as unknown as CommentData;
  });
  const t: Record<string, unknown> = { ...w, type: 'thread', comments, createdAt: date(w.createdAt), updatedAt: date(w.updatedAt), resolved: w.resolved === true };
  for (const k of ['resolvedUpdatedAt', 'deletedAt'] as const) {
    if (w[k]) t[k] = date(w[k]);
    else delete t[k];
  }
  delete t.quote;
  return t as unknown as ThreadData;
}

/** A soft-deleted comment as the thread shows it: "Bu yorum silindi" in italics (BlockNote draws no comment without a body). */
function shownComment(c: CommentData): CommentData {
  if (!c.deletedAt) return c;
  const body = [{ type: 'paragraph', content: [{ type: 'text', text: messages().comments.deleted, styles: { italic: true } }] }];
  return { ...c, body } as unknown as CommentData;
}

/** A thread for the editor: its deleted comments drawn as such, its times with the time of day (comment-time.ts). */
function shown(t: ThreadData): ThreadData {
  const out: ThreadData = { ...t, comments: t.comments.map((c) => ({ ...shownComment(c), createdAt: new CommentTime(c.createdAt.getTime()) }) as CommentData) };
  if (t.resolvedUpdatedAt) out.resolvedUpdatedAt = new CommentTime(t.resolvedUpdatedAt.getTime());
  return out;
}

export type ThreadStoreOptions = {
  /** Asks before a comment or a thread is deleted ("Bu yorum silinsin mi?"): the app's confirm window by default (feedback.tsx). */
  confirm?: (message: string) => Promise<boolean>;
  /** After a delete went through: where focus goes next (CommentThread.tsx). `commentId` null: the whole thread; `meta` its anchor. */
  onDeleted?: (threadId: string, commentId: string | null, meta: ThreadMeta | null) => void;
};

export class ErnThreadStore extends YjsThreadStoreBase {
  private readonly pageId: string;
  private readonly request: ThreadsApi;
  private readonly confirm: (message: string) => Promise<boolean>;
  private readonly onDeleted: (threadId: string, commentId: string | null, meta: ThreadMeta | null) => void;
  /** Text threads this store made that addThreadToDocument has not placed yet: the create's answer, and whether it is a text reaction. */
  private readonly unplaced = new Map<string, { thread: ThreadData; reaction: boolean }>();

  constructor(pageId: string, threads: Y.Map<unknown>, auth: ErnThreadStoreAuth | DefaultThreadStoreAuth, request: ThreadsApi, opts: ThreadStoreOptions = {}) {
    super(threads, auth);
    this.pageId = pageId;
    this.request = request;
    this.confirm = opts.confirm ?? confirmDelete;
    this.onDeleted = opts.onDeleted ?? (() => undefined);
  }

  /** Runs a request; a refusal is a toast with the server's text, and the promise rejects. */
  private async send(run: () => Promise<ThreadWire>): Promise<ThreadWire> {
    try {
      return await run();
    } catch (e) {
      toast(errorText(e));
      throw e;
    }
  }

  override getThread(threadId: string): ThreadData {
    const m = this.threadsYMap.get(threadId);
    if (!(m instanceof Y.Map)) throw new Error('Thread not found');
    return shown(yToThread(m as Y.Map<unknown>) as unknown as ThreadData);
  }

  override getThreads(): Map<string, ThreadData> {
    const out = new Map<string, ThreadData>();
    this.threadsYMap.forEach((m: unknown, id: string) => {
      if (m instanceof Y.Map) out.set(id, shown(yToThread(m as Y.Map<unknown>) as unknown as ThreadData));
    });
    return out;
  }

  /** A thread with its first comment; without metadata it is a text thread (BlockNote's composer, which places it next). `reaction` makes the creator's reaction on it (a text reaction). */
  async createThread(options: { initialComment: { body: CommentBody; metadata?: unknown }; metadata?: ThreadMeta; reaction?: string }): Promise<ThreadData> {
    const wire = await this.send(() =>
      this.request.create(this.pageId, {
        id: crypto.randomUUID(),
        initialComment: { id: crypto.randomUUID(), body: options.initialComment.body },
        metadata: options.metadata ?? { anchor: 'text', quote: '' },
        ...(options.reaction ? { reaction: options.reaction } : {}),
      }),
    );
    const thread = threadFromWire(wire);
    // A text thread is announced once it is placed (addThreadToDocument); any other at once (N2).
    const meta = options.metadata ?? { anchor: 'text', quote: '' };
    if (meta.anchor === 'text') this.unplaced.set(thread.id, { thread, reaction: !!options.reaction });
    else announce(messages().comments.posted);
    return thread;
  }

  /** Marks the selected text with the thread: the selection goes as Yjs relative positions (RESTYjsThreadStore's way), which the room resolves in its own document. */
  addThreadToDocument = async (options: { threadId: string; selection: { anchor: number; head: number }; editor: EditorLike }): Promise<void> => {
    const binding = (ySyncPluginKey.getState(options.editor.prosemirrorState as never) as { binding?: { type: Y.XmlFragment; mapping: never } } | undefined)?.binding;
    if (!binding) throw new Error('The editor is not bound to the room');
    const rel = (pos: number) => Y.relativePositionToJSON(absolutePositionToRelativePosition(pos, binding.type, binding.mapping));
    const { anchor, head } = options.selection;
    const made = this.unplaced.get(options.threadId);
    this.unplaced.delete(options.threadId);
    try {
      await this.send(() => this.request.addToDocument(this.pageId, options.threadId, { prosemirror: { anchor, head }, yjs: { anchor: rel(anchor), head: rel(head) } }));
    } catch (e) {
      // The thread was made but cannot be placed (the text went meanwhile): an editor takes it away
      // again, so no unplaced thread stays behind (review M1; a commenter's stays, the room's rule).
      // Decided from the thread the create answered, whether or not the room's broadcast came yet (N3).
      const thread = made?.thread ?? (this.threadsYMap.has(options.threadId) ? this.getThread(options.threadId) : null);
      if (thread && this.auth.canDeleteThread(thread)) await this.request.deleteThread(this.pageId, options.threadId).catch(() => undefined);
      if (!made?.reaction) announce(messages().comments.notPlaced);
      throw e;
    }
    if (!made?.reaction) announce(messages().comments.posted);
  };

  async addComment(options: { comment: { body: CommentBody; metadata?: unknown }; threadId: string }): Promise<CommentData> {
    const id = crypto.randomUUID();
    const thread = threadFromWire(await this.send(() => this.request.add(this.pageId, options.threadId, { id, comment: { body: options.comment.body } })));
    announce(messages().comments.posted);
    return thread.comments.find((c) => c.id === id) ?? thread.comments[thread.comments.length - 1]!;
  }

  async updateComment(options: { comment: { body: CommentBody; metadata?: unknown }; threadId: string; commentId: string }): Promise<void> {
    await this.send(() => this.request.edit(this.pageId, options.threadId, options.commentId, options.comment.body));
  }

  /**
   * Deletes a comment after "Bu yorum silinsin mi?". The first comment of a thread with replies is
   * deleted softly ("Bu yorum silindi" stays, so the replies keep their context); any other is
   * removed.
   */
  async deleteComment(options: { threadId: string; commentId: string; softDelete?: boolean }): Promise<void> {
    if (!(await this.confirm(messages().comments.deleteConfirm))) return;
    const thread = this.threadsYMap.has(options.threadId) ? this.getThread(options.threadId) : null;
    const at = thread ? thread.comments.findIndex((c) => c.id === options.commentId) : -1;
    const soft = options.softDelete ?? (thread !== null && at === 0 && thread.comments.slice(1).some((c) => !c.deletedAt));
    await this.send(() => this.request.deleteComment(this.pageId, options.threadId, options.commentId, soft));
    announce(messages().comments.deletedNotice);
    this.onDeleted(options.threadId, options.commentId, (thread?.metadata as ThreadMeta | undefined) ?? null);
  }

  /** "Diziyi sil": the whole thread, after "Bu yorum dizisi silinsin mi?". */
  async deleteThread(options: { threadId: string }): Promise<void> {
    if (!(await this.confirm(messages().comments.deleteThreadConfirm))) return;
    const meta = this.threadsYMap.has(options.threadId) ? (this.getThread(options.threadId).metadata as ThreadMeta) : null;
    await this.send(() => this.request.deleteThread(this.pageId, options.threadId));
    announce(messages().comments.threadDeleted);
    this.onDeleted(options.threadId, null, meta);
  }

  async resolveThread(options: { threadId: string }): Promise<void> {
    await this.send(() => this.request.resolve(this.pageId, options.threadId));
    announce(messages().comments.resolvedBy(currentUser()?.name ?? messages().comments.someone));
  }

  async unresolveThread(options: { threadId: string }): Promise<void> {
    await this.send(() => this.request.unresolve(this.pageId, options.threadId));
    announce(messages().comments.reopened);
  }

  async addReaction(options: { threadId: string; commentId: string; emoji: string }): Promise<void> {
    await this.send(() => this.request.react(this.pageId, options.threadId, options.commentId, options.emoji));
  }

  async deleteReaction(options: { threadId: string; commentId: string; emoji: string }): Promise<void> {
    await this.send(() => this.request.unreact(this.pageId, options.threadId, options.commentId, options.emoji));
  }
}

/** BlockNote's user record for comment authors (initials avatar: our avatars are emoji or initials, not images). */
export type CommentUser = { id: string; username: string; avatarUrl: string };

/**
 * BlockNote's `resolveUsers`: names come from the threads' comment metadata first (F24: the room
 * stamps every comment with its author's name, so a guest sees every author without asking), then
 * from the people list (`api.users()`, cached by the caller), else "Bir kişi".
 */
export function makeResolveUsers(threads: () => Map<string, ThreadData>, people: () => Promise<Person[]>) {
  return async (ids: string[]): Promise<CommentUser[]> => {
    const known = new Map<string, string>();
    for (const t of threads().values()) {
      for (const c of t.comments) {
        const author = (c.metadata as CommentMeta | undefined)?.author;
        if (author && typeof author.id === 'string' && typeof author.name === 'string') known.set(author.id, author.name);
      }
    }
    const list = ids.some((id) => !known.has(id)) ? await people().catch(() => [] as Person[]) : [];
    const fallback = messages().comments.someone;
    return ids.map((id) => ({ id, username: known.get(id) ?? list.find((p) => p.id === id)?.name ?? fallback, avatarUrl: '' }));
  };
}
