import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { rewindEpochSql } from '@ernation/shared/backup';
import { manifestSchema, type Manifest } from '@ernation/shared/backup';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rewindSqlCommand } from '../src/cli';
import { check } from '../src/check';
import { nightly } from '../src/nightly';
import { restore, restoreOrder } from '../src/restore';
import { resetRooms } from '../src/restore';
import { heal } from '../src/heal';
import { crosscheck, type LocalDoor } from '../src/crosscheck';
import { DirStore } from '../src/store/dir';
import { Target, type CatalogTable } from '../src/target';
import { readFile } from 'node:fs/promises';
import { FAKE_KEY, FAKE_ORIGIN, FakeTarget } from './fake-target';
import { FakeRestoreDoor } from './fake-restore';
import { describeAge, testKeyPair } from './helpers/age';

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));
const NIGHT = Date.UTC(2026, 11, 2, 3, 0);
const DAY = 86_400_000;
const MIGRATIONS = { '0001_init.sql': 'CREATE TABLE pages (rid INTEGER PRIMARY KEY);\n', '0002_pages.sql': 'ALTER TABLE pages ADD COLUMN title TEXT;\n' };
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

const table = (name: string, foreign: string[] = []): CatalogTable => ({ name, kind: 'full', columns: ['id'], alias: null, key: ['id'], without_rowid: false, foreign });

describe('restoreOrder', () => {
  it('puts users before notifications, parents before children, ties by name; a cycle keeps catalog order', () => {
    const catalog = { tables: [table('notifications', ['users', 'pages']), table('pages', ['users']), table('users'), table('a_log'), table('teamspaces')] } as never;
    expect(restoreOrder(catalog)).toEqual(['a_log', 'teamspaces', 'users', 'pages', 'notifications']);
    const cyclic = { tables: [table('b', ['c']), table('c', ['b']), table('a')] } as never;
    expect(restoreOrder(cyclic)).toEqual(['a', 'b', 'c']);
  });
});

describe('rewind-sql', () => {
  it('prints one wrangler command whose SQL sets epoch to a fresh UUID and rooms_epoch to a fresh 16-hex value', () => {
    const line = rewindSqlCommand(false);
    expect(line.includes('\n')).toBe(false);
    expect(line).toBe(`npx wrangler d1 execute ernation --remote --command "${rewindEpochSql()}"`);
    expect(rewindSqlCommand(true)).toBe(`npx wrangler d1 execute ernation --remote --env staging --command "${rewindEpochSql()}"`);
    expect(rewindEpochSql()).toContain("randomblob(8)");
    expect(rewindEpochSql()).toContain("'epoch'");
  });
});

