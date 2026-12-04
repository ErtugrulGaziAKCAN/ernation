// The plain manifest of one nightly backup set (`gece-YYYY-MM-DD[-n]/manifest.json.gz`). It names every
// encrypted part a restore needs and the hashes that prove the parts; it never holds a cell value, a page
// title or a file name (those live only inside the age-encrypted parts).
//
// It does hold plaintext SHA-256 values (tables, append parts, files, room states). Anyone who can read
// the store can test a guessed file or a small table against them; the store is a private repo, and
// a keyed hash would close this (Plan 9 review T4-4m, for docs/YEDEK.md).
//
// What the restore check compares (`tables[]`), per kind; NDJSON is one JSON array per row in paging-key
// order, big cells resolved, blobs as {"$b": "<UPPERCASE HEX>"}:
// - full: `rows` and `plain_sha256` of the table's NDJSON (d1/<table>.ndjson).
// - segment: `rows` = live ids, `plain_sha256` = SHA-256 of d1/<table>.ids (`[id, bytes, at]` per line,
//   id order, `bytes` = the row's source bytes); each restored item row is compared with its part's row.
// - append: `rows` = the chain's rows through `appends[].through`; `plain_sha256` = SHA-256 of the
//   concatenated `plain_sha256` hex of the chain's parts, in part order. Re-dump the table through
//   `through`, split it at each part's `first`/`through` and hash each piece's NDJSON.
import { z } from 'zod';

/** One uploaded, age-encrypted object; `sha256` is of the ciphertext. */
export type Asset = { set: string; name: string; bytes: number; sha256: string };
/** One row of a segment part: its id, its `at` and its size in bytes, as the door's `ids` answer named them. */
export type SegmentItem = [id: string, at: number, bytes: number];
export type ManifestTableKind = 'full' | 'append' | 'segment';
/** One part of an append chain: its rows, their first and last paging key, and the SHA-256 of its plain NDJSON. */
export type AppendPart = Asset & { rows: number; first: number; through: number; plain_sha256: string };

export type Manifest = {
  v: 1;
  /** gece-YYYY-MM-DD[-n] */
  id: string;
  created_at: number;
  origin: string;
  /** meta.epoch at the dump (F9) */
  epoch: string;
  schema_version: string;
  /** F13 */
  migrations: { name: string; sha256: string }[];
  /** sets in the store after this run's prune, before its uploads (F14); informational */
  store_sets: number;
  /**
   * The nights (`gece-*` sets with a manifest) the store holds after this run's prune, before its uploads,
   * plus any night retention keeps that the listing missed (P9-R82). The next run expects them: a kept one
   * missing from its listing refuses the prune (`prune_listing_incomplete`).
   */
  store_nights: string[];
  /** tar.gz.age: d1/<table>.ndjson for every full table and d1/<table>.ids for every segment table (F10) */
  d1: Asset;
  tables: { name: string; kind: ManifestTableKind; rows: number; plain_sha256: string }[];
  appends: { table: string; epoch: string; through: number; parts: AppendPart[] }[];
  segments: { table: string; parts: (Asset & { items: SegmentItem[]; total_bytes: number })[] }[];
  files: { id: string; page_id: string; size: number; sha256: string; part: string }[];
  file_parts: (Asset & { total_bytes: number })[];
  rooms: { page_id: string; sha256: string }[] | null;
  rooms_part: Asset | null;
  dangling: { files: string[] };
  /**
   * `staged`: page-less `files` rows (uploads staged through `/v1/file_uploads`, not yet attached; P9-R67).
   * They are counted only: never downloaded, never in `files`; their rows travel in d1/files.ndjson.
   */
  stats: { requests: number; rows: number; seconds: number; first_night: boolean; staged: number };
  /**
   * The night's consistency check (P9-R85; absent on nights before it). The full tables are read one after
   * another, not as one snapshot: a write between two reads can leave a row whose parent the night lacks, or
   * one half of a pair. Such tables are read again once (`rereads`); what still does not hold is recorded
   * here, never failing the night. `orphans`: rows (their paging key as JSON) naming a parent row the night
   * lacks (the restore leaves them out); `pairs`: rows of `table` whose `child` half disagrees.
   */
  consistency?: {
    rereads: string[];
    orphans: { table: string; parent: string; keys: string[] }[];
    pairs: { table: string; child: string; keys: string[] }[];
  };
};

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.number().int().nonnegative();
const name = z.string().min(1);

const asset = z.strictObject({ set: name, name, bytes: count, sha256 });
const segmentItem = z.tuple([name, z.number().int(), count]);

export const manifestSchema: z.ZodType<Manifest> = z.strictObject({
  v: z.literal(1),
  id: z.string().regex(/^gece-\d{4}-\d{2}-\d{2}(-\d+)?$/),
  created_at: z.number().int().nonnegative(),
  origin: z.string().regex(/^https?:\/\/[^/\s]+$/),
  epoch: name,
  schema_version: z.string(),
  migrations: z.array(z.strictObject({ name, sha256 })),
  store_sets: count,
  store_nights: z.array(z.string().regex(/^gece-\d{4}-\d{2}-\d{2}(-\d+)?$/)),
  d1: asset,
  tables: z.array(z.strictObject({ name, kind: z.enum(['full', 'append', 'segment']), rows: count, plain_sha256: sha256 })),
  appends: z.array(
    z.strictObject({
      table: name,
      epoch: name,
      through: z.number().int().nonnegative(),
      parts: z.array(asset.extend({ rows: count, first: z.number().int(), through: z.number().int(), plain_sha256: sha256 }).strict()),
    }),
  ),
  segments: z.array(
    z.strictObject({
      table: name,
      parts: z.array(asset.extend({ items: z.array(segmentItem), total_bytes: count }).strict()),
    }),
  ),
  files: z.array(z.strictObject({ id: name, page_id: z.string(), size: count, sha256, part: name })),
  file_parts: z.array(asset.extend({ total_bytes: count }).strict()),
  rooms: z.array(z.strictObject({ page_id: name, sha256 })).nullable(),
  rooms_part: asset.nullable(),
  dangling: z.strictObject({ files: z.array(name) }),
  stats: z.strictObject({ requests: count, rows: count, seconds: z.number().nonnegative(), first_night: z.boolean(), staged: count }),
  consistency: z
    .strictObject({
      rereads: z.array(name),
      orphans: z.array(z.strictObject({ table: name, parent: name, keys: z.array(z.string()) })),
      pairs: z.array(z.strictObject({ table: name, child: name, keys: z.array(z.string()) })),
    })
    .optional(),
});

/**
 * Every stored part a manifest names, in one place (P9-R82): retention, the watchdog, the mirror, the
 * report's byte count and the restore all list a night's parts through this. A new asset field in
 * `Manifest` must be added here (tools/backup/test/manifest-assets.test.ts fails otherwise). The manifest
 * file itself (`<id>/manifest.json.gz`) is not an Asset and is not included.
 */
export function manifestAssets(m: Manifest): Asset[] {
  return [m.d1, ...m.appends.flatMap((a) => a.parts), ...m.segments.flatMap((s) => s.parts), ...m.file_parts, ...(m.rooms_part ? [m.rooms_part] : [])];
}
