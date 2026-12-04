// What the store keeps (F14): the newest 7 nights, the newest night of each of the 4 newest ISO weeks and
// of each of the 6 newest calendar months (UTC). A `gece-*` set outside that is deleted; a `parca-*` set
// that no remaining night names is deleted after a 48 h grace (a running night's parts have no manifest
// yet); an asset of a parca set that no remaining night names (a part compaction replaced) likewise.
//
// The grace counts from the upload time the tool wrote into the set's name: a `parca-<date>` set was
// uploaded by the end of that UTC day at the latest. The store's own creation time is never used (a GitHub
// release's `created_at` is the target commit's date; P9-R82).
//
// Pacing (P9-R81): one run deletes at most 10 sets and 50 assets, oldest gece sets first; the rest wait for
// later runs. A set or asset goes only once no night left in the store after tonight names it.
//
// Safety (P9-R82): no kept night may ever become unrestorable, and a listing can be wrong (a release shifted
// between pages, a partial answer). So before any delete:
// - every night the previous run recorded (`store_nights`) that retention still keeps must be listed, and
//   every night a direct lookup finds must be listed too;
// - every part every kept night names must be in the listing;
// otherwise nothing is deleted (`prune_listing_incomplete`). A missing night retention would drop anyway
// (an owner prune, a run that crashed after pruning) is not a problem and trips nothing. A night whose
// manifest cannot be read hides its parts (`prune_manifest_unreadable`), and a planned delete that a
// remaining night still names is refused (`prune_still_referenced`). None of the 7 newest `gece-*` sets is
// ever deleted. Each plan names the nights to record for the next run (`nights`).
//
// Pinned nights (P9-R86): a restore records the night it restores as `geri-yukleme/<night>.acik` when it starts
// and deletes the record when it is done. A pinned night is kept whatever its age, with every part it names, so
// a restore that takes days never loses its night to the paced prune.
//
// Forgotten nights (P9-R84, `ernation-backup forget-night`): a night the owner deleted by hand is recorded
// as `unutulan/<night>.unutuldu` and is no longer expected; the record is deleted once the newest night's
// own record no longer names the night.
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { manifestAssets, manifestSchema, type Asset, type Manifest } from '@ernation/shared/backup';
import type { BackupStore, SetInfo } from './store/types';

export const KEEP_NEWEST = 7;
export const KEEP_WEEKS = 4;
export const KEEP_MONTHS = 6;
export const PARCA_GRACE_MS = 48 * 3_600_000;
/** Per run: more wait for the next run. */
export const MAX_SET_DELETES = 10;
export const MAX_ASSET_DELETES = 50;
export const MANIFEST = 'manifest.json.gz';
/** The set holding the records of forgotten nights (P9-R84), `<night>.unutuldu` each. */
export const FORGOTTEN_SET = 'unutulan';
export const FORGOTTEN_SUFFIX = '.unutuldu';
/** The set holding the pins of open restores (P9-R86), `<night>.acik` each. */
export const PIN_SET = 'geri-yukleme';
export const PIN_SUFFIX = '.acik';

/** The nights an open restore pins (the listing's `geri-yukleme/<night>.acik` records). */
export function pinnedNights(sets: SetInfo[]): string[] {
  return (sets.find((s) => s.name === PIN_SET)?.assets ?? [])
    .map((a) => a.name)
    .filter((n) => n.endsWith(PIN_SUFFIX) && nightOrder(n.slice(0, -PIN_SUFFIX.length)) !== null)
    .map((n) => n.slice(0, -PIN_SUFFIX.length))
    .sort();
}
const DAY_MS = 86_400_000;

export type PruneRefusal = 'prune_listing_incomplete' | 'prune_manifest_unreadable' | 'prune_still_referenced';
export type PrunePlan = {
  deleteSets: string[];
  deleteAssets: { set: string; name: string }[];
  refused: PruneRefusal | null;
  /** The nights to record as `store_nights`: those left after the deletes, plus kept nights the listing missed. */
  nights: string[];
};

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
 * Tonight's share of the sets (gece first, oldest first, then parca) and assets to delete, or a refusal
 * with nothing to delete. `manifests`: the readable manifests of the listed nights. `previous`: the newest
 * readable night (whose `store_nights` say what to expect), null for none (a first night, a local copy).
 * `unlisted`: nights a direct lookup found that the listing does not show.
 */
