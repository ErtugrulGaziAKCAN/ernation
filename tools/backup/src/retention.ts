// What the store keeps (F14): the newest 7 nights, the newest night of each of the 4 newest ISO weeks and
// of each of the 6 newest calendar months (UTC). A `gece-*` set outside that is deleted; a `parca-*` set
// that no kept night names is deleted after a 48 h grace (a running night's parts have no manifest yet);
// an asset of a parca set that no kept night names (a part compaction replaced) is deleted the same way.
//
// Guards, so a bug or a bad listing cannot empty the store: none of the 7 newest `gece-*` sets is ever
// deleted; more than 10 sets (or 50 assets) to delete in one run refuses the whole plan; a listing with
// fewer sets than the previous night recorded refuses it; so does a night whose manifest could not be
// read (its parts are unknown).
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { manifestSchema, type Asset, type Manifest } from '@ernation/shared/backup';
import type { BackupStore, SetInfo } from './store/types';

export const KEEP_NEWEST = 7;
export const KEEP_WEEKS = 4;
export const KEEP_MONTHS = 6;
export const PARCA_GRACE_MS = 48 * 3_600_000;
export const MAX_SET_DELETES = 10;
export const MAX_ASSET_DELETES = 50;
export const MANIFEST = 'manifest.json.gz';

export type PruneRefusal = 'prune_limit' | 'prune_store_shrank' | 'prune_manifest_unreadable';
export type PrunePlan = { deleteSets: string[]; deleteAssets: { set: string; name: string }[]; refused: PruneRefusal | null };

/** The ids of the manifests retention keeps. A manifest dated after `now` (a skewed clock) is kept too. */
export function keptManifests(ids: { id: string; created_at: number }[], now: number): Set<string> {
  const newest = [...ids].sort((a, b) => b.created_at - a.created_at || compare(b.id, a.id));
  const kept = new Set(newest.slice(0, KEEP_NEWEST).map((m) => m.id));
  for (const [period, limit] of [[isoWeek, KEEP_WEEKS], [month, KEEP_MONTHS]] as const) {
    const seen = new Set<string>();
    for (const m of newest) {
      const p = period(m.created_at);
      if (seen.has(p)) continue;
      if (seen.size === limit) break;
      seen.add(p);
      kept.add(m.id);
    }
  }
  for (const m of newest) if (m.created_at > now) kept.add(m.id);
  return kept;
}

/**
 * The sets (gece first, oldest first, then parca) and the assets to delete, or a refusal with nothing to
 * delete. `manifests`: the readable manifests of the listed `gece-*` sets. `previous`: the newest night
 * (its `store_sets`), null when there is none to compare with (a local copy).
 */
export function prunePlan(sets: SetInfo[], manifests: Manifest[], now: number, previous: Manifest | null): PrunePlan {
  const refuse = (refused: PruneRefusal): PrunePlan => ({ deleteSets: [], deleteAssets: [], refused });
  if (previous && sets.length < previous.store_sets) return refuse('prune_store_shrank');
  const byId = new Map(manifests.map((m) => [m.id, m]));
  const nights = sets
    .map((s) => ({ s, order: nightOrder(s.name) }))
    .filter((n): n is { s: SetInfo; order: [string, number] } => n.order !== null)
    .sort((a, b) => compare(b.order[0], a.order[0]) || b.order[1] - a.order[1] || b.s.created_at - a.s.created_at);
  if (nights.some((n) => n.s.assets.some((a) => a.name === MANIFEST) && !byId.has(n.s.name))) return refuse('prune_manifest_unreadable');
  const listed = nights.map((n) => byId.get(n.s.name)).filter((m): m is Manifest => m !== undefined);
  const kept = keptManifests(listed, now);
  const protectedNights = new Set(nights.slice(0, KEEP_NEWEST).map((n) => n.s.name));
  const deleteGece = nights
    .filter((n) => !kept.has(n.s.name) && !protectedNights.has(n.s.name))
    .map((n) => n.s.name)
    .reverse();
  const dropped = new Set(deleteGece);
  // What the nights that stay name, set by set.
  const named = new Map<string, Set<string>>();
  for (const m of listed) {
    if (dropped.has(m.id)) continue;
    for (const a of namedAssets(m)) {
      if (!named.has(a.set)) named.set(a.set, new Set());
      named.get(a.set)!.add(a.name);
    }
  }
  const deleteParca: string[] = [];
  const deleteAssets: PrunePlan['deleteAssets'] = [];
  for (const s of [...sets].sort((a, b) => compare(a.name, b.name))) {
    if (!s.name.startsWith('parca-') || now - s.created_at <= PARCA_GRACE_MS) continue;
    const names = named.get(s.name);
    if (!names) deleteParca.push(s.name);
    else for (const a of s.assets) if (!names.has(a.name)) deleteAssets.push({ set: s.name, name: a.name });
  }
  const deleteSets = [...deleteGece, ...deleteParca];
  if (deleteSets.length > MAX_SET_DELETES || deleteAssets.length > MAX_ASSET_DELETES) return refuse('prune_limit');
  return { deleteSets, deleteAssets, refused: null };
}

