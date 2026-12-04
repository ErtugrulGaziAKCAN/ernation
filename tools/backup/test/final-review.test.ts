// Plan 9 final review fixes (P9-R85, P9-R86, P9-R89), from the reviewer's probes:
// - H1: a purge between two table reads leaves a row whose parent the night lacks; the nightly reads the tables
//   involved again, records what still does not hold, and the restore leaves such rows out instead of answering
//   409 restore_order for ever.
// - H2: a restore open on the target skips the nightly (nothing pruned or reported), and retention keeps the
//   night an open restore pins.
// - M1: an empty room state is not stored.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { check } from '../src/check';
import { nightly } from '../src/nightly';
import { keptManifests, prunePlan } from '../src/retention';
import { restore } from '../src/restore';
import { DirStore } from '../src/store/dir';
import { Target } from '../src/target';
import { describeAge, testKeyPair } from './helpers/age';
import { night as handNight } from './helpers/nights';
import { FAKE_KEY, FAKE_ORIGIN, FakeTarget } from './fake-target';
import { FakeRestoreDoor } from './fake-restore';

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));
const NIGHT = Date.UTC(2026, 11, 2, 3, 0);
const MIGRATIONS = { '0001_init.sql': 'CREATE TABLE pages (rid INTEGER PRIMARY KEY);\n', '0002_pages.sql': 'ALTER TABLE pages ADD COLUMN title TEXT;\n' };
const FAVORITES = 'CREATE TABLE favorites (user_id TEXT NOT NULL, page_id TEXT NOT NULL REFERENCES pages (id) ON DELETE CASCADE, PRIMARY KEY (user_id, page_id)) WITHOUT ROWID';

