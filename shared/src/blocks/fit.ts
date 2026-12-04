// Whether a page body fits one D1 row (P8-R89): the one rule shared by the room's D1 copy
// (worker/src/rooms/flush.ts), the Notion import's writer (worker/src/import/apply.ts) and the
// migrate CLI's cut (tools/migrate/src/load/plan.ts), so the three never drift.
import { normalizeForSearch } from '../search';
import { blocksToMarkdown } from './markdown';
import { MAX_CONTENT_JSON_BYTES, MAX_SEARCH_BODY } from './spec';
import { blocksToSearchText } from './text';
import type { Block } from './types';

const enc = new TextEncoder();

/**
 * D1 caps a whole row at 2,000,000 bytes: the copied columns together (json, markdown, text,
 * search body, as UTF-8) stay within `max` (MAX_CONTENT_JSON_BYTES), leaving the rest for the row's
 * other fields.
 */
export function rowFits(columns: string[], max: number = MAX_CONTENT_JSON_BYTES): boolean {
  const chars = columns.reduce((n, s) => n + s.length, 0);
  if (chars > max) return false;
  if (chars * 3 <= max) return true; // a UTF-16 unit is at most 3 UTF-8 bytes
  return columns.reduce((n, s) => n + enc.encode(s).byteLength, 0) <= max;
}

/** A page's body columns as D1 stores them: JSON, markdown, search text and the folded search body. */
export type BodyColumns = { cj: string | null; cm: string | null; ct: string | null; sb: string | null };

const EMPTY: BodyColumns = { cj: null, cm: null, ct: null, sb: null };

/**
 * The body columns of `content` (all null for no body), or null when they do not fit one D1 row.
 * `slack`: bytes kept free (the CLI's file addresses, longer than the placeholders it cuts with).
 */
export function bodyColumns(content: Block[] | null, slack = 0): BodyColumns | null {
  if (!content || content.length === 0) return EMPTY;
  const max = MAX_CONTENT_JSON_BYTES - slack;
  const cj = JSON.stringify(content);
  if (cj.length > max) return null;
  const ct = blocksToSearchText(content);
  const cm = blocksToMarkdown(content);
  const sb = normalizeForSearch(ct).slice(0, MAX_SEARCH_BODY);
  return rowFits([cj, cm, ct, sb], max) ? { cj, cm, ct, sb } : null;
}

/** Whether `blocks` fit one D1 row (bodyColumns), with `slack` bytes kept free. */
export function bodyFits(blocks: Block[], slack = 0): boolean {
  return bodyColumns(blocks, slack) !== null;
}

/** True when blocks fit one D1 row as the room's copy writes it. */
export function copyFits(blocks: Block[]): boolean {
  return bodyFits(blocks);
}
