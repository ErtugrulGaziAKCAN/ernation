import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Manifest } from '@ernation/shared/backup';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkMigrations, migrate, withMigrationsDir } from '../src/migrate';
import { runDir } from '../src/rundir';
import { stat } from 'node:fs/promises';
import { manifestOf } from './helpers/nights';

const TMP_ROOT = fileURLToPath(new URL('../.tmp/', import.meta.url));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const FILES = { '0001_init.sql': 'CREATE TABLE a (x);\n', '0003_third.sql': 'CREATE TABLE c (x);\n', '0004_newer.sql': 'CREATE TABLE d (x);\n' };
const WRANGLER = `{
  // the main Worker
  "name": "ernation",
  "main": "src/index.ts",
  "d1_databases": [{ "binding": "DB", "database_name": "ernation", "migrations_dir": "migrations" }],
  "env": { "staging": { "d1_databases": [{ "binding": "DB", "database_name": "ernation-staging", "migrations_dir": "migrations" }] } }
}
`;

let dir: string;
const manifest = (names: string[], hashes: Record<string, string> = {}): Manifest => ({
  ...manifestOf('2026-12-04', Date.UTC(2026, 11, 4), []),
  migrations: names.map((name) => ({ name, sha256: hashes[name] ?? sha(FILES[name as keyof typeof FILES] ?? '') })),
});

beforeEach(async () => {
  await mkdir(TMP_ROOT, { recursive: true });
  dir = await mkdtemp(join(TMP_ROOT, 'migrate-'));
  await mkdir(join(dir, 'repo', 'worker', 'migrations'), { recursive: true });
  for (const [name, sql] of Object.entries(FILES)) await writeFile(join(dir, 'repo', 'worker', 'migrations', name), sql);
  await writeFile(join(dir, 'repo', 'worker', 'wrangler.jsonc'), WRANGLER);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

type Call = { args: string[]; config: string; files: string[] };
const recorder = (calls: Call[], out = '') => async (_cmd: string, args: string[]) => {
  const config = await readFile(args[args.indexOf('--config') + 1]!, 'utf8');
  const migrations = /"migrations_dir"\s*:\s*"([^"]*)"/.exec(config)![1]!;
  const root = join(dir, 'repo', 'worker');
  calls.push({ args, config, files: (await readdir(migrations.startsWith('/') ? migrations : join(root, migrations))).sort() });
  return { code: 0, out };
};

