// Block trees (Plan 8 Task 7): `GET /v1/blocks/:id/children?page_size=100`, every page, into every
// block that has children — toggles, columns, tables, list items, callouts, synced originals — except
// sub-pages and databases (walked as their own objects), synced references (their content belongs to
// the original; after the walk, a reference whose original was not extracted gets its own children,
// P8-R66) and blocks the inventory overrides (linked views, embeds; F19/F20).
import { uuidOf } from '@ernation/shared/src/notion/ids';
import { MigrateError } from '../config';
import type { Inventory } from '../inventory';
import type { NotionBlock, NotionBlockTree } from '../notion/types';
import { cursorParam, type Walk } from './walk';

/** The page's (or block's) children as a tree, every level fetched. */
export async function fetchBlockTree(w: Walk, parentId: string, seen = new Set<string>()): Promise<NotionBlockTree[]> {
  const out: NotionBlockTree[] = [];
  const pages = w.client.paginate<NotionBlock>((cursor) => w.client.get(`/v1/blocks/${parentId}/children?page_size=100${cursorParam(cursor)}`));
  for await (const block of pages) {
    // The listing leaves out trashed blocks; one that slips through is not content.
    if (block.in_trash === true || block.archived === true) continue;
    if (seen.has(block.id)) throw new MigrateError('notion_bad_response', 'Notion bir bloğu kendi altında yeniden verdi.');
    seen.add(block.id);
    const children = descends(block, w.inventory.overrides) ? await fetchBlockTree(w, block.id, seen) : [];
    out.push({ ...block, children });
  }
  return out;
}

/** Whether the walk fetches a block's children as part of its page's tree. */
export function descends(block: NotionBlock, overrides: Inventory['overrides']): boolean {
  if (!block.has_children) return false;
  if (block.type === 'child_page' || block.type === 'child_database') return false;
  if (isSyncedReference(block)) return false;
  return overrides[uuidOf(block.id) ?? block.id] === undefined;
}

export function isSyncedReference(block: NotionBlock): boolean {
  if (block.type !== 'synced_block') return false;
  const payload = block.synced_block as { synced_from?: unknown } | undefined;
  return payload?.synced_from !== null && payload?.synced_from !== undefined;
}

/** Sub-pages and databases in a tree, in document order; overridden blocks are not objects to walk. */
export function childObjects(tree: NotionBlockTree[], overrides: Inventory['overrides']): { kind: 'page' | 'database'; id: string }[] {
  const out: { kind: 'page' | 'database'; id: string }[] = [];
  eachBlock(tree, (b) => {
    if (overrides[uuidOf(b.id) ?? b.id] !== undefined) return;
    if (b.type === 'child_page') out.push({ kind: 'page', id: b.id });
    else if (b.type === 'child_database') out.push({ kind: 'database', id: b.id });
  });
  return out;
}

/**
 * Blocks without text a comment can sit on all the same (review 11): media, bookmarks, embeds, link
 * previews, equations and dividers. Containers (column lists, columns), sub-pages and databases (their
 * own page-level read) and structure blocks are not asked.
 */
const COMMENTABLE_WITHOUT_TEXT: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'file', 'pdf', 'bookmark', 'embed', 'link_preview', 'equation', 'divider']);

/** Ids of the blocks a comment can sit on: text, captions and table cells that are not empty (F21), and the blocks without text that hold comments too. */
export function richTextBlockIds(tree: NotionBlockTree[]): string[] {
  const out: string[] = [];
  eachBlock(tree, (b) => {
    if (hasRichText(b) || COMMENTABLE_WITHOUT_TEXT.has(b.type)) out.push(b.id);
  });
  return out;
}

export function hasRichText(block: NotionBlock): boolean {
  const payload = block[block.type] as { rich_text?: unknown; caption?: unknown; cells?: unknown } | undefined;
  if (!payload || typeof payload !== 'object') return false;
  const nonEmpty = (v: unknown) => Array.isArray(v) && v.length > 0;
  if (nonEmpty(payload.rich_text) || nonEmpty(payload.caption)) return true;
  return block.type === 'table_row' && Array.isArray(payload.cells) && payload.cells.some(nonEmpty);
}

export function eachBlock(tree: NotionBlockTree[], fn: (block: NotionBlockTree) => void): void {
  for (const b of tree) {
    fn(b);
    eachBlock(b.children, fn);
  }
}
