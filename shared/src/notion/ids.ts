// Ids and links as Notion clients and the AI skill write them (Plan 7 Task 2). parseRef only
// parses: the Worker's one resolver (`resolveIds` + `addressesStmt`) turns them into pages and
// databases the caller can see (P7-R14/F7).
import { UUID_PART } from './util';

export type ParsedRef = { kind: 'id'; id: string } | { kind: 'unique'; ref: string };

const HEX32 = '[0-9a-f]{32}';
const DASHED = UUID_PART;
const UUID = new RegExp(`^(?:${HEX32}|${DASHED})$`, 'i');
const COLLECTION = new RegExp(`^collection://(${HEX32}|${DASHED})$`, 'i');
/** notion.so and <workspace>.notion.site page links: the id ends the last path segment (`Title-<32 hex>`). */
const NOTION_LINK = new RegExp(`^https://(?:www\\.)?notion\\.so/(?:[^?#]*[/-])?(${HEX32})(?:[?#].*)?$|^https://[a-z0-9-]+\\.notion\\.site/(?:[^?#]*[/-])?(${HEX32})(?:[?#].*)?$`, 'i');
/** A notion.so peek link's page (`…/<database>?v=<view>&p=<page>`): the page, not the database the path names. */
const PEEK = new RegExp(`[?&]p=(${HEX32})(?:[&#]|$)`, 'i');
/** An ErNation page link of any origin. */
const PAGE_LINK = new RegExp(`^https?://[^/?#\\s]+/p/(${DASHED})/?(?:[?#].*)?$`, 'i');
/** `PREFIX-n`, as worker/src/databases/address.ts reads a row address (any-case prefix). */
const UNIQUE = /^([A-Za-z][A-Za-z0-9]{0,9})-(\d{1,15})$/;

/** A UUID's 32 hex digits, lower-case and dashed 8-4-4-4-12. */
function dashed(id: string): string {
  const hex = id.replace(/-/g, '').toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * An id written as a UUID (dashed or not, any version and case), `collection://<uuid>`, a
 * notion.so or notion.site link (a peek link's `p=` page first), or an ErNation `/p/<uuid>` link → `{ kind: 'id', id }` (lower-case,
 * dashed); `PREFIX-n` → `{ kind: 'unique', ref }` (prefix upper-cased, number without leading
 * zeros); anything else → null.
 */
export function parseRef(input: string): ParsedRef | null {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (UUID.test(s)) return { kind: 'id', id: dashed(s) };
  const m = COLLECTION.exec(s) ?? PAGE_LINK.exec(s);
  if (m) return { kind: 'id', id: dashed(m[1]!) };
  const n = NOTION_LINK.exec(s);
  if (n) return { kind: 'id', id: dashed(PEEK.exec(s)?.[1] ?? (n[1] ?? n[2])!) };
  const u = UNIQUE.exec(s);
  if (u) return { kind: 'unique', ref: `${u[1]!.toUpperCase()}-${Number(u[2])}` };
  return null;
}

/** The lower-case dashed id of a UUID written with or without dashes; null for anything else. */
export function uuidOf(v: unknown): string | null {
  return typeof v === 'string' && UUID.test(v) ? dashed(v) : null;
}