describeAge('restore', () => {
  let dir: string;
  let src: FakeTarget;
  let dst: FakeRestoreDoor;
  let store: DirStore;
  let keys: { identity: string; recipient: string };
  let log: string[];
  let pageCount: number;
  let runDir: string;
  let sleeps: number[];

  const targetOf = (fake: FakeTarget) => new Target(FAKE_ORIGIN, FAKE_KEY, fake.fetch, { sleep: async (ms) => void sleeps.push(ms) });
  const addPages = (n: number) => {
    for (let i = 0; i < n; i++) {
      pageCount++;
      const id = `page-${String(pageCount).padStart(4, '0')}`;
      src.db.prepare('INSERT INTO pages (rid, id, title, content_md, edited_at) VALUES (?, ?, ?, ?, ?)').run(pageCount, id, `Başlık ${pageCount} ğüşıöç`, `Gövde ${pageCount}`, 1_000 + pageCount);
      src.db.prepare('INSERT INTO changes (page_id, kind, at) VALUES (?, ?, ?)').run(id, 'create', 1_000 + pageCount);
    }
  };
  const addVersion = (id: string, at: number) => {
    const snapshot = randomBytes(300);
    src.db.prepare('INSERT INTO history (id, page_id, at, snapshot, bytes) VALUES (?, ?, ?, ?, ?)').run(id, 'page-0001', at, snapshot, snapshot.length);
  };
  const addFile = (size = 5_000, staged = false) => {
    const id = randomUUID();
    const bytes = randomBytes(size);
    src.db.prepare('INSERT INTO files (id, page_id, name, mime, size) VALUES (?, ?, ?, ?, ?)').run(id, staged ? null : 'page-0001', 'f.bin', 'application/octet-stream', size);
    src.files.set(id, bytes);
    return { id, bytes };
  };
  const night = (now = NIGHT, repo = join(dir, 'repo')) =>
    nightly({ target: targetOf(src), store, recipients: [keys.recipient], now, tmp: join(dir, 'night'), repoDir: repo, log: () => undefined });
  const run = (manifestId: string, extra: Partial<Parameters<typeof restore>[0]> = {}) =>
    restore({
      manifestId,
      store,
      target: targetOf(dst),
      identity: keys.identity,
      runDir,
      budget: 50_000,
      resetRooms: false,
      repoDir: join(dir, 'repo'),
      log: (l) => void log.push(l),
      ...extra,
    });
  const rows = (fake: FakeTarget, sql: string) => fake.db.prepare(sql).all() as Record<string, unknown>[];

  beforeEach(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'restore-'));
    keys = await testKeyPair(dir);
    store = new DirStore(join(dir, 'store'));
    runDir = join(dir, 'run');
    await mkdir(runDir, { recursive: true });
    await mkdir(join(dir, 'repo', 'worker', 'migrations'), { recursive: true });
    for (const [name, sql] of Object.entries(MIGRATIONS)) await writeFile(join(dir, 'repo', 'worker', 'migrations', name), sql);
    src = new FakeTarget();
    dst = new FakeRestoreDoor();
    log = [];
    sleeps = [];
    pageCount = 0;
    addPages(5);
    addVersion('h-001', 10);
    addVersion('h-002', 20);
    addVersion('h-003', 30);
    addFile();
    addFile(0);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('a restore of the first night puts every table, file and history item into an empty target and check reports zero diffs', async () => {
    const m = await night();
    const out = await run(m.id, { resetRooms: true });
    expect(out.done).toBe(true);
    expect(out.skippedFiles).toEqual([]);
    expect(rows(dst, 'SELECT * FROM pages ORDER BY rid')).toEqual(rows(src, 'SELECT * FROM pages ORDER BY rid'));
    expect(rows(dst, 'SELECT seq, page_id FROM changes ORDER BY seq')).toEqual(rows(src, 'SELECT seq, page_id FROM changes ORDER BY seq'));
    expect(rows(dst, 'SELECT id, hex(snapshot) AS s FROM history ORDER BY id')).toEqual(rows(src, 'SELECT id, hex(snapshot) AS s FROM history ORDER BY id'));
    for (const [id, bytes] of src.files) expect(Buffer.from(dst.files.get(id) ?? []).equals(Buffer.from(bytes)) || bytes.length === 0, id).toBe(true);
    expect(dst.closeCalls).toEqual([true]);
    // The change-log epoch is the target's own, new one.
    expect(dst.epoch).not.toBe(src.epoch);
    expect((await readdir(join(runDir, 'restore')).catch(() => [])).length).toBe(0);
    const report = await check({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, tmp: join(dir, 'check'), reportDir: join(dir, 'reports'), repoDir: join(dir, 'repo') });
    expect(report.diffs).toEqual([]);
    expect(report.warnings).toEqual([]);
    const md = await readFile(join(dir, 'reports', 'report.md'), 'utf8');
    for (const h of ['Özet', 'Farklar', 'Uyarılar', 'Atlanan dosyalar', 'Sonraki göçler']) expect(md).toContain(h);
    expect(md).not.toContain('Başlık');
    expect(JSON.parse(await readFile(join(dir, 'reports', 'report.json'), 'utf8')).diffs).toEqual([]);
  });

  it('a big text cell and a big blob (1.7 MB and 1.8 MB) are restored byte-identical through hex pieces', async () => {
    src.db.prepare('UPDATE pages SET content_md = ? WHERE rid = 1').run('漢字仮名交じり文'.repeat(70_000).slice(0, 566_000));
    const blob = randomBytes(1_800_000);
    src.db.prepare('INSERT INTO notes (body, data) VALUES (?, ?)').run('not', blob);
    const m = await night();
    await run(m.id);
    expect(rows(dst, 'SELECT content_md AS c FROM pages WHERE rid = 1')[0]!.c).toBe(rows(src, 'SELECT content_md AS c FROM pages WHERE rid = 1')[0]!.c);
    expect(Buffer.from(rows(dst, 'SELECT data FROM notes')[0]!.data as Uint8Array).equals(blob)).toBe(true);
    expect(dst.sent.every((s) => JSON.stringify(s.rows).length <= 1_500_000)).toBe(true);
  });

  it('the budget stops (done false) and the next day continues from the ledger without sending a row twice', async () => {
    addPages(40);
    const m = await night();
    let now = Date.UTC(2026, 11, 3, 5, 0);
    const first = await run(m.id, { budget: 30, now: () => now });
    expect(first.done).toBe(false);
    expect(first.rowsWritten).toBeLessThanOrEqual(30);
    expect(log.some((l) => l.includes('Günlük D1 yazma bütçesi doldu'))).toBe(true);
    const sentAfterFirst = dst.sent.length;
    // The same day again: still over budget, nothing is sent.
    const again = await run(m.id, { budget: 30, now: () => now });
    expect(again.done).toBe(false);
    expect(dst.sent.length).toBe(sentAfterFirst);
    let guard = 0;
    for (let out = again; !out.done && guard < 100; guard++) {
      now += DAY;
      out = await run(m.id, { budget: 30, now: () => now });
    }
    expect(guard).toBeLessThan(100);
    const sentIds = dst.sent.filter((s) => s.table === 'pages').flatMap((s) => s.rows.map((r) => r[0]));
    expect(new Set(sentIds).size).toBe(sentIds.length);
    expect(sentIds.length).toBe(45);
    expect(rows(dst, 'SELECT COUNT(*) AS n FROM pages')[0]!.n).toBe(45);
    expect(dst.closeCalls.length).toBe(1);
  });

  it('F3: a restore whose close batch committed but a later step failed is resumable (open answers closed, close runs again, no row is sent twice)', async () => {
    const m = await night();
    dst.failCloseAfterBatch = true;
    await expect(run(m.id, { resetRooms: true })).rejects.toMatchObject({ code: 'target_unavailable' });
    expect(dst.opened).toBe(true);
    expect(dst.closed).toBe(true);
    const sent = dst.sent.length;
    const epochAfterBatch = dst.epoch;
    dst.failCloseAfterBatch = false;
    const out = await run(m.id, { resetRooms: true });
    expect(out.done).toBe(true);
    expect(dst.opened).toBe(false);
    expect(dst.sent.length).toBe(sent);
    expect(dst.epoch).toBe(epochAfterBatch);
    expect(rows(dst, 'SELECT COUNT(*) AS n FROM pages')[0]!.n).toBe(5);
  });

  it('F11: decrypted scratch a killed run left (parts, files, rooms, manifest) is removed when the next run starts; the ledger and d1x stay', async () => {
    addPages(40);
    const m = await night();
    const now = Date.UTC(2026, 11, 3, 5, 0);
    expect((await run(m.id, { budget: 30, now: () => now })).done).toBe(false);
    const work = join(runDir, 'restore', m.id);
    for (const d of ['parts', 'files', 'rooms', 'manifest']) {
      await mkdir(join(work, d), { recursive: true });
      await writeFile(join(work, d, 'stale.plain'), 'plain');
    }
    expect((await run(m.id, { budget: 30, now: () => now })).done).toBe(false);
    for (const d of ['parts', 'files', 'rooms', 'manifest']) expect((await readdir(join(work, d)).catch(() => [] as string[])).includes('stale.plain'), d).toBe(false);
    expect((await readdir(work)).sort()).toEqual(expect.arrayContaining(['d1x', 'restore-ledger.json']));
  });

  it('F7: an open restore refuses another night’s manifest and sends nothing for it', async () => {
    addPages(40);
    const first = await night();
    const second = await night(NIGHT + DAY);
    const now = Date.UTC(2026, 11, 3, 5, 0);
    expect((await run(first.id, { budget: 30, now: () => now })).done).toBe(false);
    const sent = dst.sent.length;
    await expect(run(second.id, { budget: 30, now: () => now + DAY })).rejects.toMatchObject({ code: 'restore_manifest_mismatch' });
    expect(dst.sent.length).toBe(sent);
    expect(dst.manifest).toBe(first.id);
  });

  it('filesMaxBytes restores files in id order until the limit and lists the rest', async () => {
    const a = addFile(4_000);
    const b = addFile(4_000);
    const c = addFile(4_000);
    const m = await night();
    const ids = [...src.files].map(([id]) => id).sort();
    const out = await run(m.id, { filesMaxBytes: 9_000 });
    expect(out.done).toBe(true);
    const sizes = new Map([...src.files].map(([id, v]) => [id, v.length]));
    const expected: string[] = [];
    let total = 0;
    for (const id of ids) {
      if (total + sizes.get(id)! > 9_000) break;
      total += sizes.get(id)!;
      expected.push(id);
    }
    // An empty file has no bytes to put: it is neither in the files map nor skipped while it is within the limit.
    expect([...dst.files.keys()].sort()).toEqual(expected.filter((id) => sizes.get(id)! > 0));
    expect([...out.skippedFiles].sort()).toEqual(ids.filter((id) => !expected.includes(id)));
    expect(out.skippedFiles.length).toBeGreaterThan(0);
    expect([a.id, b.id, c.id].length).toBe(3);
  });

  it('a staged upload is not downloaded and not restored', async () => {
    const staged = addFile(3_000, true);
    const m = await night();
    expect(m.stats.staged).toBe(1);
    await run(m.id);
    expect(dst.files.has(staged.id)).toBe(false);
    expect(dst.putFiles).not.toContain(staged.id);
    expect(rows(dst, 'SELECT COUNT(*) AS n FROM files WHERE page_id IS NULL')[0]!.n).toBe(0);
    const report = await check({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, tmp: join(dir, 'check'), reportDir: join(dir, 'reports'), repoDir: join(dir, 'repo') });
    expect(report.diffs).toEqual([]);
  });

  it('a night holding a table the target does not have (an unclassified table of a later plan) fails loudly with restore_schema_mismatch, never skipped silently (P9-R90)', async () => {
    src.db.exec('CREATE TABLE plan_12_thing (id TEXT PRIMARY KEY, v TEXT); INSERT INTO plan_12_thing VALUES (\'a\', \'b\')');
    const m = await night();
    expect(m.tables.map((t) => t.name)).toContain('plan_12_thing');
    await expect(run(m.id)).rejects.toMatchObject({ code: 'restore_schema_mismatch', message: expect.stringContaining('plan_12_thing') });
  });

  it('a wrong identity fails with age_decrypt_failed before any request', async () => {
    const m = await night();
    const other = await testKeyPair(dir, 'other.txt');
    await expect(run(m.id, { identity: other.identity })).rejects.toMatchObject({ code: 'age_decrypt_failed' });
    expect(dst.asked).toEqual([]);
  });

  it('a manifest naming a migration the checkout lacks fails with restore_schema_mismatch before any request', async () => {
    const m = await night();
    await rm(join(dir, 'repo', 'worker', 'migrations', '0002_pages.sql'));
    await expect(run(m.id)).rejects.toMatchObject({ code: 'restore_schema_mismatch' });
    expect(dst.asked).toEqual([]);
  });

  it('only the changes chain of the manifest’s epoch is restored', async () => {
    const m = await night();
    const edited: Manifest = { ...m, appends: m.appends.map((a) => ({ ...a, epoch: 'older-epoch' })) };
    const file = join(dir, 'manifest.json.gz');
    await writeFile(file, gzipSync(JSON.stringify(manifestSchema.parse(edited))));
    await store.put(m.id, 'manifest.json.gz', file);
    await run(m.id);
    expect(rows(dst, 'SELECT COUNT(*) AS n FROM changes')[0]!.n).toBe(0);
    expect(rows(dst, 'SELECT COUNT(*) AS n FROM pages')[0]!.n).toBe(5);
  });

  it('history items not in the night’s ids are not restored even when their part is kept', async () => {
    const first = await night();
    expect(first.segments[0]!.parts).toHaveLength(1);
    src.db.prepare("DELETE FROM history WHERE id = 'h-003'").run();
    addVersion('h-004', 40);
    const second = await night(NIGHT + DAY);
    // The first night's part (with h-003) is still named by the second.
    expect(second.segments[0]!.parts.map((p) => p.set)).toContain(first.segments[0]!.parts[0]!.set);
    await run(second.id);
    expect(rows(dst, 'SELECT id FROM history ORDER BY id').map((r) => r.id)).toEqual(['h-001', 'h-002', 'h-004']);
  });

  it('after close the tool loops rooms/reset until done, printing counts only, and resumes from the ledger’s cursor', async () => {
    const m = await night();
    dst.resetSteps = 4;
    dst.failResetAt = 3;
    await expect(run(m.id, { resetRooms: true })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(dst.resetCursors).toEqual([undefined, 'p1', 'p2']);
    expect(dst.closeCalls).toEqual([true]);
    const asked = dst.asked.length;
    dst.failResetAt = 0;
    const out = await run(m.id, { resetRooms: true });
    expect(out.done).toBe(true);
    // Resumed after close: no new open, rows or close; the reset continues at the saved cursor.
    expect(dst.resetCursors.slice(3)).toEqual(['p2', 'p3']);
    expect(dst.closeCalls).toEqual([true]);
    expect(dst.asked.slice(asked).every((p) => p.startsWith('/rooms/reset'))).toBe(true);
    const lines = log.filter((l) => l.startsWith('Odalar sıfırlanıyor'));
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const l of lines) expect(l).toMatch(/^Odalar sıfırlanıyor: \d+ sayfa$/);
  });

  it('resetRooms alone loops from no cursor until done (ernation-backup reset-rooms)', async () => {
    dst.resetSteps = 3;
    const lines: string[] = [];
    const calls = await resetRooms(targetOf(dst), (l) => void lines.push(l));
    expect(calls).toBe(3);
    expect(dst.resetCursors).toEqual([undefined, 'p1', 'p2']);
    expect(lines).toEqual(['Odalar sıfırlanıyor: 1 sayfa', 'Odalar sıfırlanıyor: 1 sayfa', 'Odalar sıfırlanıyor: 1 sayfa']);
  });

  it('a lagging room’s state is restored into the empty room after the reset', async () => {
    const state = randomBytes(64);
    src.rooms.set('page-0002', { page_id: 'page-0002', since: 1, reason: 'too_large', state });
    const m = await night();
    expect(m.rooms).toHaveLength(1);
    await run(m.id, { resetRooms: true });
    expect(Buffer.from(dst.rooms.get('page-0002')!.state!).equals(state)).toBe(true);
    const report = await check({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, tmp: join(dir, 'check'), reportDir: join(dir, 'reports'), repoDir: join(dir, 'repo') });
    expect(report.diffs).toEqual([]);
  });

  it('check: a changed cell is a diff; a missing file is a diff; a skipped file is listed, not a diff', async () => {
    const m = await night();
    await run(m.id);
    dst.db.prepare("UPDATE pages SET title = 'başka' WHERE rid = 2").run();
    const gone = [...dst.files.keys()][0]!;
    dst.files.delete(gone);
    const report = await check({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, tmp: join(dir, 'check'), reportDir: join(dir, 'reports'), repoDir: join(dir, 'repo') });
    expect(report.diffs).toEqual(expect.arrayContaining([{ table: 'pages', kind: 'rows' }, { file: gone, kind: 'missing' }]));
    const skipped = await check({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, tmp: join(dir, 'check'), reportDir: join(dir, 'reports'), repoDir: join(dir, 'repo'), skippedFiles: [gone] });
    expect(skipped.diffs.filter((d) => d.file)).toEqual([]);
    expect(await readFile(join(dir, 'reports', 'report.md'), 'utf8')).toContain('1 dosya');
  });

  it('F1: check reports a restored workspace that holds the maintenance flag on', async () => {
    const m = await night();
    await run(m.id);
    dst.db.prepare("INSERT INTO meta (key, value) VALUES ('maintenance', '1')").run();
    const report = await check({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, tmp: join(dir, 'check'), reportDir: join(dir, 'reports'), repoDir: join(dir, 'repo') });
    expect(report.diffs).toContainEqual({ table: 'meta', kind: 'maintenance' });
    expect(await readFile(join(dir, 'reports', 'report.md'), 'utf8')).toContain('bakım bayrağı açık');
  });

  it('F8: a check that aborts leaves a report that says it did not finish, never "fark yok", and replaces an older clean one', async () => {
    const m = await night();
    await run(m.id);
    const reportDir = join(dir, 'reports');
    const ok = await check({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, tmp: join(dir, 'check'), reportDir, repoDir: join(dir, 'repo') });
    expect(ok.diffs).toEqual([]);
    expect(await readFile(join(reportDir, 'report.md'), 'utf8')).toContain('fark yok');
    const broken = new Target(FAKE_ORIGIN, FAKE_KEY, (async (input: string | URL | { url: string }, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/rows/pages')) throw new Error('network');
      return dst.fetch(input as never, init);
    }) as typeof fetch, { sleep: async () => undefined });
    await expect(check({ manifestId: m.id, store, target: broken, identity: keys.identity, tmp: join(dir, 'check'), reportDir, repoDir: join(dir, 'repo') })).rejects.toBeDefined();
    const md = await readFile(join(reportDir, 'report.md'), 'utf8');
    expect(md).toContain('kontrol tamamlanamadı');
    expect(md).not.toContain('fark yok');
    expect(JSON.parse(await readFile(join(reportDir, 'report.json'), 'utf8')).complete).toBe(false);
  });

  it('check: a row whose parent was written after the parent’s table was read is a warning, not a diff', async () => {
    src.db.exec('ALTER TABLE pages ADD COLUMN parent_id TEXT');
    dst.db.exec('ALTER TABLE pages ADD COLUMN parent_id TEXT');
    src.db.prepare("UPDATE pages SET parent_id = 'page-9999' WHERE rid = 3").run();
    const m = await night();
    await run(m.id);
    const report = await check({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, tmp: join(dir, 'check'), reportDir: join(dir, 'reports'), repoDir: join(dir, 'repo') });
    expect(report.diffs).toEqual([]);
    expect(report.warnings).toEqual([{ kind: 'dangling', table: 'pages', column: 'parent_id', count: 1 }]);
  });

  it('check compares DERIVED values by rule: the epoch must differ from the manifest’s', async () => {
    const m = await night();
    await run(m.id);
    dst.epoch = m.epoch;
    const report = await check({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, tmp: join(dir, 'check'), reportDir: join(dir, 'reports'), repoDir: join(dir, 'repo') });
    expect(report.diffs).toContainEqual({ table: 'meta', kind: 'derived' });
  });

  it('heal re-uploads a file whose chunks are gone from the backup and reports counts only', async () => {
    const m = await night();
    await run(m.id);
    const lost = [...src.files].find(([, v]) => v.length > 0)![0];
    dst.files.delete(lost);
    const out = await heal({ manifestId: m.id, store, target: targetOf(dst), identity: keys.identity, tmp: join(dir, 'heal'), log: (l) => void log.push(l) });
    expect(out).toMatchObject({ healed: 1, missing: 1 });
    expect(Buffer.from(dst.files.get(lost)!).equals(Buffer.from(src.files.get(lost)!))).toBe(true);
    expect(sha(Buffer.from(dst.files.get(lost)!))).toBe(sha(Buffer.from(src.files.get(lost)!)));
    expect(log.join('\n')).not.toContain(lost);
  });

  describe('crosscheck', () => {
    const tableRows = (fake: FakeTarget, name: string) =>
      (fake.db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[]).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? { $hex: Buffer.from(v).toString('hex') } : v])));
    const load = async (local: FakeTarget, file: string, table: string) => {
      for (const row of JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>[]) {
        const cols = Object.keys(row);
        local.db.prepare(`INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...(cols.map((c) => {
          const v = row[c] as { $hex?: string } | null;
          return v !== null && typeof v === 'object' && '$hex' in v ? Buffer.from(v.$hex!, 'hex') : v;
        }) as never[]));
      }
    };
    const setup = (onExport: (table: string, count: number) => void) => {
      const exports = new Map<string, number>();
      const local = new FakeTarget();
      const startLocal: Parameters<typeof crosscheck>[0]['startLocal'] = async (opts) => {
        for (const f of opts.files) if (f.table !== 'meta' && f.table !== 'sessions') await load(local, f.file, f.table);
        const door: LocalDoor = {
          target: targetOf(local),
          reload: async (table, file) => {
            local.db.prepare(`DELETE FROM "${table}"`).run();
            await load(local, file, table);
          },
          stop: async () => undefined,
        };
        return door;
      };
      return {
        exports,
        startLocal,
        exportTable: async (table: string, file: string) => {
          const n = (exports.get(table) ?? 0) + 1;
          exports.set(table, n);
          await writeFile(file, JSON.stringify(tableRows(src, table)));
          onExport(table, n);
        },
      };
    };
    // The local door starts with the migrated schema only: meta holds the epoch row, so it is not loaded.
    const run = (s: ReturnType<typeof setup>) =>
      crosscheck({ target: targetOf(src), runDir, tmp: join(dir, 'cc'), repoDir: join(dir, 'repo'), exportTable: s.exportTable, startLocal: s.startLocal });

    it('compares each full table’s export with a door dump and reports equal tables', async () => {
      const s = setup(() => undefined);
      const out = await run(s);
      expect(out.tables.every((t) => t.equal)).toBe(true);
      expect(out.tables.map((t) => t.name)).toEqual(expect.arrayContaining(['pages', 'files', 'notes', 'page_links']));
      expect(out.tables.map((t) => t.name)).not.toContain('sessions');
      expect(out.tables.map((t) => t.name)).not.toContain('changes');
      for (const n of s.exports.values()) expect(n).toBe(1);
    });

    it('a table that changed between its export and the door dump is exported and dumped once more, and is equal then', async () => {
      const s = setup((table, n) => {
        if (table === 'pages' && n === 1) src.db.prepare("UPDATE pages SET title = 'sonradan' WHERE rid = 1").run();
      });
      const out = await run(s);
      expect(out.tables.find((t) => t.name === 'pages')!.equal).toBe(true);
      expect(s.exports.get('pages')).toBe(2);
    });

    it('a table that still differs the second time is reported, and re-read only once', async () => {
      const s = setup((table, n) => {
        if (table === 'pages') src.db.prepare('UPDATE pages SET title = ? WHERE rid = 1').run(`x${n}`);
      });
      const out = await run(s);
      expect(out.tables.find((t) => t.name === 'pages')!.equal).toBe(false);
      expect(s.exports.get('pages')).toBe(2);
      expect(out.tables.filter((t) => !t.equal).map((t) => t.name)).toEqual(['pages']);
    });
  });
});
