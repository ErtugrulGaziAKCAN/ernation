// The plain manifest of one nightly backup set (`gece-YYYY-MM-DD[-n]/manifest.json.gz`). It names every
// encrypted part a restore needs and the hashes that prove the parts; it never holds a cell value, a page
// title or a file name (those live only inside the age-encrypted parts).
import { z } from 'zod';

/** One uploaded, age-encrypted object; `sha256` is of the ciphertext. */
export type Asset = { set: string; name: string; bytes: number; sha256: string };
/** One row of a segment part: its id, its `at` and its size in bytes, as the door's `ids` answer named them. */
export type SegmentItem = [id: string, at: number, bytes: number];
export type ManifestTableKind = 'full' | 'append' | 'segment';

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
  /** sets in the store after this run's prune, before its uploads (F14) */
  store_sets: number;
  /** tar.gz.age: d1/<table>.ndjson for every full table and d1/<table>.ids for every segment table (F10) */
  d1: Asset;
  tables: { name: string; kind: ManifestTableKind; rows: number; plain_sha256: string }[];
  appends: { table: string; epoch: string; through: number; parts: Asset[] }[];
  segments: { table: string; parts: (Asset & { items: SegmentItem[]; total_bytes: number })[] }[];
  files: { id: string; page_id: string; size: number; sha256: string; part: string }[];
  file_parts: (Asset & { total_bytes: number })[];
  rooms: { page_id: string; sha256: string }[] | null;
  rooms_part: Asset | null;
  dangling: { files: string[] };
  stats: { requests: number; rows: number; seconds: number; first_night: boolean };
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
  d1: asset,
  tables: z.array(z.strictObject({ name, kind: z.enum(['full', 'append', 'segment']), rows: count, plain_sha256: sha256 })),
  appends: z.array(z.strictObject({ table: name, epoch: name, through: z.number().int().nonnegative(), parts: z.array(asset) })),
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
  stats: z.strictObject({ requests: count, rows: count, seconds: z.number().nonnegative(), first_night: z.boolean() }),
});