/** Every asset a manifest names (a restore needs them all), its own manifest file included. */
export function namedAssets(m: Manifest): Pick<Asset, 'set' | 'name'>[] {
  return [
    { set: m.id, name: MANIFEST },
    m.d1,
    ...m.appends.flatMap((a) => a.parts),
    ...m.segments.flatMap((s) => s.parts),
    ...m.file_parts,
    ...(m.rooms_part ? [m.rooms_part] : []),
  ];
}

/**
 * The manifests of the listed `gece-*` sets that have one; `known` ones are not downloaded again. A
 * manifest that cannot be read or parsed is left out and named in `unreadable`.
 */
export async function loadManifests(store: BackupStore, sets: SetInfo[], tmp: string, known: Manifest[] = []): Promise<{ manifests: Manifest[]; unreadable: string[] }> {
  const have = new Map(known.map((m) => [m.id, m]));
  const manifests: Manifest[] = [];
  const unreadable: string[] = [];
  await mkdir(tmp, { recursive: true });
  for (const s of sets) {
    if (nightOrder(s.name) === null || !s.assets.some((a) => a.name === MANIFEST)) continue;
    const cached = have.get(s.name);
    if (cached) {
      manifests.push(cached);
      continue;
    }
    const file = join(tmp, `${s.name}.json.gz`);
    try {
      await store.get(s.name, MANIFEST, file);
      const m = manifestSchema.parse(JSON.parse(gunzipSync(await readFile(file)).toString('utf8')));
      if (m.id !== s.name) throw new Error('manifest_id_mismatch');
      manifests.push(m);
    } catch {
      unreadable.push(s.name);
    } finally {
      await rm(file, { force: true });
    }
  }
  return { manifests, unreadable };
}

/** `gece-<date>[-n]` → [date, n]; anything else null. */
export function nightOrder(name: string): [string, number] | null {
  const m = /^gece-(\d{4}-\d{2}-\d{2})(?:-(\d+))?$/.exec(name);
  return m ? [m[1]!, m[2] ? Number(m[2]) : 1] : null;
}

/** The newest of the given manifests (by set name: date, then night number). */
export function newestManifest(manifests: Manifest[]): Manifest | null {
  let best: Manifest | null = null;
  for (const m of manifests) {
    const a = nightOrder(m.id);
    const b = best ? nightOrder(best.id) : null;
    if (a && (!b || compare(a[0], b[0]) > 0 || (a[0] === b[0] && a[1] > b[1]))) best = m;
  }
  return best;
}

/** The ISO 8601 week of a UTC instant, as `YYYY-Www` (the week's Thursday decides the year). */
export function isoWeek(ms: number): string {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7; // Monday 0 … Sunday 6
  const thursday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3);
  const year = new Date(thursday).getUTCFullYear();
  const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * 86_400_000)) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

function month(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
