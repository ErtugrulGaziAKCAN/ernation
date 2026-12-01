// What each database block of the open pages last read (Plan 5 Task 10; blocks/database.tsx
// notes it, the block menu and subpage-sync.ts read it): whether the database is the page's child,
// the reader's level on it, and for a linked block whether its link is this very block's. A block
// not read yet (off screen, still loading) has no entry: nothing is decided from it then.

export type BlockSource = {
  database: string;
  /** The database's parent is the block's page (`in_page` of its read). */
  inPage: boolean;
  /** The reader's level on the database. */
  level: string;
  /** A linked block: its link's host and block are this page and this block (null: no link). */
  ownLink: boolean | null;
};

const sources = new Map<string, BlockSource>();

export function noteBlockSource(blockId: string, s: BlockSource | null): void {
  if (s) sources.set(blockId, s);
  else sources.delete(blockId);
}

export const blockSource = (blockId: string): BlockSource | undefined => sources.get(blockId);
