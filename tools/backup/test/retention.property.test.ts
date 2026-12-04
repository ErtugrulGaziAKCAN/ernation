// A property test of retention against a wrong listing (P9-R82): random night sequences (daily nights with
// gaps and second runs, a changes chain that restarts at 30 parts, files parts carried and compacted,
// crashes mid-prune, after the parts and after d1, owner prunes between nights) where 15 % of listings
// leave out 1–3 random sets and 5 % leave out one asset. After every step, every night retention keeps
// (judged on the real store) must still hold every part it names. Seeded, so a failure replays.
import { manifestAssets, manifestSchema, type Manifest } from '@ernation/shared/backup';
import { describe, expect, it } from 'vitest';
import { CHAIN_MAX_PARTS } from '../src/nightly';
import { applyPrune, chooseNights, freshNightId, planStorePrune } from '../src/prune';
import { keptManifests, MANIFEST, nightOrder } from '../src/retention';
import type { BackupStore, SetInfo } from '../src/store/types';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const SHA = '0'.repeat(64);

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The real store, in memory; `listing` can be told to leave things out. */
class SimStore implements Pick<BackupStore, 'listSets' | 'findSet' | 'deleteSet' | 'deleteAsset'> {
  readonly sets = new Map<string, Map<string, number>>();
  readonly manifests = new Map<string, Manifest>();
  drop: { sets: Set<string>; asset: [string, string] | null } = { sets: new Set(), asset: null };

  info(name: string): SetInfo {
    return { name, created_at: Date.UTC(2026, 0, 1), assets: [...this.sets.get(name)!].map(([n, bytes]) => ({ name: n, bytes })) };
  }
  async listSets(): Promise<SetInfo[]> {
    return [...this.sets.keys()]
      .filter((n) => !this.drop.sets.has(n))
      .map((n) => {
        const s = this.info(n);
        const [ds, da] = this.drop.asset ?? ['', ''];
        return ds === n ? { ...s, assets: s.assets.filter((a) => a.name !== da) } : s;
      });
  }
  async findSet(name: string): Promise<SetInfo | null> {
    return this.sets.has(name) ? this.info(name) : null;
  }
  async deleteSet(name: string): Promise<void> {
    this.sets.delete(name);
    this.manifests.delete(name);
  }
  async deleteAsset(set: string, name: string): Promise<void> {
    this.sets.get(set)?.delete(name);
    if (name === MANIFEST) this.manifests.delete(set);
  }
  put(set: string, name: string, bytes = 10): void {
    if (!this.sets.has(set)) this.sets.set(set, new Map());
    this.sets.get(set)!.set(name, bytes);
  }
  /** The nights a restore could use: gece sets holding a manifest. */
  nights(): Manifest[] {
    return [...this.manifests.values()].filter((m) => this.sets.get(m.id)?.has(MANIFEST));
  }
}

/** One prune as the nightly and the owner run it; `crash` applies only a prefix of the deletes. */
async function prune(store: SimStore, now: number, r: () => number, crash: boolean) {
  const listed = await store.listSets();
  const manifests = listed.filter((s) => s.assets.some((a) => a.name === MANIFEST)).map((s) => store.manifests.get(s.name)).filter((m): m is Manifest => !!m);
  const nights = chooseNights(listed, manifests);
  const plan = await planStorePrune(store, listed, manifests, nights.expectFrom, now);
  if (crash) {
    const n = Math.floor(r() * (plan.deleteSets.length + 1));
    await applyPrune(store as unknown as BackupStore, { ...plan, deleteSets: plan.deleteSets.slice(0, n), deleteAssets: [] }, () => undefined, () => 'x');
  } else await applyPrune(store as unknown as BackupStore, plan, () => undefined, () => 'x');
  return { plan, listed, build: nights.build };
}

/** Writes a night shaped like the nightly's, from `previous`; `crashAt` stops it after its parts or its d1. */
async function writeNight(store: SimStore, now: number, listed: SetInfo[], previous: Manifest | null, nightsToRecord: string[], r: () => number, crashAt: 'parts' | 'd1' | null) {
  const id = await freshNightId(now, listed, store);
  const tag = id.slice(5);
  const parca = `parca-${tag}`;
  const e8 = 'aaaaaaaa';
  // changes chain: one part a night, restarting with a full base at CHAIN_MAX_PARTS (numbers continue).
  const chain = previous?.appends[0]?.parts ?? [];
  const last = chain.length ? Number(/-(\d+)\.ndjson\.gz\.age$/.exec(chain.at(-1)!.name)![1]) : 0;
  const kept = chain.length >= CHAIN_MAX_PARTS ? [] : chain;
  const part = { set: parca, name: `changes-${e8}-${last + 1}.ndjson.gz.age`, bytes: 10, sha256: SHA, rows: 1, first: 1, through: last + 1, plain_sha256: SHA };
  store.put(parca, part.name);
  // files parts: carried, some old ones compacted (their live files move into tonight's part), sometimes new.
  const carried = (previous?.file_parts ?? []).filter((p) => !(now - Date.parse(`${p.set.slice(6, 16)}T00:00:00Z`) > 30 * DAY && r() < 0.3));
  const fileParts = [...carried];
  if (carried.length < (previous?.file_parts.length ?? 0) || r() < 0.5) {
    const name = `files-${tag}-1.tar.age`;
    store.put(parca, name);
    fileParts.push({ set: parca, name, bytes: 10, sha256: SHA, total_bytes: 10 });
  }
  // history: a part every few nights, carried; an old one compacted now and then (its items moved).
  const history = (previous?.segments[0]?.parts ?? []).filter((p) => !(now - Date.parse(`${p.set.slice(6, 16)}T00:00:00Z`) > 30 * DAY && r() < 0.3));
  if (history.length < (previous?.segments[0]?.parts.length ?? 0) || r() < 0.3) {
    const name = `history-${tag}-1.ndjson.gz.age`;
    store.put(parca, name);
    history.push({ set: parca, name, bytes: 10, sha256: SHA, items: [], total_bytes: 10 });
  }
  if (crashAt === 'parts') return;
  store.put(id, 'd1.tar.gz.age');
  if (crashAt === 'd1') return;
  const m = manifestSchema.parse({
    v: 1,
    id,
    created_at: now,
    origin: 'https://ernation.test',
    epoch: 'e',
    schema_version: 's',
    migrations: [],
    store_sets: 0,
    store_nights: nightsToRecord,
    d1: { set: id, name: 'd1.tar.gz.age', bytes: 10, sha256: SHA },
    tables: [],
    appends: [{ table: 'changes', epoch: 'e', through: last + 1, parts: [...kept, part] }],
    segments: [{ table: 'history', parts: history }],
    files: [],
    file_parts: fileParts,
    rooms: null,
    rooms_part: null,
    dangling: { files: [] },
    stats: { requests: 0, rows: 0, seconds: 0, first_night: previous === null, staged: 0 },
  } satisfies Manifest);
  store.put(id, MANIFEST);
  store.manifests.set(id, m);
}

