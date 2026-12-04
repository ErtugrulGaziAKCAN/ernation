import { blocksToMarkdown, blocksToSearchText, MAX_CONTENT_JSON_BYTES, MAX_SEARCH_BODY, normalizeForSearch, type Block } from '@ernation/shared';
import type { RoomClock } from './schedule';

/**
 * D1 caps a whole row at 2,000,000 bytes: the copied columns together (json, markdown, text,
 * search body, as UTF-8) stay within MAX_CONTENT_JSON_BYTES, leaving the rest for the row's
 * other fields.
 */
export function rowFits(columns: string[]): boolean {
  const chars = columns.reduce((n, s) => n + s.length, 0);
  if (chars > MAX_CONTENT_JSON_BYTES) return false;
  if (chars * 3 <= MAX_CONTENT_JSON_BYTES) return true; // a UTF-16 unit is at most 3 UTF-8 bytes
  const enc = new TextEncoder();
  return columns.reduce((n, s) => n + enc.encode(s).byteLength, 0) <= MAX_CONTENT_JSON_BYTES;
}

/** True when blocks fit one D1 row as the copy writes it (the rule of `flushStatements`). */
export function copyFits(blocks: Block[]): boolean {
  const json = JSON.stringify(blocks);
  if (json.length > MAX_CONTENT_JSON_BYTES) return false;
  const text = blocksToSearchText(blocks);
  return rowFits([json, blocksToMarkdown(blocks), text, normalizeForSearch(text).slice(0, MAX_SEARCH_BODY)]);
}

/**
 * The room's D1 copy of a page (spec §4): BlockNote JSON is the source, markdown, plain text and
 * the folded search body are derived from it. The plain text and the search body leave out
 * page-reference labels (`blocksToSearchText`, F1): a reader who cannot see a referenced page
 * never matches its title, nor reads it in a snippet. One UPDATE; no `changes` row and no `bumpSeq`
 * (spec §17: a content save does not change the tree). Returns `[]` when the row would be too
 * large for D1; the caller then keeps the last copy and sets `oversize`. `run`: the Notion import's
 * copy (PageRoom.importContent) lands only while the page is that open run's (P8-R92 F5).
 */
export function flushStatements(db: D1Database, pageId: string, blocks: Block[], clock: RoomClock, opts: { run?: string } = {}): D1PreparedStatement[] {
  const json = JSON.stringify(blocks);
  if (json.length > MAX_CONTENT_JSON_BYTES) return [];
  const md = blocksToMarkdown(blocks);
  const text = blocksToSearchText(blocks);
  const search = normalizeForSearch(text).slice(0, MAX_SEARCH_BODY);
  if (!rowFits([json, md, text, search])) return [];
  // edited_at never goes back past a later write of the row (a title or icon change);
  // content_edited_at / content_edited_by are the body's own (0012), the conflict check's time.
  return [
    db.prepare(
      `UPDATE pages SET content_json = ?1, content_md = ?2, content_text = ?3, search_body = ?4,
         edited_at = MAX(edited_at, ?5),
         edited_by = CASE WHEN ?5 >= edited_at THEN COALESCE(?6, edited_by) ELSE edited_by END,
         content_edited_at = MAX(COALESCE(content_edited_at, 0), ?5),
         content_edited_by = CASE WHEN ?5 >= COALESCE(content_edited_at, 0) THEN COALESCE(?6, content_edited_by) ELSE content_edited_by END
       WHERE id = ?7${opts.run === undefined ? '' : ` AND import_run = ?8 AND EXISTS (SELECT 1 FROM import_runs WHERE id = ?8 AND state = 'open')`}`,
    ).bind(json, md, text, search, clock.lastEditAt, clock.lastEditBy, pageId, ...(opts.run === undefined ? [] : [opts.run])),
  ];
}
