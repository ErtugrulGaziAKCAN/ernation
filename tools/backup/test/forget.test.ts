import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readStoreConfig } from '../src/cli';
import { chooseNights, forgetNight, planStorePrune } from '../src/prune';
import { loadManifests } from '../src/retention';
import { DirStore } from '../src/store/dir';
import { writeNight, type Part } from './helpers/nights';

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));
const at = (date: string) => Date.parse(`${date}T03:47:00Z`);
const NOW = Date.parse('2026-11-26T03:50:00Z');

describe('forget-night (P9-R84)', () => {
  let dir: string;
  let store: DirStore;
  let lines: string[];

  beforeEach(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'forget-'));
    store = new DirStore(join(dir, 'store'));
    lines = [];
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** 16–25 November, each night recording the ones before it; `carry` maps a night to the parts it carries. */
  const seed = async (carry: (tag: string, earlier: Map<string, Part[]>) => Part[] = () => []) => {
    const own = new Map<string, Part[]>();
    const names: string[] = [];
    for (let d = 16; d <= 25; d++) {
      const tag = `2026-11-${d}`;
      const m = await writeNight(store, dir, tag, at(tag), { carried: carry(tag, own), storeNights: [...names] });
      own.set(tag, m.file_parts.filter((p) => p.set === `parca-${tag}`));
      names.push(m.id);
    }
  };
  const plan = async (now = NOW) => {
    const sets = await store.listSets();
    const { manifests } = await loadManifests(store, sets, join(dir, 'm'));
    return planStorePrune(store, sets, manifests, chooseNights(sets, manifests).expectFrom, now);
  };
  const handDelete = (night: string) => rm(join(dir, 'store', night), { recursive: true });
  const listing = async () => (await store.listSets()).map((s) => `${s.name}:${s.assets.map((a) => a.name).join(',')}`);

  it('a hand-deleted kept night blocks pruning until forget-night; forget-night deletes nothing itself and the paced prune cleans up', async () => {
    await seed();
    await handDelete('gece-2026-11-22');
    expect(await plan()).toMatchObject({ refused: 'prune_listing_incomplete', deleteSets: [] });

    const before = await listing();
    const r = await forgetNight(store, '2026-11-22', NOW, join(dir, 'tmp'), (l) => void lines.push(l));
    expect(r).toEqual({ ok: true, night: 'gece-2026-11-22' });
    expect(lines).toEqual(['unutuldu: gece-2026-11-22 (kayıt: unutulan/gece-2026-11-22.unutuldu; hiçbir şey silinmedi)']);
    // Nothing was deleted: the store gained only the record.
    expect(await listing()).toEqual([...before, 'unutulan:gece-2026-11-22.unutuldu'].sort());

    // The next prune is no longer blocked; the forgotten night's parca set goes the paced way.
    const p = await plan();
    expect(p.refused).toBeNull();
    expect(p.nights).not.toContain('gece-2026-11-22');
    expect(p.deleteSets).toContain('parca-2026-11-22');

    // Once the newest night's record no longer names it, the record itself is deleted by the prune.
    await writeNight(store, dir, '2026-11-26', at('2026-11-26'), { storeNights: p.nights });
    const p2 = await plan(NOW + 86_400_000);
    expect(p2.refused).toBeNull();
    expect(p2.deleteAssets).toContainEqual({ set: 'unutulan', name: 'gece-2026-11-22.unutuldu' });
  });

  it('a night a later kept night still depends on is refused, naming the nights that need it', async () => {
    // 23–25 carry the 22nd's files part.
    await seed((tag, own) => (tag > '2026-11-22' ? (own.get('2026-11-22') ?? []) : []));
    await handDelete('gece-2026-11-22');
    const r = await forgetNight(store, 'gece-2026-11-22', NOW, join(dir, 'tmp'), (l) => void lines.push(l));
    expect(r).toEqual({ ok: false, night: 'gece-2026-11-22', reason: 'depended', dependents: ['gece-2026-11-23', 'gece-2026-11-24', 'gece-2026-11-25'] });
    expect(lines).toEqual(['unutulamadı: gece-2026-11-22; şu geceler onun parçalarına dayanıyor: gece-2026-11-23, gece-2026-11-24, gece-2026-11-25']);
    expect(await readdir(join(dir, 'store'))).not.toContain('unutulan');
    expect((await plan()).refused).toBe('prune_listing_incomplete');
  });

  it('a night still in the store, or one no record names, is refused', async () => {
    await seed();
    expect(await forgetNight(store, '2026-11-24', NOW, join(dir, 'tmp'), (l) => void lines.push(l))).toMatchObject({ ok: false, reason: 'present' });
    expect(await forgetNight(store, '2026-10-01', NOW, join(dir, 'tmp'), (l) => void lines.push(l))).toMatchObject({ ok: false, reason: 'not_recorded' });
    expect(lines).toEqual(['unutulamadı: gece-2026-11-24 hâlâ depoda (önce depodan silinmeli)', 'unutulamadı: gece-2026-10-01 hiçbir kayıtta yok; unutacak bir şey yok']);
    expect(await readdir(join(dir, 'store'))).not.toContain('unutulan');
  });

  it('the CLI takes forget-night --store <depo> <tarih | gece-…>', () => {
    expect(readStoreConfig(['forget-night', '--store', 'dir:/tmp/x', '2026-11-22'], {})).toMatchObject({ command: 'forget-night', night: 'gece-2026-11-22' });
    expect(readStoreConfig(['forget-night', '--store', 'dir:/tmp/x', 'gece-2026-11-22-2'], {})).toMatchObject({ night: 'gece-2026-11-22-2' });
    for (const bad of [[], ['22-11-2026'], ['gece-2026-11-22', 'fazla']]) {
      expect(() => readStoreConfig(['forget-night', '--store', 'dir:/tmp/x', ...bad], {})).toThrow(expect.objectContaining({ setting: 'gece' }));
    }
  });
});
