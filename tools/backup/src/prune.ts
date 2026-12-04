// Retention against a real store (the nightly before it dumps, and the owner's `prune`): pick the nights
// from the listing, check the listing with direct lookups, plan (retention.ts `prunePlan`) and delete.
//
// Direct lookups (P9-R82): a listing can miss a night, and a missed night's parts look unnamed. A lookup
// asks the store for one set by name, outside any listing. Looked up: every night from the newest readable
// one (or the last 8 days, whichever reaches further back, at most 62 days) to today, and the night of each
// parca set tonight's plan would delete. A night found that the listing does not show refuses the plan.
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { manifestAssets, type Manifest } from '@ernation/shared/backup';
import { FORGOTTEN_SET, FORGOTTEN_SUFFIX, keptManifests, loadManifests, MANIFEST, nightOrder, prunePlan, type PrunePlan } from './retention';
import type { BackupStore, SetInfo } from './store/types';

const DAY_MS = 86_400_000;
const LOOKBACK_DAYS = 7;
const MAX_LOOKUP_DAYS = 62;

/** The nights of a listing, newest first: what to build on, what to expect, and an unreadable newest one. */
export function chooseNights(sets: SetInfo[], manifests: Manifest[]): { build: Manifest | null; expectFrom: Manifest | null; newestUnreadable: string | null } {
  const byId = new Map(manifests.map((m) => [m.id, m]));
  const nights = sets
    .filter((s) => s.assets.some((a) => a.name === MANIFEST))
    .map((s) => ({ name: s.name, order: nightOrder(s.name) }))
    .filter((n): n is { name: string; order: [string, number] } => n.order !== null)
    .sort((a, b) => (a.order[0] < b.order[0] ? 1 : a.order[0] > b.order[0] ? -1 : b.order[1] - a.order[1]));
  const newest = nights[0];
  if (!newest) return { build: null, expectFrom: null, newestUnreadable: null };
  const readable = nights.map((n) => byId.get(n.name)).find((m): m is Manifest => m !== undefined) ?? null;
  // An unreadable newest night: build a fresh full night (its parts are unknown), but keep expecting the
  // nights the newest readable one recorded.
  if (!byId.has(newest.name)) return { build: null, expectFrom: readable, newestUnreadable: newest.name };
  return { build: readable, expectFrom: readable, newestUnreadable: null };
}