describe('migrate', () => {
  it('upto manifest applies exactly the manifest’s migrations from a temp copy; upto all applies the rest with the repo’s own config', async () => {
    const calls: Call[] = [];
    const m = manifest(['0001_init.sql', '0003_third.sql']);
    const ctx = { manifest: m, repoDir: join(dir, 'repo'), d1: 'DB', where: { local: { persistTo: join(dir, 'state') } }, tmp: join(dir, 'tmp') } as const;
    const first = await migrate({ ...ctx, upto: 'manifest', run: recorder(calls, 'x 0001_init.sql ✅ 0003_third.sql ✅') });
    expect(first.applied).toEqual(['0001_init.sql', '0003_third.sql']);
    expect(calls[0]!.files).toEqual(['0001_init.sql', '0003_third.sql']);
    expect(calls[0]!.args.slice(0, 5)).toEqual(['d1', 'migrations', 'apply', 'DB', '--local']);
    expect(calls[0]!.args).toContain('--persist-to');
    const second = await migrate({ ...ctx, upto: 'all', run: recorder(calls, '0004_newer.sql') });
    expect(second.applied).toEqual(['0004_newer.sql']);
    expect(calls[1]!.files).toEqual(['0001_init.sql', '0003_third.sql', '0004_newer.sql']);
    expect(calls[1]!.args[calls[1]!.args.indexOf('--config') + 1]).toBe(join(dir, 'repo', 'worker', 'wrangler.jsonc'));
    // The temp config is gone.
    expect((await readdir(join(dir, 'repo', 'worker'))).filter((f) => f.startsWith('.wrangler-restore-'))).toEqual([]);
  });

  it('the temp wrangler config differs from worker/wrangler.jsonc only in migrations_dir and keeps env.staging', async () => {
    const calls: Call[] = [];
    await migrate({ manifest: manifest(['0001_init.sql']), repoDir: join(dir, 'repo'), upto: 'manifest', d1: 'DB', where: { remote: { env: 'staging' } }, tmp: join(dir, 'tmp'), run: recorder(calls) });
    const tmpDir = join(dir, 'tmp', 'migrations');
    expect(calls[0]!.config).toBe(withMigrationsDir(WRANGLER, tmpDir));
    expect(calls[0]!.config.replaceAll(JSON.stringify(tmpDir), '"migrations"')).toBe(WRANGLER);
    expect(calls[0]!.config).toContain('"ernation-staging"');
    expect(calls[0]!.args).toContain('--remote');
    expect(calls[0]!.args.slice(calls[0]!.args.indexOf('--env'), calls[0]!.args.indexOf('--env') + 2)).toEqual(['--env', 'staging']);
  });

  it('restore_schema_mismatch when the manifest names a migration the checkout lacks or whose file hash differs; a checkout with a newer migration passes', async () => {
    const repoDir = join(dir, 'repo');
    await expect(checkMigrations(manifest(['0001_init.sql', '0002_gone.sql']), repoDir)).rejects.toMatchObject({
      code: 'restore_schema_mismatch',
      message: 'Bu yedeğin göçü 0002_gone.sql bu depoda yok ya da içeriği farklı.',
    });
    await expect(checkMigrations(manifest(['0001_init.sql'], { '0001_init.sql': sha('other') }), repoDir)).rejects.toMatchObject({ code: 'restore_schema_mismatch' });
    // 0004 exists in the checkout and not in the manifest.
    await expect(checkMigrations(manifest(['0001_init.sql', '0003_third.sql']), repoDir)).resolves.toBeUndefined();
    const calls: Call[] = [];
    await expect(migrate({ manifest: manifest(['0002_gone.sql']), repoDir, upto: 'all', d1: 'DB', where: { local: { persistTo: dir } }, tmp: dir, run: recorder(calls) })).rejects.toMatchObject({ code: 'restore_schema_mismatch' });
    expect(calls).toEqual([]);
  });

  it('a manifest whose migrations skip 0036 restores; only a missing or different file is restore_schema_mismatch', async () => {
    // 0001 and 0003 with 0002 never in the manifest (a gap): fine.
    await expect(checkMigrations(manifest(['0001_init.sql', '0003_third.sql']), join(dir, 'repo'))).resolves.toBeUndefined();
    await expect(checkMigrations(manifest(['0003_third.sql']), join(dir, 'repo'))).resolves.toBeUndefined();
    await expect(checkMigrations(manifest([]), join(dir, 'repo'))).resolves.toBeUndefined();
  });
});

describe('runDir', () => {
  it('defaults per platform and is created 0700', async () => {
    const home = join(dir, 'home');
    const mac = runDir({ env: { HOME: home }, platform: 'darwin' });
    expect(mac).toBe(join(home, 'Library', 'Application Support', 'ErNation', 'yedek'));
    expect((await stat(mac)).mode & 0o777).toBe(0o700);
    expect(runDir({ env: { HOME: home }, platform: 'linux' })).toBe(join(home, '.local', 'state', 'ernation', 'yedek'));
    expect(runDir({ env: { HOME: home, XDG_STATE_HOME: join(dir, 'xdg') }, platform: 'linux' })).toBe(join(dir, 'xdg', 'ernation', 'yedek'));
    const flag = join(dir, 'flag-dir');
    expect(runDir({ flag, env: { HOME: home }, platform: 'linux' })).toBe(flag);
    expect((await stat(flag)).mode & 0o777).toBe(0o700);
  });
});
