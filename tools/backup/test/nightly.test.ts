import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { manifestSchema, type Asset, type Manifest } from '@ernation/shared/backup';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { decryptFile, untar, untarGz } from '../src/crypt';
import { nightly, type NightlyContext } from '../src/nightly';
import { DirStore } from '../src/store/dir';
import type { BackupStore } from '../src/store/types';
import { Target } from '../src/target';
import { describeAge, testKeyPair } from './helpers/age';
import { FAKE_KEY, FAKE_ORIGIN, FakeTarget } from './fake-target';

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));
const DAY = 86_400_000;
const NIGHT_1 = Date.UTC(2026, 11, 2, 3, 0);
const MIGRATIONS = { '0001_init.sql': 'CREATE TABLE pages (rid INTEGER PRIMARY KEY);\n', '0002_pages.sql': 'ALTER TABLE pages ADD COLUMN title TEXT;\n' };

/** A DirStore that records every put in order; `hidden` sets are left out of listings (a bad listing). */
class RecordingStore implements BackupStore {
  readonly puts: string[] = [];
  readonly hidden = new Set<string>();
  readonly inner: DirStore;
  constructor(root: string) {
    this.inner = new DirStore(root);
  }
  async listSets() {
    return (await this.inner.listSets()).filter((s) => !this.hidden.has(s.name));
  }
  findSet(set: string) {
    return this.inner.findSet(set);
  }
  async put(set: string, name: string, file: string) {
    this.puts.push(`${set}/${name}`);
    return this.inner.put(set, name, file);
  }
  get(set: string, name: string, toFile: string) {
    return this.inner.get(set, name, toFile);
  }
  deleteSet(set: string) {
    return this.inner.deleteSet(set);
  }
  deleteAsset(set: string, name: string) {
    return this.inner.deleteAsset(set, name);
  }
}

