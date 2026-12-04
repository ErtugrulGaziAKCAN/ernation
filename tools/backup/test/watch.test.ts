import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mirror } from '../src/mirror';
import { loadManifests, prunePlan } from '../src/retention';
import { DirStore } from '../src/store/dir';
import { GitHubReleaseStore } from '../src/store/github';
import type { BackupStore } from '../src/store/types';
import { watch } from '../src/watch';
import { writeNight } from './helpers/nights';
import { FAKE_REPO, FAKE_TOKEN, FakeGitHub } from './fake-github';

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T = Date.UTC(2026, 11, 3, 3, 47);

describe('watch', () => {
  let dir: string;
  let store: DirStore;

  beforeEach(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'watch-'));
    store = new DirStore(join(dir, 'store'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('watch fails when the newest manifest is older than 30 h', async () => {
    expect(await watch(store, T, { deep: false })).toEqual({ ok: false, problems: ['Hiç yedek bulunamadı.'] });
    const first = await writeNight(store, dir, '2026-12-02', T - DAY);
    await writeNight(store, dir, '2026-12-03', T, { carried: first.file_parts });
    expect(await watch(store, T + 29 * HOUR, { deep: false })).toEqual({ ok: true, problems: [] });
    expect(await watch(store, T + 31 * HOUR + 59 * 60_000, { deep: false })).toEqual({ ok: false, problems: ['En yeni yedek 31 saat önce alınmış.'] });
  });

  it('a missing asset is named', async () => {
    const first = await writeNight(store, dir, '2026-12-02', T - DAY);
    const m = await writeNight(store, dir, '2026-12-03', T, { own: ['history-1.ndjson.gz.age', 'files-1.tar.age'], carried: first.file_parts });
    await rm(join(dir, 'store', 'parca-2026-12-02'), { recursive: true });
    await rm(join(dir, 'store', 'parca-2026-12-03', 'history-1.ndjson.gz.age'));
    // A part whose stored size is not the recorded one.
    await writeFile(join(dir, 'store', 'parca-2026-12-03', 'files-1.tar.age'), randomBytes(3));
    const r = await watch(store, T + HOUR, { deep: false });
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual([
      'Eksik parça: parca-2026-12-02/files-1.tar.age',
      'Eksik parça: parca-2026-12-03/history-1.ndjson.gz.age',
      `Boyutu tutmayan parça: parca-2026-12-03/files-1.tar.age (${m.file_parts[2]!.bytes} bayt bekleniyordu, 3 bayt var)`,
    ]);
  });

  it('deep finds a ciphertext whose sha256 differs', async () => {
    const m = await writeNight(store, dir, '2026-12-03', T);
    const p = m.file_parts[0]!;
    const path = join(dir, 'store', p.set, p.name);
    const bytes = await readFile(path);
    bytes[0] = bytes[0]! ^ 0xff;
    await writeFile(path, bytes);
    expect(await watch(store, T + HOUR, { deep: false })).toEqual({ ok: true, problems: [] });
    expect(await watch(store, T + HOUR, { deep: true })).toEqual({ ok: false, problems: [`Bozuk parça: ${p.set}/${p.name}`] });
    // The d1 asset and the manifest itself are checked too.
    await writeFile(join(dir, 'store', m.d1.set, m.d1.name), randomBytes(m.d1.bytes));
    expect((await watch(store, T + HOUR, { deep: true })).problems).toEqual([`Bozuk parça: ${m.d1.set}/${m.d1.name}`, `Bozuk parça: ${p.set}/${p.name}`]);
    await writeFile(join(dir, 'store', m.id, 'manifest.json.gz'), 'bozuk');
    expect(await watch(store, T + HOUR, { deep: false })).toEqual({ ok: false, problems: [`Yedek listesi okunamadı: ${m.id}`] });
  });
});

describe('mirror', () => {
  let dir: string;
  let gh: FakeGitHub;
  let remote: GitHubReleaseStore;
  let local: DirStore;

  beforeEach(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'mirror-'));
    gh = new FakeGitHub();
    remote = new GitHubReleaseStore(FAKE_REPO, FAKE_TOKEN, gh.fetch, { sleep: async () => undefined });
    local = new DirStore(join(dir, 'local'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** What the nightly does to the remote: list, plan, delete. */
  const pruneRemote = async (now: number) => {
    const sets = await remote.listSets();
    const plan = prunePlan(sets, (await loadManifests(remote, sets, join(dir, 'm'))).manifests, now, null);
    expect(plan.refused).toBeNull();
    for (const s of plan.deleteSets) await remote.deleteSet(s);
    for (const a of plan.deleteAssets) await remote.deleteAsset(a.set, a.name);
    return plan;
  };
  const names = async (s: BackupStore) => (await s.listSets()).map((x) => `${x.name}:${x.assets.map((a) => a.name).sort().join(',')}`).sort();

  it('mirror copies kept sets and prunes the local copy the same way', async () => {
    // Real time: the local copy's sets are dated by the folder, so the nights sit around now.
    const base = Date.now();
    const seed = async (from: number, count: number, carried: Awaited<ReturnType<typeof writeNight>>['file_parts']) => {
      for (let i = 0; i < count; i++) {
        const t = from + i * DAY;
        gh.clock = t;
        await writeNight(remote, dir, new Date(t).toISOString().slice(0, 10), t, { carried });
      }
    };
    gh.clock = base - 13 * DAY;
    const first = await writeNight(remote, dir, new Date(base - 13 * DAY).toISOString().slice(0, 10), base - 13 * DAY);
    await seed(base - 12 * DAY, 9, first.file_parts);
    // A parca set left by a killed night: unreferenced, not copied.
    gh.clock = base - HOUR;
    const orphan = `${new Date(base - HOUR).toISOString().slice(0, 10)}-2`;
    await writeNight(remote, dir, orphan, base - HOUR);
    await remote.deleteSet(`gece-${orphan}`);
    const notOrphan = (n: string) => !n.startsWith(`parca-${orphan}`);
    await pruneRemote(base);

    const r1 = await mirror({ from: remote, to: local, now: base, tmp: join(dir, 'tmp') });
    expect(r1.refused).toBeNull();
    expect(await names(local)).toEqual((await names(remote)).filter(notOrphan));
    // Every copied asset is byte-identical (checked against the manifests' hashes while copying).
    const { manifests } = await loadManifests(local, await local.listSets(), join(dir, 'm'));
    expect(manifests.length).toBeGreaterThanOrEqual(7);
    const copied = r1.copied.length;
    expect(copied).toBeGreaterThan(0);

    // A second run copies nothing new.
    expect((await mirror({ from: remote, to: local, now: base, tmp: join(dir, 'tmp') })).copied).toEqual([]);

    // Three more nights; the remote prunes; the mirror catches up and the local copy ends the same.
    await seed(base + DAY, 3, first.file_parts);
    const now2 = base + 5 * DAY;
    const plan = await pruneRemote(now2);
    expect(plan.deleteSets.length).toBeGreaterThan(0);
    const remoteDeletes = gh.events.filter((e) => e.startsWith('delete-')).length;
    const r2 = await mirror({ from: remote, to: local, now: now2, tmp: join(dir, 'tmp') });
    // The mirror never prunes the store: it only reads it.
    expect(gh.events.filter((e) => e.startsWith('delete-')).length).toBe(remoteDeletes);
    expect(r2.refused).toBeNull();
    expect(r2.deleted.sort()).toEqual(plan.deleteSets.filter(notOrphan).sort());
    expect(await names(local)).toEqual((await names(remote)).filter(notOrphan));
  });

  it('the local copy is pruned with the same pacing: at most 10 sets a run, the rest on the next', async () => {
    // The store holds 1–7 November; the local folder still has 1–15 January from older runs (nothing in them
    // needs a parca set). Kept locally: the 7 newest, 15 and 11 January (newest of their weeks and month).
    for (let d = 1; d <= 7; d++) {
      const t = Date.UTC(2026, 10, d, 3, 47);
      gh.clock = t;
      await writeNight(remote, dir, `2026-11-0${d}`, t);
    }
    for (let d = 1; d <= 15; d++) await writeNight(local, dir, `2026-01-${String(d).padStart(2, '0')}`, Date.UTC(2026, 0, d, 3, 47), { own: [] });
    const now = Date.UTC(2026, 10, 7, 9, 0);
    gh.events.length = 0;
    const r1 = await mirror({ from: remote, to: local, now, tmp: join(dir, 'tmp') });
    expect(r1).toMatchObject({ refused: null });
    expect(r1.deleted).toEqual(['01', '02', '03', '04', '05', '06', '07', '08', '09', '10'].map((d) => `gece-2026-01-${d}`));
    const r2 = await mirror({ from: remote, to: local, now, tmp: join(dir, 'tmp') });
    expect(r2.copied).toEqual([]);
    expect(r2.deleted).toEqual(['12', '13', '14'].map((d) => `gece-2026-01-${d}`));
    expect((await mirror({ from: remote, to: local, now, tmp: join(dir, 'tmp') })).deleted).toEqual([]);
    expect((await local.listSets()).filter((x) => x.name.startsWith('gece-2026-01')).map((x) => x.name)).toEqual(['gece-2026-01-11', 'gece-2026-01-15']);
    expect(gh.events.filter((e) => e.startsWith('delete-'))).toEqual([]);
  });

  it('a copied asset whose hash differs from its manifest fails the mirror and leaves no gece set behind', async () => {
    gh.clock = Date.now();
    const m = await writeNight(remote, dir, '2026-12-03', gh.clock);
    const p = m.file_parts[0]!;
    gh.release(p.set)!.assets[0]!.bytes = randomBytes(p.bytes);
    await expect(mirror({ from: remote, to: local, now: gh.clock, tmp: join(dir, 'tmp') })).rejects.toMatchObject({ code: 'mirror_hash_mismatch' });
    expect((await local.listSets()).map((s) => s.name)).not.toContain(m.id);
  });
});
