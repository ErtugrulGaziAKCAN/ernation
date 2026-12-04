// Threads <-> Yjs, with the keys and value types of BlockNote 0.57's yjsHelpers (threadToYMap,
// commentToYMap, yMapToThread; web/test/ythreads-golden.test.ts pins them): times are ms numbers,
// a comment's reactions are a Y.Map keyed `${userId}-${emoji}` of Y.Maps { emoji, createdAt,
// userId }, a soft-deleted comment has `deletedAt` and `body: undefined`.
import * as buf from 'lib0/buffer';
import * as sha256 from 'lib0/hash/sha256';
import * as Y from 'yjs';
import type { CommentData, CommentMeta, CommentReactionData, ThreadData, ThreadMeta } from './types';

/** The key of user `userId`'s `emoji` reaction in a comment's `reactionsByUser`. */
export const reactionKey = (userId: string, emoji: string) => `${userId}-${emoji}`;

export function reactionToY(emoji: string, createdAt: number, userId: string): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  m.set('emoji', emoji);
  m.set('createdAt', createdAt);
  m.set('userId', userId);
  return m;
}

/** BlockNote's commentToYMap, plus the reactions the comment already has (BlockNote's refuses any). */
export function commentToY(c: CommentData): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  m.set('id', c.id);
  m.set('userId', c.userId);
  m.set('createdAt', c.createdAt.getTime());
  m.set('updatedAt', c.updatedAt.getTime());
  if (c.deletedAt) {
    m.set('deletedAt', c.deletedAt.getTime());
    m.set('body', undefined);
  } else m.set('body', c.body);
  const reactions = new Y.Map<unknown>();
  for (const r of c.reactions) for (const u of r.userIds) reactions.set(reactionKey(u, r.emoji), reactionToY(r.emoji, r.createdAt.getTime(), u));
  m.set('reactionsByUser', reactions);
  m.set('metadata', c.metadata);
  return m;
}

/** BlockNote's threadToYMap (a thread's `deletedAt`, which it never writes, is kept when set). */
export function threadToY(t: ThreadData): Y.Map<unknown> {
  const m = new Y.Map<unknown>();
  m.set('id', t.id);
  m.set('createdAt', t.createdAt.getTime());
  m.set('updatedAt', t.updatedAt.getTime());
  const comments = new Y.Array<Y.Map<unknown>>();
  comments.push(t.comments.map(commentToY));
  m.set('comments', comments);
  m.set('resolved', t.resolved);
  m.set('resolvedUpdatedAt', t.resolvedUpdatedAt?.getTime());
  m.set('resolvedBy', t.resolvedBy);
  m.set('metadata', t.metadata);
  if (t.deletedAt) m.set('deletedAt', t.deletedAt.getTime());
  return m;
}

const dateOf = (v: unknown): Date | undefined => (typeof v === 'number' ? new Date(v) : undefined);

/** BlockNote's yMapToReactions: one entry per emoji, its users in map order, the earliest time. */
function reactionsOf(m: Y.Map<unknown> | undefined): CommentReactionData[] {
  const out: CommentReactionData[] = [];
  if (!(m instanceof Y.Map)) return out;
  for (const r of m.values()) {
    if (!(r instanceof Y.Map)) continue;
    const emoji = r.get('emoji') as string;
    const at = r.get('createdAt') as number;
    const userId = r.get('userId') as string;
    const found = out.find((x) => x.emoji === emoji);
    if (found) {
      found.userIds.push(userId);
      found.createdAt = new Date(Math.min(found.createdAt.getTime(), at));
    } else out.push({ emoji, createdAt: new Date(at), userIds: [userId] });
  }
  return out;
}

export function yToComment(m: Y.Map<unknown>): CommentData {
  const deletedAt = dateOf(m.get('deletedAt'));
  const base = {
    type: 'comment' as const,
    id: m.get('id') as string,
    userId: m.get('userId') as string,
    createdAt: new Date(m.get('createdAt') as number),
    updatedAt: new Date(m.get('updatedAt') as number),
    reactions: reactionsOf(m.get('reactionsByUser') as Y.Map<unknown> | undefined),
    metadata: m.get('metadata') as CommentMeta,
  };
  return deletedAt ? { ...base, deletedAt, body: undefined } : { ...base, body: m.get('body') };
}

/** BlockNote's yMapToThread, without its Invalid Dates: absent times stay absent; `deletedAt` is read. */
export function yToThread(m: Y.Map<unknown>): ThreadData {
  const comments = m.get('comments');
  const t: ThreadData = {
    type: 'thread',
    id: m.get('id') as string,
    createdAt: new Date(m.get('createdAt') as number),
    updatedAt: new Date(m.get('updatedAt') as number),
    comments: comments instanceof Y.Array ? comments.toArray().map((c) => yToComment(c as Y.Map<unknown>)) : [],
    resolved: m.get('resolved') === true,
    metadata: m.get('metadata') as ThreadMeta,
  };
  const resolvedUpdatedAt = dateOf(m.get('resolvedUpdatedAt'));
  if (resolvedUpdatedAt) t.resolvedUpdatedAt = resolvedUpdatedAt;
  const resolvedBy = m.get('resolvedBy');
  if (typeof resolvedBy === 'string') t.resolvedBy = resolvedBy;
  const deletedAt = dateOf(m.get('deletedAt'));
  if (deletedAt) t.deletedAt = deletedAt;
  return t;
}

/**
 * The comment mark's attributes for thread `threadId` (BlockNote's CommentMark: orphan, then
 * threadId). `orphan`: the thread is resolved or deleted (BlockNote draws no highlight), which the
 * room sets itself so no editor rewrites the body to say so (Plan 6 Task 4, I4).
 */
export const COMMENT_MARK_ATTRS = (threadId: string, orphan = false) => ({ orphan, threadId });

/**
 * The formatting key y-prosemirror stores the comment mark of thread `threadId` under: the mark
 * may overlap others (`excludes: ''`), so its name carries the hash of the mark's JSON
 * (`comment--` + hashOfJSON({ type, attrs })).
 */
export function commentMarkKey(threadId: string, orphan = false): string {
  const digest = sha256.digest(buf.encodeAny({ type: 'comment', attrs: COMMENT_MARK_ATTRS(threadId, orphan) }));
  // y-prosemirror's _convolute: fold the digest into 6 bytes.
  for (let i = 6; i < digest.length; i++) digest[i % 6] = digest[i % 6]! ^ digest[i]!;
  return `comment--${buf.toBase64(digest.slice(0, 6))}`;
}