/** Nights that exist (they have a manifest) but that the listing does not show. */
export async function findUnlisted(store: Pick<BackupStore, 'findSet'>, sets: SetInfo[], from: Manifest | null, now: number, parcaSets: string[] = []): Promise<string[]> {
  const listed = new Map(sets.map((s) => [s.name, s]));
  const found = new Set<string>();
  const isNight = (s: SetInfo | null | undefined) => !!s?.assets.some((a) => a.name === MANIFEST);
  const check = async (gece: string) => {
    if (listed.has(gece) || found.has(gece)) return listed.has(gece) || found.has(gece);
    const s = await store.findSet(gece);
    if (isNight(s)) found.add(gece);
    return s !== null;
  };
  const today = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`);
  const fromDay = from ? Date.parse(`${nightOrder(from.id)![0]}T00:00:00Z`) : today;
  const start = Math.max(Math.min(fromDay, today - LOOKBACK_DAYS * DAY_MS), today - MAX_LOOKUP_DAYS * DAY_MS);
  for (let day = start; day <= today; day += DAY_MS) {
    const date = new Date(day).toISOString().slice(0, 10);
    for (let n = 1; ; n++) {
      const tag = n === 1 ? date : `${date}-${n}`;
      const gece = await check(`gece-${tag}`);
      // A night number is taken by its gece or its parca set (nightSetId); stop at the first free one.
      const parca = listed.has(`parca-${tag}`) || (await store.findSet(`parca-${tag}`)) !== null;
      if (!gece && !parca) break;
    }
  }
  for (const p of parcaSets) {
    const tag = /^parca-(.+)$/.exec(p)?.[1];
    if (tag) await check(`gece-${tag}`);
  }
  return [...found].sort();
}

/** The plan for the store: `prunePlan`, then lookups for the nights it cannot see, and again if any is found. */
export async function planStorePrune(store: Pick<BackupStore, 'findSet'>, sets: SetInfo[], manifests: Manifest[], expectFrom: Manifest | null, now: number): Promise<PrunePlan> {
  const first = prunePlan(sets, manifests, now, expectFrom);
  const unlisted = await findUnlisted(
    store,
    sets,
    expectFrom,
    now,
    first.deleteSets.filter((s) => s.startsWith('parca-')),
  );
  return unlisted.length > 0 ? prunePlan(sets, manifests, now, expectFrom, { unlisted }) : first;
}

/** Deletes what a plan names (sets first, then assets); a failed delete is logged and left for later. */
export async function applyPrune(store: BackupStore, plan: PrunePlan, log: (line: string) => void, errorCode: (e: unknown) => string): Promise<void> {
  for (const set of plan.deleteSets) {
    try {
      await store.deleteSet(set);
      log(`budandı: ${set}`);
    } catch (e) {
      log(`budanamadı: ${set} (${errorCode(e)})`);
    }
  }
  for (const a of plan.deleteAssets) {
    try {
      await store.deleteAsset(a.set, a.name);
      log(`budandı: ${a.set}/${a.name}`);
    } catch (e) {
      log(`budanamadı: ${a.set}/${a.name} (${errorCode(e)})`);
    }
  }
}

/** A night id no set in the store has: the listing's names and direct lookups both say free. */
export async function freshNightId(now: number, sets: SetInfo[], store: Pick<BackupStore, 'findSet'>): Promise<string> {
  const date = new Date(now).toISOString().slice(0, 10);
  const taken = new Set(sets.map((s) => s.name));
  for (let n = 1; ; n++) {
    const tag = n === 1 ? date : `${date}-${n}`;
    if (taken.has(`gece-${tag}`) || taken.has(`parca-${tag}`)) continue;
    if ((await store.findSet(`gece-${tag}`)) !== null || (await store.findSet(`parca-${tag}`)) !== null) continue;
    return `gece-${tag}`;
  }
}

/** True when night `a` comes after night `b` (date, then night number). */
function later(a: string, b: string): boolean {
  const x = nightOrder(a);
  const y = nightOrder(b);
  return !!x && !!y && (x[0] > y[0] || (x[0] === y[0] && x[1] > y[1]));
}

export type ForgetResult =
  | { ok: true; night: string }
  | { ok: false; night: string; reason: 'present' | 'not_recorded' }
  | { ok: false; night: string; reason: 'depended'; dependents: string[] };

/**
 * `ernation-backup forget-night` (P9-R84): stops expecting a night the owner deleted by hand, so one lost
 * night does not refuse every prune until it ages out of retention. It writes one record
 * (`unutulan/<night>.unutuldu`) and deletes nothing: the paced prune cleans up what the night alone held.
 * Refused when the night is still in the store, when no record names it, and when a later kept night
 * names parts of its sets (forgetting would not make that night restorable; the lines name them).
 */
export async function forgetNight(store: BackupStore, nightOrDate: string, now: number, tmp: string, log: (line: string) => void): Promise<ForgetResult> {
  const night = nightOrDate.startsWith('gece-') ? nightOrDate : `gece-${nightOrDate}`;
  const tag = night.slice('gece-'.length);
  const sets = await store.listSets();
  if (sets.some((s) => s.name === night) || (await store.findSet(night)) !== null) {
    log(`unutulamadı: ${night} hâlâ depoda (önce depodan silinmeli)`);
    return { ok: false, night, reason: 'present' };
  }
  const { manifests } = await loadManifests(store, sets, join(tmp, 'm'));
  const from = chooseNights(sets, manifests).expectFrom;
  if (!from || ![...from.store_nights, from.id].includes(night)) {
    log(`unutulamadı: ${night} hiçbir kayıtta yok; unutacak bir şey yok`);
    return { ok: false, night, reason: 'not_recorded' };
  }
  const kept = keptManifests(manifests, now);
  const dependents = manifests
    .filter((m) => kept.has(m.id) && later(m.id, night) && manifestAssets(m).some((a) => a.set === night || a.set === `parca-${tag}`))
    .map((m) => m.id)
    .sort();
  if (dependents.length > 0) {
    log(`unutulamadı: ${night}; şu geceler onun parçalarına dayanıyor: ${dependents.join(', ')}`);
    return { ok: false, night, reason: 'depended', dependents };
  }
  await mkdir(tmp, { recursive: true });
  const file = join(tmp, `${night}${FORGOTTEN_SUFFIX}`);
  await writeFile(file, `${JSON.stringify({ night, forgotten_at: now })}\n`);
  try {
    await store.put(FORGOTTEN_SET, `${night}${FORGOTTEN_SUFFIX}`, file);
  } finally {
    await rm(file, { force: true });
  }
  log(`unutuldu: ${night} (kayıt: ${FORGOTTEN_SET}/${night}${FORGOTTEN_SUFFIX}; hiçbir şey silinmedi)`);
  return { ok: true, night };
}