describeAge('nightly', () => {
  let dir: string;
  let fake: FakeTarget;
  let store: RecordingStore;
  let keys: { identity: string; recipient: string };
  let log: string[];
  let markers: string[];
  let sleeps: number[];
  let pageCount: number;

  const marker = (kind: string) => {
    const m = `MARK${kind}${randomBytes(6).toString('hex')}`;
    markers.push(m);
    return m;
  };

  const addPages = (n: number) => {
    for (let i = 0; i < n; i++) {
      pageCount++;
      const id = `page-${String(pageCount).padStart(4, '0')}`;
      fake.db.prepare('INSERT INTO pages (rid, id, title, content_md, edited_at) VALUES (?, ?, ?, ?, ?)').run(pageCount, id, marker('title'), marker('body'), 1_000 + pageCount);
      fake.db.prepare('INSERT INTO changes (page_id, kind, at) VALUES (?, ?, ?)').run(id, 'create', 1_000 + pageCount);
    }
  };
  const addVersion = (id: string, at: number) => {
    const snapshot = Buffer.concat([Buffer.from(marker('snap')), randomBytes(200)]);
    fake.db.prepare('INSERT INTO history (id, page_id, at, snapshot, bytes) VALUES (?, ?, ?, ?, ?)').run(id, 'page-0001', at, snapshot, snapshot.length);
  };
  const addFile = (withBytes = true) => {
    const id = randomUUID();
    const bytes = Buffer.concat([Buffer.from(marker('file')), randomBytes(5_000)]);
    fake.db.prepare('INSERT INTO files (id, page_id, name, mime, size) VALUES (?, ?, ?, ?, ?)').run(id, 'page-0001', `${marker('name')}.png`, 'image/png', bytes.length);
    if (withBytes) fake.files.set(id, bytes);
    return { id, bytes };
  };

  /** `previous` undefined: the nightly picks it from the store, as the CLI runs it. */
  const ctx = (previous: Manifest | null | undefined, now: number, extra: Partial<NightlyContext> = {}): NightlyContext => ({
    target: new Target(FAKE_ORIGIN, FAKE_KEY, fake.fetch, { sleep: async (ms) => void sleeps.push(ms) }),
    store,
    recipients: [keys.recipient],
    previous,
    now,
    tmp: join(dir, 'night'),
    repoDir: join(dir, 'repo'),
    log: (line) => void log.push(line),
    ...extra,
  });

  /** Decrypts one stored asset into a fresh folder and returns the plain file's path. */
  const open = async (asset: Asset): Promise<string> => {
    const out = await mkdtemp(join(dir, 'open-'));
    const plain = join(out, asset.name.replace(/\.age$/, ''));
    await decryptFile(join(dir, 'store', asset.set, asset.name), plain, keys.identity);
    return plain;
  };
  const ndjson = async (asset: Asset): Promise<unknown[][]> =>
    gunzipSync(await readFile(await open(asset)))
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as unknown[]);
  const d1Files = async (asset: Asset): Promise<string> => {
    const out = await mkdtemp(join(dir, 'd1-'));
    await untarGz(await open(asset), out);
    return join(out, 'd1');
  };
  const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
  /** The plain NDJSON bytes of an age + gzip part. */
  const plainOf = async (asset: Asset): Promise<Buffer> => gunzipSync(await readFile(await open(asset)));
  /** Bytes of every stored asset of these sets. */
  const setBytes = async (...sets: string[]) =>
    (await store.listSets()).filter((s) => sets.includes(s.name)).reduce((n, s) => n + s.assets.reduce((a, x) => a + x.bytes, 0), 0);
  const storedManifest = async (id: string): Promise<Manifest> =>
    manifestSchema.parse(JSON.parse(gunzipSync(await readFile(join(dir, 'store', id, 'manifest.json.gz'))).toString('utf8')));

  beforeEach(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'nightly-'));
    keys = await testKeyPair(dir);
    store = new RecordingStore(join(dir, 'store'));
    await mkdir(join(dir, 'repo', 'worker', 'migrations'), { recursive: true });
    for (const [name, sql] of Object.entries(MIGRATIONS)) await writeFile(join(dir, 'repo', 'worker', 'migrations', name), sql);
    fake = new FakeTarget();
    log = [];
    markers = [];
    sleeps = [];
    pageCount = 0;
    addPages(5);
    addVersion('h-001', 10);
    addVersion('h-002', 20);
    addVersion('h-003', 30);
    addFile();
    addFile();
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('a first night stores d1, one changes part, one history part, one files part and the manifest last', async () => {
    const m = await nightly(ctx(null, NIGHT_1));
    const e8 = fake.epoch.slice(0, 8);
    expect(store.puts).toEqual([
      `parca-2026-12-02/changes-${e8}-1.ndjson.gz.age`,
      'parca-2026-12-02/history-2026-12-02-1.ndjson.gz.age',
      'parca-2026-12-02/files-2026-12-02-1.tar.age',
      'gece-2026-12-02/d1.tar.gz.age',
      'gece-2026-12-02/manifest.json.gz',
    ]);
    expect(m.id).toBe('gece-2026-12-02');
    expect(m.stats.first_night).toBe(true);
    expect(m.store_sets).toBe(0);
    const part = m.appends[0]!.parts[0]!;
    expect(m.appends).toEqual([
      { table: 'changes', epoch: fake.epoch, through: 5, parts: [expect.objectContaining({ name: `changes-${e8}-1.ndjson.gz.age`, rows: 5, first: 1, through: 5 })] },
    ]);
    // Each append part carries the hash of its plain NDJSON; the table's hash chains the parts' hashes.
    expect(part.plain_sha256).toBe(sha(await plainOf(part)));
    expect(m.tables.find((t) => t.name === 'changes')).toEqual({ name: 'changes', kind: 'append', rows: 5, plain_sha256: sha(part.plain_sha256) });
    expect(m.segments[0]!.parts[0]!.items.map((i) => i[0])).toEqual(['h-001', 'h-002', 'h-003']);
    expect(m.files).toHaveLength(2);
    expect(m.rooms).toEqual([]);
    expect(m.rooms_part).toBeNull();
    expect(await storedManifest(m.id)).toEqual(m);
    // Each asset's recorded hash is of the stored ciphertext.
    const stored = await readFile(join(dir, 'store', m.d1.set, m.d1.name));
    expect(m.d1.sha256).toBe(createHash('sha256').update(stored).digest('hex'));
    // Task 3's report body: the night's set, the bytes of every asset it names and its file count.
    expect(fake.reports).toEqual([
      { kind: 'nightly', ok: true, started_at: NIGHT_1, finished_at: expect.any(Number), manifest: m.id, bytes: await setBytes(m.id, 'parca-2026-12-02'), files: 2 },
    ]);
    expect((fake.reports[0] as { finished_at: number }).finished_at).toBeGreaterThanOrEqual(NIGHT_1);
    // The run's temporary folder is gone.
    await expect(readdir(join(dir, 'night'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a second night after 3 new pages, 2 new versions and 1 new file uploads only a changes part with the new rows, a history part with 2 items and a files part with 1 file', async () => {
    const first = await nightly(ctx(null, NIGHT_1));
    addPages(3);
    addVersion('h-004', 40);
    addVersion('h-005', 50);
    const added = addFile();
    store.puts.length = 0;

    const m = await nightly(ctx(first, NIGHT_1 + DAY));
    const e8 = fake.epoch.slice(0, 8);
    expect(store.puts).toEqual([
      `parca-2026-12-03/changes-${e8}-2.ndjson.gz.age`,
      'parca-2026-12-03/history-2026-12-03-1.ndjson.gz.age',
      'parca-2026-12-03/files-2026-12-03-1.tar.age',
      'gece-2026-12-03/d1.tar.gz.age',
      'gece-2026-12-03/manifest.json.gz',
    ]);
    expect(m.stats.first_night).toBe(false);
    expect(m.store_sets).toBe(2);
    const chain = m.appends[0]!;
    expect(chain.through).toBe(8);
    expect(chain.parts.map((p) => p.name)).toEqual([`changes-${e8}-1.ndjson.gz.age`, `changes-${e8}-2.ndjson.gz.age`]);
    expect(chain.parts[0]).toEqual(first.appends[0]!.parts[0]);
    expect((await ndjson(chain.parts[1]!)).map((r) => r[0])).toEqual([6, 7, 8]);
    expect(chain.parts[1]).toMatchObject({ rows: 3, first: 6, through: 8, plain_sha256: sha(await plainOf(chain.parts[1]!)) });
    // The table entry covers the whole chain: its rows and the hash of its parts' hashes, in part order.
    expect(m.tables.find((t) => t.name === 'changes')).toEqual({
      name: 'changes',
      kind: 'append',
      rows: 8,
      plain_sha256: sha(chain.parts[0]!.plain_sha256 + chain.parts[1]!.plain_sha256),
    });
    // The report's bytes count the carried parts of older sets too.
    const named = [m.d1, ...chain.parts, ...m.segments.flatMap((x) => x.parts), ...m.file_parts].reduce((n, a) => n + a.bytes, 0);
    const manifestBytes = (await readFile(join(dir, 'store', m.id, 'manifest.json.gz'))).length;
    expect(fake.reports.at(-1)).toMatchObject({ ok: true, manifest: m.id, bytes: named + manifestBytes, files: 3 });

    const history = m.segments[0]!.parts;
    expect(history).toHaveLength(2);
    expect(history[1]!.items).toEqual([
      ['h-004', 40, expect.any(Number)],
      ['h-005', 50, expect.any(Number)],
    ]);
    expect((await ndjson(history[1]!)).map((r) => r[0])).toEqual(['h-004', 'h-005']);

    expect(m.file_parts).toHaveLength(2);
    const newFiles = m.files.filter((f) => f.part === m.file_parts[1]!.name);
    expect(newFiles).toEqual([{ id: added.id, page_id: 'page-0001', size: added.bytes.length, sha256: createHash('sha256').update(added.bytes).digest('hex'), part: 'files-2026-12-03-1.tar.age' }]);
    const untarred = await mkdtemp(join(dir, 'files-'));
    await untar(await open(m.file_parts[1]!), untarred);
    expect(await readdir(untarred)).toEqual([added.id]);
    expect((await readFile(join(untarred, added.id))).equals(added.bytes)).toBe(true);
    expect(m.files).toHaveLength(3);
  });

  it('after the change-log epoch changes, the next night starts a new changes chain with every row and the manifest names the new epoch', async () => {
    const first = await nightly(ctx(null, NIGHT_1));
    fake.epoch = 'bbbbbbbb-2222-4222-8222-222222222222';
    addPages(1);
    const m = await nightly(ctx(first, NIGHT_1 + DAY));
    expect(m.epoch).toBe('bbbbbbbb-2222-4222-8222-222222222222');
    expect(m.appends).toHaveLength(1);
    expect(m.appends[0]!.epoch).toBe('bbbbbbbb-2222-4222-8222-222222222222');
    expect(m.appends[0]!.through).toBe(6);
    expect(m.appends[0]!.parts.map((p) => p.name)).toEqual(['changes-bbbbbbbb-1.ndjson.gz.age']);
    expect((await ndjson(m.appends[0]!.parts[0]!)).map((r) => r[0])).toEqual([1, 2, 3, 4, 5, 6]);
    expect(m.tables.find((t) => t.name === 'changes')).toMatchObject({ rows: 6, plain_sha256: sha(m.appends[0]!.parts[0]!.plain_sha256) });
  });

  it('a night with no new change rows adds no part and keeps the chain total', async () => {
    const first = await nightly(ctx(null, NIGHT_1));
    const m = await nightly(ctx(first, NIGHT_1 + DAY));
    expect(m.appends).toEqual(first.appends);
    expect(m.tables.find((t) => t.name === 'changes')).toEqual(first.tables.find((t) => t.name === 'changes'));
  });

  it('a changes chain past 30 parts restarts with a fresh full base in one part; at 29 it still appends', async () => {
    const first = await nightly(ctx(null, NIGHT_1));
    const e8 = fake.epoch.slice(0, 8);
    const base = first.appends[0]!.parts[0]!;
    /**
     * The first night's manifest with a chain of `n` parts (stand-ins: copies of the first part, stored, so
     * the listing check finds every part the night names; a restart drops them).
     */
    const withChain = async (n: number): Promise<Manifest> => {
      for (let i = 2; i <= n; i++) await copyFile(join(dir, 'store', base.set, base.name), join(dir, 'store', base.set, `changes-${e8}-${i}.ndjson.gz.age`));
      return { ...first, appends: [{ ...first.appends[0]!, parts: Array.from({ length: n }, (_, i) => ({ ...base, name: `changes-${e8}-${i + 1}.ndjson.gz.age` })) }] };
    };
    addPages(3);

    const appended = await nightly(ctx(await withChain(29), NIGHT_1 + DAY));
    expect(appended.appends[0]!.parts).toHaveLength(30);
    expect(appended.appends[0]!.parts.at(-1)).toMatchObject({ name: `changes-${e8}-30.ndjson.gz.age`, rows: 3, first: 6, through: 8 });

    store.puts.length = 0;
    const restarted = await nightly(ctx(await withChain(30), NIGHT_1 + 2 * DAY));
    const chain = restarted.appends[0]!;
    // One part holding every row from the start; its number continues the old chain's, so names stay unique.
    expect(chain.parts).toHaveLength(1);
    expect(chain.parts[0]).toMatchObject({ set: 'parca-2026-12-04', name: `changes-${e8}-31.ndjson.gz.age`, rows: 8, first: 1, through: 8 });
    expect(chain.through).toBe(8);
    expect((await ndjson(chain.parts[0]!)).map((r) => r[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(restarted.tables.find((t) => t.name === 'changes')).toEqual({ name: 'changes', kind: 'append', rows: 8, plain_sha256: sha(chain.parts[0]!.plain_sha256) });
    expect(store.puts).toContain(`parca-2026-12-04/changes-${e8}-31.ndjson.gz.age`);
    expect(log).toContain('changes: zincir yeniden başladı (31. parça), 8 satır');
    // The night after appends to the new chain again.
    addPages(1);
    const next = await nightly(ctx(restarted, NIGHT_1 + 3 * DAY));
    expect(next.appends[0]!.parts.map((p) => p.name)).toEqual([`changes-${e8}-31.ndjson.gz.age`, `changes-${e8}-32.ndjson.gz.age`]);
    expect(next.appends[0]!.parts[1]).toMatchObject({ rows: 1, first: 9, through: 9 });
  });

  it("the night's live history ids are in d1.tar.gz.age as d1/history.ids; an item deleted since an older part is not in them", async () => {
    const first = await nightly(ctx(null, NIGHT_1));
    const firstIds = (await readFile(join(await d1Files(first.d1), 'history.ids'), 'utf8')).split('\n').filter(Boolean);
    expect(firstIds.map((l) => JSON.parse(l)[0])).toEqual(['h-001', 'h-002', 'h-003']);

    fake.db.prepare("DELETE FROM history WHERE id = 'h-002'").run();
    const m = await nightly(ctx(first, NIGHT_1 + DAY));
    const d1 = await d1Files(m.d1);
    const ids = (await readFile(join(d1, 'history.ids'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as [string, number, number]);
    // `bytes` is the row's source bytes (Task 1): text and blobs by length, 8 a number.
    const live = fake.db
      .prepare('SELECT id, length(CAST(id AS BLOB)) + length(CAST(page_id AS BLOB)) + 8 + length(snapshot) + 8 AS bytes, at FROM history ORDER BY id')
      .all() as { id: string; bytes: number; at: number }[];
    expect(ids).toEqual(live.map((r) => [r.id, r.bytes, r.at]));
    expect(ids.map((i) => i[0])).not.toContain('h-002');
    // The dead item stays in its older part (pruned with it); nothing was fetched again.
    expect(m.segments[0]!.parts).toEqual(first.segments[0]!.parts);
    expect(m.tables.find((t) => t.name === 'history')).toMatchObject({ kind: 'segment', rows: 2 });
    // Full tables as NDJSON, segment tables as ids; the append and skip tables are not in d1.
    expect((await readdir(d1)).sort()).toEqual(['files.ndjson', 'history.ids', 'meta.ndjson', 'notes.ndjson', 'page_links.ndjson', 'pages.ndjson']);
  });

  it('a history row rewritten with new bytes and at is fetched again and keyed by id + at', async () => {
    const first = await nightly(ctx(null, NIGHT_1));
    const snapshot = Buffer.from('yeniden yazılmış anlık görüntü');
    fake.db.prepare("UPDATE history SET snapshot = ?, bytes = ?, at = 99 WHERE id = 'h-001'").run(snapshot, snapshot.length);
    const m = await nightly(ctx(first, NIGHT_1 + DAY));
    const parts = m.segments[0]!.parts;
    expect(parts).toHaveLength(2);
    expect(parts[1]!.items).toEqual([['h-001', 99, 'h-001'.length + 'page-0001'.length + 8 + snapshot.length + 8]]);
    const rows = await ndjson(parts[1]!);
    expect(rows).toEqual([['h-001', 'page-0001', 99, { $b: snapshot.toString('hex').toUpperCase() }, snapshot.length]]);
    // The older version stays keyed by its own at.
    expect(parts[0]!.items[0]).toEqual(['h-001', 10, expect.any(Number)]);
  });

  it("the manifest records each migration's name and the sha256 of its file; an unknown migration fails with migration_unknown", async () => {
    // 0003 is only on the fetched `main` (FETCH_HEAD), not in the checkout.
    const upstream = join(dir, 'upstream');
    await mkdir(join(upstream, 'worker', 'migrations'), { recursive: true });
    await writeFile(join(upstream, 'worker', 'migrations', '0003_more.sql'), 'CREATE TABLE more (x);\n');
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' });
    git(upstream, 'init', '-q');
    git(upstream, 'add', '.');
    git(upstream, 'commit', '-q', '-m', 'm');
    git(join(dir, 'repo'), 'init', '-q');
    git(join(dir, 'repo'), 'fetch', '-q', upstream, 'HEAD');
    fake.migrations = ['0001_init.sql', '0002_pages.sql', '0003_more.sql'];

    const m = await nightly(ctx(null, NIGHT_1));
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    expect(m.migrations).toEqual([
      { name: '0001_init.sql', sha256: sha(MIGRATIONS['0001_init.sql']) },
      { name: '0002_pages.sql', sha256: sha(MIGRATIONS['0002_pages.sql']) },
      { name: '0003_more.sql', sha256: sha('CREATE TABLE more (x);\n') },
    ]);

    fake.migrations = [...fake.migrations, '0004_unknown.sql'];
    fake.reports.length = 0;
    await expect(nightly(ctx(m, NIGHT_1 + DAY))).rejects.toMatchObject({ code: 'migration_unknown' });
    expect(fake.reports).toEqual([{ kind: 'nightly', ok: false, started_at: NIGHT_1 + DAY, finished_at: expect.any(Number), code: 'migration_unknown' }]);
    expect((await store.listSets()).map((s) => s.name)).toEqual(['gece-2026-12-02', 'parca-2026-12-02']);
  });

  it('a file purged after the files table was read is listed as dangling and the run succeeds', async () => {
    const purged = addFile(false);
    const m = await nightly(ctx(null, NIGHT_1));
    expect(m.dangling.files).toEqual([purged.id]);
    expect(m.files.map((f) => f.id)).not.toContain(purged.id);
    expect(m.files).toHaveLength(2);
    expect(fake.reports).toEqual([expect.objectContaining({ ok: true, files: 2 })]);
  });

  it('only a 404 file_not_found means purged: a door without the files route fails the run', async () => {
    fake.task2Routes = false;
    await expect(nightly(ctx(null, NIGHT_1))).rejects.toMatchObject({ code: 'not_found' });
    expect(fake.reports).toEqual([expect.objectContaining({ ok: false, code: 'not_found' })]);
    expect((await store.listSets()).filter((s) => s.name.startsWith('gece-'))).toEqual([]);
  });

  it('a lagging room whose state answers 404 file_not_found is skipped; the others are kept', async () => {
    fake.rooms.set('page-0005', { page_id: 'page-0005', since: 1, reason: 'retrying' });
    fake.rooms.set('page-0006', { page_id: 'page-0006', since: 2, reason: 'too_large', state: Buffer.from('durum') });
    const m = await nightly(ctx(null, NIGHT_1));
    expect(m.rooms).toEqual([{ page_id: 'page-0006', sha256: sha('durum') }]);
  });

  it('a target that answers 503 four times fails the run, reports ok false with target_unavailable, and leaves no gece set', async () => {
    fake.failNext = 4;
    await expect(nightly(ctx(null, NIGHT_1))).rejects.toMatchObject({ code: 'target_unavailable' });
    expect(sleeps).toEqual([2_000, 4_000, 8_000]);
    expect(fake.asked.filter((p) => p === '/catalog')).toHaveLength(4);
    expect(fake.reports).toEqual([{ kind: 'nightly', ok: false, started_at: NIGHT_1, finished_at: expect.any(Number), code: 'target_unavailable' }]);
    expect((await store.listSets()).filter((s) => s.name.startsWith('gece-'))).toEqual([]);
    expect(log.at(-1)).toBe('yedek başarısız: target_unavailable');

    // Three 503s are retried through.
    fake.failNext = 3;
    sleeps.length = 0;
    const m = await nightly(ctx(null, NIGHT_1));
    expect(sleeps).toEqual([2_000, 4_000, 8_000]);
    expect(m.id).toBe('gece-2026-12-02');

    // A refusal without a usable code reports `target_refused` (report codes are [a-z_] only).
    const teapot = new Target(FAKE_ORIGIN, FAKE_KEY, async () => new Response('çaydanlık', { status: 418 }));
    await expect(teapot.catalog()).rejects.toMatchObject({ code: 'target_refused' });
  });

  it('a success report that fails after the night is stored fails the run without an ok false report', async () => {
    fake.failReports = 4;
    await expect(nightly(ctx(null, NIGHT_1))).rejects.toMatchObject({ code: 'target_unavailable' });
    expect(fake.reports).toEqual([]);
    expect(await storedManifest('gece-2026-12-02')).toMatchObject({ id: 'gece-2026-12-02' });
    expect(log.at(-1)).toBe('rapor gönderilemedi: target_unavailable');
  });

  it('a catalog without an epoch fails before anything is uploaded', async () => {
    fake.db.prepare("DELETE FROM meta WHERE key = 'epoch'").run();
    await expect(nightly(ctx(null, NIGHT_1))).rejects.toMatchObject({ code: 'catalog_epoch_missing' });
    expect(store.puts).toEqual([]);
  });

  it('large history rows cut the by-id windows; the re-asks bring every wanted item exactly once', async () => {
    fake.db.prepare('DELETE FROM history').run();
    // 20 snapshots of 150 KB (300 KB of hex each: 4 fit a window), one of 700 KB ({$big}, read in pieces),
    // and 1,000 small ones (by-id batches of 500 ids: the second is all small, and its 500-row answer has a
    // non-null next, which the tool must not take as more to ask for).
    const big = new Map<string, Buffer>();
    for (let i = 0; i < 20; i++) big.set(`b-${String(i).padStart(2, '0')}`, randomBytes(150_000));
    big.set('b-99', randomBytes(700_000));
    const insert = fake.db.prepare('INSERT INTO history (id, page_id, at, snapshot, bytes) VALUES (?, ?, ?, ?, ?)');
    for (const [id, snap] of big) insert.run(id, 'page-0001', 7, snap, snap.length);
    for (let i = 0; i < 1000; i++) insert.run(`s-${String(i).padStart(4, '0')}`, 'page-0002', i, Buffer.from([i % 256]), 1);

    const m = await nightly(ctx(null, NIGHT_1));
    const part = m.segments[0]!.parts[0]!;
    const rows = await ndjson(part);
    const ids = rows.map((r) => r[0] as string);
    expect(ids).toHaveLength(1021);
    expect(new Set(ids).size).toBe(1021);
    expect(part.items.map((i) => i[0])).toEqual(ids);
    for (const r of rows.filter((r) => String(r[0]).startsWith('b-'))) expect(r[3]).toEqual({ $b: big.get(r[0] as string)!.toString('hex').toUpperCase() });
    // Windows were cut by bytes (fewer rows than asked, next set) and asked again for the rest.
    const cut = fake.byIdAnswers.filter((a) => a.next !== null && a.rows < a.asked);
    expect(cut.length).toBeGreaterThanOrEqual(3);
    expect(fake.byIdAnswers.some((a) => a.rows === 500 && a.next !== null)).toBe(true);
    expect(fake.pieces.filter(([t]) => t === 'history').length).toBe(Math.ceil(700_000 / 500_000) + 1);
  });

  it('the log never holds a cell value', async () => {
    fake.rooms.set('page-0002', { page_id: 'page-0002', since: 1, reason: 'too_large', state: Buffer.from(marker('room')) });
    const first = await nightly(ctx(null, NIGHT_1));
    addPages(2);
    addVersion('h-009', 90);
    addFile();
    await nightly(ctx(first, NIGHT_1 + DAY));
    fake.failNext = 4;
    await expect(nightly(ctx(first, NIGHT_1 + 2 * DAY))).rejects.toThrow();
    expect(log.length).toBeGreaterThan(10);
    const text = log.join('\n');
    expect(markers.length).toBeGreaterThan(20);
    for (const m of markers) expect(text).not.toContain(m);
    expect(text).not.toContain(FAKE_KEY);
  });

  it('picks the newest readable night from the store; a corrupt newest manifest starts a fresh full night, stores it and alerts', async () => {
    const first = await nightly(ctx(null, NIGHT_1));
    addPages(2);
    const second = await nightly(ctx(undefined, NIGHT_1 + DAY));
    // Picked from the store: the chain continues from the first night.
    expect(second.stats.first_night).toBe(false);
    expect(second.appends[0]!.parts).toHaveLength(2);
    expect(second.store_nights).toEqual([first.id]);

    await writeFile(join(dir, 'store', second.id, 'manifest.json.gz'), 'bozuk');
    addPages(1);
    fake.reports.length = 0;
    const err = await nightly(ctx(undefined, NIGHT_1 + 2 * DAY)).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'previous_manifest_unreadable', manifest: 'gece-2026-12-04' });
    // The night is whole and self-contained: a new chain from the first row, every history item and file again.
    const third = await storedManifest('gece-2026-12-04');
    expect(third.stats.first_night).toBe(true);
    expect(third.appends[0]!.parts).toHaveLength(1);
    expect(third.appends[0]!.parts[0]).toMatchObject({ set: 'parca-2026-12-04', first: 1, through: 8 });
    expect(third.segments[0]!.parts.every((p) => p.set === 'parca-2026-12-04')).toBe(true);
    expect(third.file_parts.every((p) => p.set === 'parca-2026-12-04')).toBe(true);
    expect(log).toContain(`yedek listesi okunamadı: ${second.id}`);
    expect(fake.reports).toEqual([{ kind: 'nightly', ok: false, started_at: NIGHT_1 + 2 * DAY, finished_at: expect.any(Number), code: 'previous_manifest_unreadable' }]);

    // Nights go on: the next one builds on the fresh night (still alerting while the corrupt night stays,
    // since its parts are unknown and retention refuses to delete).
    fake.reports.length = 0;
    const fourth = await nightly(ctx(undefined, NIGHT_1 + 3 * DAY)).catch((e: unknown) => e);
    expect(fourth).toMatchObject({ code: 'prune_manifest_unreadable' });
    expect((await storedManifest('gece-2026-12-05')).appends[0]!.parts.map((p) => p.set)).toEqual(['parca-2026-12-04']);
  });

  it('a night the listing misses is found by a direct lookup: its name is not reused and nothing is deleted', async () => {
    const first = await nightly(ctx(null, NIGHT_1));
    store.hidden.add(first.id);
    store.hidden.add('parca-2026-12-02');
    fake.reports.length = 0;
    // A second run the same day: the listing shows nothing, but gece-2026-12-02 exists.
    const err = await nightly(ctx(undefined, NIGHT_1 + 3_600_000)).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'prune_listing_incomplete', manifest: 'gece-2026-12-02-2' });
    expect(await storedManifest(first.id)).toEqual(first);
    const m = await storedManifest('gece-2026-12-02-2');
    expect(m.store_nights).toEqual([first.id]);
    expect(log).toContain('budama reddedildi: prune_listing_incomplete');
    expect(fake.reports).toEqual([expect.objectContaining({ ok: false, code: 'prune_listing_incomplete' })]);
  });

  it('a staged upload is not downloaded: it is counted in stats.staged and absent from files and file_parts', async () => {
    const staged = addFile();
    fake.db.prepare('UPDATE files SET page_id = NULL WHERE id = ?').run(staged.id);
    const m = await nightly(ctx(null, NIGHT_1));
    expect(fake.asked.filter((p) => p.startsWith('/files/'))).toHaveLength(2);
    expect(fake.asked).not.toContain(`/files/${staged.id}`);
    expect(m.stats.staged).toBe(1);
    expect(m.files.map((f) => f.id)).not.toContain(staged.id);
    expect(m.files).toHaveLength(2);
    expect(m.dangling.files).toEqual([]);
    const untarred = await mkdtemp(join(dir, 'files-'));
    await untar(await open(m.file_parts[0]!), untarred);
    expect(await readdir(untarred)).not.toContain(staged.id);
    expect(m.file_parts[0]!.total_bytes).toBe(m.files.reduce((n, f) => n + f.size, 0));
    // The row itself still travels in d1/files.ndjson (the restore's close drops it).
    const rows = (await readFile(join(await d1Files(m.d1), 'files.ndjson'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown[]);
    expect(rows.find((r) => r[0] === staged.id)).toEqual([staged.id, null, expect.any(String), 'image/png', staged.bytes.length]);
    expect(fake.reports).toEqual([expect.objectContaining({ ok: true, files: 2 })]);

    // Attached the next night: downloaded then, like any new file.
    fake.db.prepare("UPDATE files SET page_id = 'page-0002' WHERE id = ?").run(staged.id);
    const next = await nightly(ctx(m, NIGHT_1 + DAY));
    expect(next.stats.staged).toBe(0);
    expect(next.files.find((f) => f.id === staged.id)).toMatchObject({ page_id: 'page-0002', size: staged.bytes.length });
  });

  it('the nightly logs rows read per full table and no cell value', async () => {
    addPages(2);
    await nightly(ctx(null, NIGHT_1));
    // `<table>: <rows>` for each full table, then the total.
    for (const line of ['meta: 2', 'pages: 7', 'files: 2', 'notes: 0', 'page_links: 0']) expect(log).toContain(line);
    expect(log).toContain('d1: 6 tablo, 11 satır');
    const text = log.join('\n');
    for (const m of markers) expect(text).not.toContain(m);
  });

  it('the manifest validates with manifestSchema and holds no title or file name', async () => {
    const state = Buffer.from(`${marker('room')} oda durumu`);
    fake.rooms.set('page-0003', { page_id: 'page-0003', since: 1, reason: 'unreadable', state });
    fake.rooms.set('page-0004', { page_id: 'page-0004', since: 2, reason: 'retrying', state: Buffer.from('ikinci') });
    const m = await nightly(ctx(null, NIGHT_1));
    const stored = await storedManifest(m.id);
    expect(manifestSchema.safeParse(stored).success).toBe(true);
    expect(stored.rooms).toEqual([
      { page_id: 'page-0003', sha256: createHash('sha256').update(state).digest('hex') },
      { page_id: 'page-0004', sha256: createHash('sha256').update('ikinci').digest('hex') },
    ]);
    expect(stored.rooms_part?.name).toBe('rooms.tar.age');
    const roomsDir = await mkdtemp(join(dir, 'rooms-'));
    await untar(await open(stored.rooms_part!), roomsDir);
    expect((await readFile(join(roomsDir, 'page-0003'))).equals(state)).toBe(true);

    const raw = gunzipSync(await readFile(join(dir, 'store', m.id, 'manifest.json.gz'))).toString('utf8');
    for (const mk of markers) expect(raw).not.toContain(mk);
    expect(raw).not.toMatch(/\.png|title|name"\s*:\s*"MARK/);
    expect(manifestSchema.safeParse({ ...stored, title: 'x' }).success).toBe(false);
    expect(manifestSchema.safeParse({ ...stored, files: [{ ...stored.files[0], name: 'a.png' }] }).success).toBe(false);
  });
});
