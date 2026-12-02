// Linked database views (Plan 8 Task 9, F19): Notion's API cannot read a linked view block, so the
// inventory names it (`overrides[block] = { type: 'linked_view', data_source_id, view? }`) and the
// transform writes ErNation's `database` block `{ databaseId, linkId }` plus a `linked_view` record
// for Task 3's importBatch, within Plan 5's limits.
import { createHash } from 'node:crypto';
import { MAX_LINKED_VIEWS_PER_HOST, MAX_VIEWS, MAX_VIEWS_BYTES, viewsBytes, type FullView } from '@ernation/shared';

/** Task 3's `linked_view` record; `hash` is set by the loader (Task 10's canonical record hash). */
export type LinkedViewRecord = { kind: 'linked_view'; id: string; host: string; block: string; database: string; views: FullView[]; hash: string };

/**
 * The namespace of every name-based id the migration derives (linked views, synced-block copies,
 * comment body blocks). Fixed for good: a re-run must give the same ids, or a resumed or delta load
 * would see new objects.
 */
export const IMPORT_NAMESPACE = '9a3f6c1e-4b7d-4e2a-8c5f-2d1b0e7a6c39';

/** RFC 4122 name-based UUID (version 5, SHA-1), lowercase and dashed. */
export function uuidv5(name: string, namespace = IMPORT_NAMESPACE): string {
  const h = createHash('sha1')
    .update(Buffer.from(namespace.replace(/-/g, ''), 'hex'))
    .update(name, 'utf8')
    .digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** The id of the linked view block `block` on page `host`: uuidv5(host + ':' + block). */
export const linkedViewId = (host: string, block: string): string => uuidv5(`${host}:${block}`);

/** Linked views one page may hold (Plan 5): the transform keeps the first ones in body order. */
export const MAX_LINKED_VIEWS_ON_PAGE = MAX_LINKED_VIEWS_PER_HOST;

/**
 * A linked view's views within one set's limits (Plan 5: ≤ 100 views, ≤ 256 KB of JSON): the first
 * ones in order are kept; `cut` says whether any were left out.
 */
export function fitViewSet(views: FullView[]): { views: FullView[]; cut: boolean } {
  let kept = views.slice(0, MAX_VIEWS);
  while (kept.length > 1 && viewsBytes(kept) > MAX_VIEWS_BYTES) kept = kept.slice(0, -1);
  return { views: kept, cut: kept.length < views.length };
}