describeAge('a night is not a snapshot (P9-R85)', () => {
  let dir: string;
  let src: FakeTarget;
  let dst: FakeRestoreDoor;
  let store: DirStore;
  let keys: { identity: string; recipient: string };
  let runDir: string;
  let log: string[];

  const targetOf = (fake: FakeTarget) => new Target(FAKE_ORIGIN, FAKE_KEY, fake.fetch, { sleep: async () => undefined });
  const night = (now = NIGHT) =>
    nightly({ target: targetOf(src), store, recipients: [keys.recipient], now, tmp: join(dir, 'night'), repoDir: join(dir, 'repo'), log: (l) => void log.push(l) });
  const run = (manifestId: string) =>
    restore({ manifestId, store, target: targetOf(dst), identity: keys.identity, runDir, budget: 50_000, resetRooms: false, repoDir: join(dir, 'repo'), log: (l) => void log.push(l) });
  const addPage = (fake: FakeTarget, rid: number, extra = '') =>
    fake.db.prepare(`INSERT INTO pages (rid, id, title, content_md, edited_at${extra ? ', kind' : ''}) VALUES (?, ?, ?, ?, ?${extra ? ', ?' : ''})`).run(...([rid, `page-${rid}`, `Sayfa ${rid}`, 'gövde', 1_000 + rid, ...(extra ? [extra] : [])] as never[]));
  const favorite = (pageRid: number) => src.db.prepare('INSERT INTO favorites (user_id, page_id) VALUES (?, ?)').run('u-1', `page-${pageRid}`);
  /** "Kalıcı olarak sil" of a page while the night runs, right before `pages` is read (its favorites cascade). */
  const purgeBeforePagesRead = (rids: number[]) => {
    const queue = [...rids];
    src.beforeRows = (table, after) => {
      if (table !== 'pages' || after !== null || queue.length === 0) return;
      src.db.prepare('DELETE FROM pages WHERE id = ?').run(`page-${queue.shift()}`);
    };
  };

  /** The second read of favorites meets a page and its favorite created after pages was read again (a persistent orphan). */
  const persistentOrphan = () => {
    favorite(2);
    purgeBeforePagesRead([2]);
    let favoritesReads = 0;
    const purge = src.beforeRows!;
    src.beforeRows = (table, after) => {
      purge(table, after);
      if (table !== 'favorites' || after !== null || ++favoritesReads !== 2) return;
      addPage(src, 9);
      src.db.prepare('INSERT INTO favorites (user_id, page_id) VALUES (?, ?)').run('u-1', 'page-9');
    };
  };
  const ORPHAN = [{ table: 'favorites', parent: 'pages', keys: ['["u-1","page-9"]'] }];

  beforeEach(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'final-review-'));
    keys = await testKeyPair(dir);
    store = new DirStore(join(dir, 'store'));
    runDir = join(dir, 'run');
    await mkdir(runDir, { recursive: true });
    await mkdir(join(dir, 'repo', 'worker', 'migrations'), { recursive: true });
    for (const [name, sql] of Object.entries(MIGRATIONS)) await writeFile(join(dir, 'repo', 'worker', 'migrations', name), sql);
    src = new FakeTarget();
    dst = new FakeRestoreDoor();
    for (const fake of [src, dst]) fake.db.exec(FAVORITES);
    for (let rid = 1; rid <= 4; rid++) addPage(src, rid);
    log = [];
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('the reviewer’s probe: a favorited page purged between the favorites and pages reads → the tables are read again and the night is consistent', async () => {
    favorite(2);
    favorite(3);
    purgeBeforePagesRead([2]);
    const m = await night();
    // Read once more: page-2 and its favorite are both gone from the night.
    expect(m.tables.find((t) => t.name === 'favorites')!.rows).toBe(1);
    expect(m.tables.find((t) => t.name === 'pages')!.rows).toBe(3);
    expect(m.consistency).toEqual({ rereads: ['favorites', 'pages'], orphans: [], pairs: [] });
    // And the night restores.
    const out = await run(m.id);
    expect(out.done).toBe(true);
    expect(out.dropped).toEqual([]);
  });

  it('an orphan that persists after the second read is recorded in the night (not a failure), and the restore leaves the row out and lists it instead of 409 restore_order', async () => {
    persistentOrphan();
    const m = await night();
    expect(m.consistency!.rereads).toEqual(['favorites', 'pages']);
    expect(m.consistency!.orphans).toEqual(ORPHAN);
    expect(src.reports.at(-1)).toMatchObject({ kind: 'nightly', ok: true, manifest: m.id });
    expect(log.join('\n')).not.toContain('page-9');

    const out = await run(m.id);
    expect(out.done).toBe(true);
    expect(out.dropped).toEqual(ORPHAN);
    expect(dst.db.prepare('SELECT COUNT(*) AS n FROM favorites').get()).toEqual({ n: 0 });
    expect(dst.db.prepare('SELECT COUNT(*) AS n FROM pages').get()).toEqual({ n: 3 });
    // The check leaves the dropped row out of its comparison and lists it.
    const reportDir = join(runDir, 'reports', m.id);
    const result = await check({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, tmp: join(dir, 'check'), reportDir, repoDir: join(dir, 'repo') });
    expect(result.diffs).toEqual([]);
    expect(await readFile(join(reportDir, 'report.md'), 'utf8')).toContain('## Bırakılan satırlar');
  });

  it('a resumed restore (budget stop) leaves out the same rows and still lists them', async () => {
    persistentOrphan();
    const m = await night();
    let day = Date.UTC(2026, 11, 3, 12, 0);
    const go = () => restore({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, runDir, budget: 8, resetRooms: false, repoDir: join(dir, 'repo'), now: () => day, log: () => undefined });
    let out = await go();
    for (let i = 0; i < 20 && !out.done; i++) {
      day += 86_400_000;
      out = await go();
    }
    expect(out.done).toBe(true);
    expect(out.dropped).toEqual(ORPHAN);
    expect(dst.db.prepare('SELECT COUNT(*) AS n FROM pages').get()).toEqual({ n: 3 });
  });

  it('a database page created between the databases and pages reads → both are read again (pages.kind vs databases)', async () => {
    for (const fake of [src, dst]) {
      fake.db.exec("ALTER TABLE pages ADD COLUMN kind TEXT NOT NULL DEFAULT 'page'");
      fake.db.exec('CREATE TABLE databases (page_id TEXT PRIMARY KEY)');
    }
    let created = false;
    src.beforeRows = (table, after) => {
      if (table !== 'pages' || after !== null || created) return;
      created = true;
      addPage(src, 9, 'database');
      src.db.prepare('INSERT INTO databases (page_id) VALUES (?)').run('page-9');
    };
    const m = await night();
    expect(m.consistency).toEqual({ rereads: ['databases', 'pages'], orphans: [], pairs: [] });
    expect(m.tables.find((t) => t.name === 'databases')!.rows).toBe(1);
    // The logical reference orders databases after pages in the restore, so its row is kept.
    const out = await run(m.id);
    expect(out.dropped).toEqual([]);
    expect(dst.db.prepare('SELECT page_id FROM databases').all()).toEqual([{ page_id: 'page-9' }]);
  });

  it('an empty room state (a stale lag row) is not stored (P9-R89)', async () => {
    src.rooms.set('page-1', { page_id: 'page-1', since: 1, reason: 'retrying', state: new Uint8Array(0) });
    src.rooms.set('page-2', { page_id: 'page-2', since: 1, reason: 'too_large', state: new Uint8Array([1, 2, 3]) });
    const m = await night();
    expect(m.rooms).toEqual([expect.objectContaining({ page_id: 'page-2' })]);
  });

  describe('an open restore (P9-R86)', () => {
    it('the nightly skips while the target restores: nothing is read, uploaded, pruned or reported', async () => {
      await night(NIGHT - 30 * 86_400_000);
      const before = await store.listSets();
      src.restoring = { manifest: 'gece-2026-11-02' };
      src.asked.length = 0;
      await expect(night()).rejects.toMatchObject({ code: 'restore_open' });
      expect(src.asked).toEqual(['/catalog']);
      expect((await store.listSets()).map((s) => s.name).sort()).toEqual(before.map((s) => s.name).sort());
      expect(src.reports).toHaveLength(1);
      expect(log.join('\n')).toContain('geri yükleme');
    });

    it('a restore pins its night while it runs and unpins it when done', async () => {
      const m = await night();
      const pinned = async () => (await store.listSets()).find((s) => s.name === 'geri-yukleme')?.assets.map((a) => a.name) ?? [];
      let day = Date.UTC(2026, 11, 3, 12, 0);
      const go = () => restore({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, runDir, budget: 8, resetRooms: false, repoDir: join(dir, 'repo'), now: () => day, log: () => undefined });
      let out = await go();
      expect(out.done).toBe(false);
      expect(await pinned()).toEqual([`${m.id}.acik`]);
      for (let i = 0; i < 20 && !out.done; i++) {
        day += 86_400_000;
        out = await go();
      }
      expect(out.done).toBe(true);
      expect(await pinned()).toEqual([]);
    });
  });
});