/** The invariant: every night retention keeps (on the real store) holds every part it names. */
function lostParts(store: SimStore, now: number): string[] {
  const nights = store.nights();
  const kept = keptManifests(nights, now);
  const lost: string[] = [];
  for (const m of nights.filter((x) => kept.has(x.id))) {
    for (const a of manifestAssets(m)) if (!store.sets.get(a.set)?.has(a.name)) lost.push(`${m.id} → ${a.set}/${a.name}`);
  }
  return lost;
}

describe('retention property (P9-R82)', () => {
  it('random night sequences with listings that miss sets or assets: a kept night never loses a part', async () => {
    let refusals = 0;
    let deletes = 0;
    let nightsStored = 0;
    const sizes: number[] = [];
    for (let seed = 1; seed <= 30; seed++) {
      const r = rng(seed);
      const store = new SimStore();
      let now = Date.UTC(2026, 0, 1, 3, 47);
      for (let run = 0; run < 300; run++) {
        now += r() < 0.08 ? Math.floor(2 + r() * 4) * DAY : r() < 0.05 ? 2 * HOUR : DAY;
        // The listing for this run.
        const names = [...store.sets.keys()];
        store.drop = { sets: new Set(), asset: null };
        if (names.length > 0 && r() < 0.15) for (let k = 1 + Math.floor(r() * 3); k > 0; k--) store.drop.sets.add(names[Math.floor(r() * names.length)]!);
        if (names.length > 0 && r() < 0.05) {
          const set = names[Math.floor(r() * names.length)]!;
          const assets = [...store.sets.get(set)!.keys()];
          if (assets.length) store.drop.asset = [set, assets[Math.floor(r() * assets.length)]!];
        }
        const crashPrune = r() < 0.08;
        const { plan, listed, build } = await prune(store, now, r, crashPrune);
        if (plan.refused) refusals++;
        deletes += plan.deleteSets.length;
        expect(lostParts(store, now), `seed ${seed} run ${run} after prune`).toEqual([]);
        if (!crashPrune) {
          const roll = r();
          await writeNight(store, now + HOUR, listed, build, plan.nights, r, roll < 0.04 ? 'parts' : roll < 0.07 ? 'd1' : null);
          if (roll >= 0.07) nightsStored++;
        }
        expect(lostParts(store, now + HOUR), `seed ${seed} run ${run} after night`).toEqual([]);
        sizes.push(store.sets.size);
        // An owner prune between nights, on its own listing (complete or not).
        if (r() < 0.1) {
          store.drop = { sets: r() < 0.3 && names.length ? new Set([names[Math.floor(r() * names.length)]!]) : new Set(), asset: null };
          await prune(store, now + 6 * HOUR, r, false);
          expect(lostParts(store, now + 6 * HOUR), `seed ${seed} run ${run} after owner prune`).toEqual([]);
        }
      }
    }
    // The store stays bounded: about 17 kept nights and the parca sets they name (a refused night's deletes
    // wait for the next run).
    expect(Math.max(...sizes)).toBeLessThan(400);
    // The runs did exercise the guards and the deletes.
    expect(nightsStored).toBeGreaterThan(7_000);
    expect(deletes).toBeGreaterThan(2_000);
    expect(refusals).toBeGreaterThan(100);
  });

  it('a correct listing with no crashes is never refused', async () => {
    const r = rng(7);
    const store = new SimStore();
    let now = Date.UTC(2026, 0, 1, 3, 47);
    for (let run = 0; run < 300; run++) {
      now += DAY;
      const { plan, listed, build } = await prune(store, now, r, false);
      expect(plan.refused, `run ${run}`).toBeNull();
      await writeNight(store, now, listed, build, plan.nights, r, null);
      // An owner prune now and then, and a run that dies after its prune: neither trips the guard.
      if (r() < 0.1) expect((await prune(store, now + 6 * HOUR, r, false)).plan.refused).toBeNull();
      if (r() < 0.05) await prune(store, now + 12 * HOUR, r, true);
    }
    expect(store.nights().every((m) => nightOrder(m.id) !== null)).toBe(true);
  });
});
