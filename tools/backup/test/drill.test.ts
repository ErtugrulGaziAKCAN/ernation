import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { drill } from '../src/drill';
import { nightly } from '../src/nightly';
import { DirStore } from '../src/store/dir';
import { Target } from '../src/target';
import { FAKE_KEY, FAKE_ORIGIN, FakeTarget } from './fake-target';
import { describeAge, testKeyPair } from './helpers/age';

// Plan 9 Task 6 (review F9): the drill keeps its own scratch under `<runDir>/drill` and never touches the folder a
// real restore of the same night keeps its ledger and decrypted data in (`<runDir>/restore/<manifest>`).

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));
const MIGRATIONS = { '0001_init.sql': 'CREATE TABLE pages (rid INTEGER PRIMARY KEY);\n', '0002_pages.sql': 'ALTER TABLE pages ADD COLUMN title TEXT;\n' };

describeAge('drill', () => {
  let dir: string;

  beforeEach(async () => {
    await mkdir(TMP_ROOT, { recursive: true });
    dir = await mkdtemp(join(TMP_ROOT, 'drill-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('never deletes the ledger folder of a real restore of the same night, even when the drill fails', async () => {
    const keys = await testKeyPair(dir);
    const store = new DirStore(join(dir, 'store'));
    await mkdir(join(dir, 'repo', 'worker', 'migrations'), { recursive: true });
    for (const [name, sql] of Object.entries(MIGRATIONS)) await writeFile(join(dir, 'repo', 'worker', 'migrations', name), sql);
    const src = new FakeTarget();
    src.db.prepare('INSERT INTO pages (rid, id, title, content_md, edited_at) VALUES (1, ?, ?, ?, 1)').run('page-0001', 'Başlık', 'Gövde');
    const m = await nightly({
      target: new Target(FAKE_ORIGIN, FAKE_KEY, src.fetch, { sleep: async () => undefined }),
      store,
      recipients: [keys.recipient],
      now: Date.UTC(2026, 11, 2, 3, 0),
      tmp: join(dir, 'night'),
      repoDir: join(dir, 'repo'),
      log: () => undefined,
    });
    const runDir = join(dir, 'run');
    const real = join(runDir, 'restore', m.id);
    await mkdir(real, { recursive: true });
    await writeFile(join(real, 'restore-ledger.json'), '{"v":1}');
    const lines: string[] = [];
    const ok = await drill({
      store,
      identity: keys.identity,
      runDir,
      repoDir: join(dir, 'repo'),
      log: (l) => void lines.push(l),
      reportTo: null,
      key: null,
      crosscheck: 'off',
      serve: {
        startLocalWorker: async () => {
          throw new Error('no worker here');
        },
      },
    });
    expect(ok).toBe(false);
    expect(await readFile(join(real, 'restore-ledger.json'), 'utf8')).toBe('{"v":1}');
    await expect(readFile(join(runDir, 'drill', 'tmp', 'x'))).rejects.toBeDefined();
  });
});