describe('retention keeps a pinned night (P9-R86, the reviewer’s keptManifests probe)', () => {
  const at = (date: string) => Date.parse(`${date}T03:47:00Z`);
  it('night N (Mon 2026-12-07) and the restore’s days of later nights: N is pruned unpinned, kept with its parts while pinned', () => {
    // N, then 35 more nights while a restore of N runs for weeks (the nightly is skipped against the restoring
    // target, but a nightly against another Worker or an owner prune still runs).
    const days = Array.from({ length: 36 }, (_, i) => new Date(at('2026-12-07') + i * 86_400_000).toISOString().slice(0, 10));
    const all = days.map((d) => handNight(d, at(d)));
    const sets = all.flatMap((n) => n.sets);
    const manifests = all.map((n) => n.manifest!);
    const now = at(days.at(-1)!) + 3_600_000;
    expect(keptManifests(manifests, now).has('gece-2026-12-07')).toBe(false);
    const unpinned = prunePlan(sets, manifests, now, manifests.at(-1)!);
    expect(unpinned.deleteSets).toContain('gece-2026-12-07');
    const pin = { name: 'geri-yukleme', created_at: at('2026-12-08'), assets: [{ name: 'gece-2026-12-07.acik', bytes: 40 }] };
    const pinned = prunePlan([...sets, pin], manifests, now, manifests.at(-1)!);
    expect(pinned.refused).toBeNull();
    expect(pinned.deleteSets).not.toContain('gece-2026-12-07');
    expect(pinned.deleteSets).not.toContain('parca-2026-12-07');
    expect(pinned.deleteSets).not.toContain('geri-yukleme');
    expect(pinned.deleteAssets.some((a) => a.set === 'geri-yukleme' || a.set === 'parca-2026-12-07')).toBe(false);
  });
});
