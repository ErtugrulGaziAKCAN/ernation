import { blocksToMarkdown, blocksToText, MAX_CONTENT_JSON_BYTES, MAX_SEARCH_BODY, normalizeForSearch, type Block } from '@ernation/shared';
import type { RoomClock } from './schedule';

/** D1 caps a value at 2,000,000 bytes; every copied column stays within MAX_CONTENT_JSON_BYTES of UTF-8. */
function fits(s: string): boolean {
  if (s.length > MAX_CONTENT_JSON_BYTES) return false;
  if (s.length * 3 <= MAX_CONTENT_JSON_BYTES) return true; // a UTF-16 unit is at most 3 UTF-8 bytes
  return new TextEncoder().encode(s).byteLength <= MAX_CONTENT_JSON_BYTES;
}

/**
 * The room's D1 copy of a page (spec §4): BlockNote JSON is the source, markdown, plain text and
 * the folded search body are derived from it. One UPDATE; no `changes` row and no `bumpSeq`
 * (spec §17: a content save does not change the tree). Returns `[]` when the page is too large
 * for D1; the caller then keeps the last copy and sets `oversize`.
 */
export function flushStatements(db: D1Database, pageId: string, blocks: Block[], clock: RoomClock): D1PreparedStatement[] {
  const json = JSON.stringify(blocks);
  if (!fits(json)) return [];
  const md = blocksToMarkdown(blocks);
  const text = blocksToText(blocks);
  if (!fits(md) || !fits(text)) return [];
  const search = normalizeForSearch(text).slice(0, MAX_SEARCH_BODY);
  return [
    db.prepare(
      `UPDATE pages SET content_json = ?1, content_md = ?2, content_text = ?3, search_body = ?4,
         edited_at = ?5, edited_by = COALESCE(?6, edited_by)
       WHERE id = ?7`,
    ).bind(json, md, text, search, clock.lastEditAt, clock.lastEditBy, pageId),
  ];
}