export function prunePlan(sets: SetInfo[], manifests: Manifest[], now: number, previous: Manifest | null, opts: { unlisted?: string[] } = {}): PrunePlan {
  const records = (sets.find((s) => s.name === FORGOTTEN_SET)?.assets ?? []).map((a) => a.name).filter((n) => n.endsWith(FORGOTTEN_SUFFIX));
  const forgotten = new Set(records.map((n) => n.slice(0, -FORGOTTEN_SUFFIX.length)));
  const listing = new Map(sets.map((s) => [s.name, new Set(s.assets.map((a) => a.name))]));
  const byId = new Map(manifests.map((m) => [m.id, m]));
  const geceSets = sets
    .map((s) => ({ s, order: nightOrder(s.name) }))
    .filter((n): n is { s: SetInfo; order: [string, number] } => n.order !== null)
    .sort((a, b) => compare(b.order[0], a.order[0]) || b.order[1] - a.order[1]);
  const nightNames = geceSets.filter((n) => n.s.assets.some((a) => a.name === MANIFEST)).map((n) => n.s.name);
  const listed = nightNames.map((n) => byId.get(n)).filter((m): m is Manifest => m !== undefined);
  const unlisted = (opts.unlisted ?? []).filter((n) => !nightNames.includes(n));
  const recorded = previous ? [...previous.store_nights, previous.id] : [];
  const expected = recorded.filter((n) => !forgotten.has(n));
  const missing = [...new Set([...expected.filter((n) => !nightNames.includes(n)), ...unlisted])];
  // A missing night's creation time is unknown: the end of its day (later is safer: kept more often).
  const kept = keptManifests([...listed, ...missing.map((id) => ({ id, created_at: nightTimeUpper(id) }))], now);
  // An open restore's night stays, whatever its age (P9-R86).
  for (const night of pinnedNights(sets)) kept.add(night);
  const missingKept = missing.filter((n) => kept.has(n) || unlisted.includes(n));
  const carried = [...new Set([...nightNames, ...missingKept])].sort(compare);
  const refuse = (refused: PruneRefusal): PrunePlan => ({ deleteSets: [], deleteAssets: [], refused, nights: carried });

  if (listed.length < nightNames.length) return refuse('prune_manifest_unreadable');
  if (missingKept.length > 0) return refuse('prune_listing_incomplete');
  for (const m of listed) {
    if (!kept.has(m.id)) continue;
    for (const a of [...manifestAssets(m), { set: m.id, name: MANIFEST }]) if (!listing.get(a.set)?.has(a.name)) return refuse('prune_listing_incomplete');
  }

  const protectedNights = new Set(geceSets.slice(0, KEEP_NEWEST).map((n) => n.s.name));
  const deleteGece = geceSets
    .filter((n) => !kept.has(n.s.name) && !protectedNights.has(n.s.name))
    .map((n) => n.s.name)
    .reverse()
    .slice(0, MAX_SET_DELETES);
  const dropped = new Set(deleteGece);
  // What the nights still in the store after tonight name, set by set (a dropped night not deleted
  // tonight still holds on to its parts).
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
    const uploaded = parcaUploadedBy(s.name);
    if (uploaded === null || now - uploaded <= PARCA_GRACE_MS) continue;
    const names = named.get(s.name);
    if (!names) {
      if (deleteGece.length + deleteParca.length < MAX_SET_DELETES) deleteParca.push(s.name);
    } else {
      for (const a of s.assets) if (!names.has(a.name) && deleteAssets.length < MAX_ASSET_DELETES) deleteAssets.push({ set: s.name, name: a.name });
    }
  }
  // A forgotten night's record goes once the newest night's own record no longer names it.
  for (const r of records) {
    const night = r.slice(0, -FORGOTTEN_SUFFIX.length);
    if (!recorded.includes(night) && deleteAssets.length < MAX_ASSET_DELETES) deleteAssets.push({ set: FORGOTTEN_SET, name: r });
  }
  const deleteSets = [...deleteGece, ...deleteParca];
  // The last check before anything is deleted: no night left after tonight names a set or asset going.
  const going = new Set(deleteSets);
  if (deleteSets.some((set) => named.has(set)) || deleteAssets.some((a) => going.has(a.set) || named.get(a.set)?.has(a.name))) return refuse('prune_still_referenced');
  return { deleteSets, deleteAssets, refused: null, nights: carried.filter((n) => !dropped.has(n)) };
}

/** Every stored object a manifest names: its parts (`manifestAssets`) and its own manifest file. */
export function namedAssets(m: Manifest): Pick<Asset, 'set' | 'name'>[] {
  return [{ set: m.id, name: MANIFEST }, ...manifestAssets(m)];
}

/** The latest a `parca-<date>[-n]` set can have been uploaded: the end of that UTC day. Null: no date. */
export function parcaUploadedBy(name: string): number | null {
  const date = /^parca-(\d{4}-\d{2}-\d{2})(?:-\d+)?$/.exec(name)?.[1];
  return date === undefined ? null : Date.parse(`${date}T00:00:00Z`) + DAY_MS;
}

/** A night's creation time when only its name is known: the end of its UTC day (plus its number). */
function nightTimeUpper(name: string): number {
  const o = nightOrder(name);
  return o ? Date.parse(`${o[0]}T00:00:00Z`) + DAY_MS - 1_000 + o[1] : 0;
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
