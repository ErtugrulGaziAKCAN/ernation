// Comment threads (Plan 6 Task 3, spec §3): BlockNote 0.57's ThreadData / CommentData shapes,
// re-declared here so the Worker never imports BlockNote. Threads live in the page room's Yjs
// document under `doc.getMap(THREADS_MAP)`, written only by the room (PageRoom.threadOp).

/** The root Y.Map of a page's threads (BlockNote's YjsThreadStore reads it). */
export const THREADS_MAP = 'threads';

/** Where a thread is anchored, kept as `ThreadData.metadata`. */
export type ThreadMeta = (
  | { anchor: 'page' }
  | { anchor: 'text'; quote: string }
  | { anchor: 'block'; block: string }
  | { anchor: 'property'; property: string }
) & { reaction_only?: true };

/** A comment's `metadata`, written by the room: the author's id and name, never an email (F24). */
export type CommentMeta = { author: { id: string; name: string } };

export type CommentReactionData = { emoji: string; createdAt: Date; userIds: string[] };

export type CommentData = {
  type: 'comment';
  id: string;
  userId: string;
  createdAt: Date;
  updatedAt: Date;
  reactions: CommentReactionData[];
  metadata: CommentMeta;
} & ({ deletedAt: Date; body: undefined } | { deletedAt?: never; body: unknown });

export type ThreadData = {
  type: 'thread';
  id: string;
  createdAt: Date;
  updatedAt: Date;
  comments: CommentData[];
  resolved: boolean;
  resolvedUpdatedAt?: Date;
  resolvedBy?: string;
  metadata: ThreadMeta;
  deletedAt?: Date;
};

/** Threads on one page at most; reaction-only threads count (F22). */
export const MAX_THREADS_PER_PAGE = 1000;
/** Comments in one thread at most (soft-deleted ones count: they stay in the thread). */
export const MAX_COMMENTS_PER_THREAD = 200;
/** The `threads` map of a page at most, encoded (F22): a write past it answers `comments_full`. */
export const MAX_THREADS_MAP_BYTES = 1_048_576;
/** A comment body at most: its JSON in bytes and its text in characters (F22). */
export const MAX_COMMENT_BODY_BYTES = 16_384;
export const MAX_COMMENT_CHARS = 10_000;
/** A text thread's quote at most (characters). */
export const MAX_QUOTE_CHARS = 300;
