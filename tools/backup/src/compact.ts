// Compaction: a part (history segment or files tar) older than 30 days that holds mostly dead data is
// re-packed. The nightly fetches its live items and files again from the target (nothing is decrypted)
// into tonight's parts, so the old part stops being named; retention deletes it once no kept night names
// it (retention.ts: a whole parca set, or the single asset inside a set that is still named).
//
// "Referenced bytes" per kind, in the units the part's own numbers use:
// - files: the sizes of the part's files that are still live, against `total_bytes` (the sum of the file
//   sizes packed in it);
// - segment: the `bytes` of the part's items still live tonight (same id, at and bytes), against the sum
//   of its items' `bytes`. A segment part's `total_bytes` is its NDJSON size, where a blob counts twice
//   (hex), so it is not compared: every all-live part would look half dead.
import type { Manifest } from '@ernation/shared/backup';

export const COMPACT_AGE_MS = 30 * 86_400_000;
/** A part is compacted when less than this share of its bytes is still referenced. */
export const COMPACT_LIVE_SHARE = 0.5;

/** Tonight's live data, known after the catalog and the segment ids are read. */
export type LiveItems = {
  /** Live file ids (page-less, staged uploads left out). */
  files: Set<string>;
  /** Per segment table, the live items as `itemKey(id, at, bytes)`. */
  items: Map<string, Set<string>>;
};

export function itemKey(id: string, at: number, bytes: number): string {
  return `${id}\u0000${at}\u0000${bytes}`;
}

/**
 * Names of the parts of `m` to re-pack tonight. Without `live` (the manifest alone), the files the
 * manifest names count as live and every segment item does.
 */
export function compactPlan(m: Manifest, now: number, live?: LiveItems): string[] {
  const old = (set: string) => {
    const date = /^parca-(\d{4}-\d{2}-\d{2})(?:-\d+)?$/.exec(set)?.[1];
    return date !== undefined && now - Date.parse(`${date}T00:00:00Z`) > COMPACT_AGE_MS;
  };
  const names: string[] = [];
  for (const table of m.segments) {
    const liveKeys = live?.items.get(table.table);
    for (const p of table.parts) {
      if (!old(p.set) || !liveKeys) continue;
      const total = p.items.reduce((n, i) => n + i[2], 0);
      const kept = p.items.reduce((n, i) => n + (liveKeys.has(itemKey(i[0], i[1], i[2])) ? i[2] : 0), 0);
      if (total > 0 && kept < total * COMPACT_LIVE_SHARE) names.push(p.name);
    }
  }
  const fileBytes = new Map<string, number>();
  for (const f of m.files) if (!live || live.files.has(f.id)) fileBytes.set(f.part, (fileBytes.get(f.part) ?? 0) + f.size);
  for (const p of m.file_parts) {
    if (!old(p.set) || p.total_bytes === 0) continue;
    if ((fileBytes.get(p.name) ?? 0) < p.total_bytes * COMPACT_LIVE_SHARE) names.push(p.name);
  }
  return names;
}
