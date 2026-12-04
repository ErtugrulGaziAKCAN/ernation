// The restore side of the command line (Plan 9 Task 6): migrate, restore, reset-rooms, check, heal, drill, crosscheck
// and rewind-sql. Settings: the backup key (ERNATION_BACKUP_KEY or the Keychain item) for `--target`, an age
// identity file (`--identity` or AGE_IDENTITY: its path, never its content), the store (`--store`), the run folder
// (`--run-dir`). A missing setting stops the run before anything is read, naming it, never a value.
// Exit 0: done; 1: failed or the check found differences; 75: stopped for the day's D1 write budget (run it again after 03:00 TSİ).
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { rewindEpochSql } from '@ernation/shared/backup';
import { check } from './check';
import { drill } from './drill';
import { heal } from './heal';
import { migrate } from './migrate';
import { errorCode } from './nightly';
import { droppedFile, loadManifest, EXIT_BUDGET, DEFAULT_BUDGET, resetRooms, restore } from './restore';
import { loadManifests, newestManifest } from './retention';
import { runDir } from './rundir';
import { installSignalCleanup, makeTmp, removeTmp, sweepStaleTmp } from './tmp';
import { loadBackupKey, Target } from './target';
import { ConfigError, openStore } from './cli';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(HERE, '../../..');
const TMP_ROOT = resolve(HERE, '../.tmp');

export const RESTORE_COMMANDS = ['migrate', 'restore', 'reset-rooms', 'check', 'heal', 'drill', 'rewind-sql'];

export const RESTORE_USAGE = [
  '          ernation-backup migrate --manifest <gece|newest> --store <depo> --upto manifest|all --d1 <ad> (--local --persist-to <klasör> | --remote [--env staging])',
  '          ernation-backup restore --target <origin> --store <depo> [--manifest <gece>] [--budget <satır>] [--files-max-bytes <bayt>] [--no-reset-rooms]',
  '          ernation-backup reset-rooms --target <origin>',
  '          ernation-backup check --target <origin> --store <depo> [--manifest <gece>] [--report-to <origin>]',
  '          ernation-backup heal --target <origin> --store <depo> [--manifest <gece>]',
  '          ernation-backup drill [--store <depo>] [--run-dir <klasör>] [--no-crosscheck | --export-crosscheck]',
  '          ernation-backup rewind-sql [--env staging]',
].join('\n');

/** The one command the rewind runbook runs after a D1 Time Travel restore: a fresh `epoch` and a fresh `rooms_epoch` (P9-R57). */
export function rewindSqlCommand(staging: boolean): string {
  return `npx wrangler d1 execute ernation --remote${staging ? ' --env staging' : ''} --command "${rewindEpochSql()}"`;
}

const options = {
  target: { type: 'string' },
  store: { type: 'string' },
  manifest: { type: 'string' },
  identity: { type: 'string' },
  'run-dir': { type: 'string' },
  'repo-dir': { type: 'string' },
  budget: { type: 'string' },
  'files-max-bytes': { type: 'string' },
  'reset-rooms': { type: 'boolean' },
  'no-reset-rooms': { type: 'boolean' },
  'report-to': { type: 'string' },
  upto: { type: 'string' },
  d1: { type: 'string' },
  local: { type: 'boolean' },
  remote: { type: 'boolean' },
  'persist-to': { type: 'string' },
  env: { type: 'string' },
  'export-crosscheck': { type: 'boolean' },
  'no-crosscheck': { type: 'boolean' },
} as const;

/**
 * Whether `restore` resets the rooms (new rooms epoch at close, every room emptied afterwards). On unless
 * `--no-reset-rooms` says otherwise: a disaster restore into a Worker whose Durable Objects survived needs it, and
 * forgetting a flag must not skip it silently. `--reset-rooms` stays accepted (the default); both together are a setting error.
 */
export function resetRoomsChoice(values: { 'reset-rooms'?: boolean; 'no-reset-rooms'?: boolean }): boolean {
  if (values['reset-rooms'] === true && values['no-reset-rooms'] === true) throw new ConfigError('--reset-rooms / --no-reset-rooms');
  return values['no-reset-rooms'] !== true;
}

const count = (v: string | undefined, setting: string, fallback: number): number => {
  if (v === undefined) return fallback;
  if (!/^\d{1,15}$/.test(v)) throw new ConfigError(setting);
  return Number(v);
};

/** Runs one restore-side command; resolves its exit code. */
export async function restoreMain(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ allowPositionals: true; options: typeof options }>>;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options });
  } catch {
    console.error(`Ayar eksik ya da geçersiz: ${argv[0] ?? 'komut'}`);
    console.error(RESTORE_USAGE);
    return 1;
  }
  const { values, positionals } = parsed;
  const command = positionals[0]!;
  const log = (line: string) => console.log(line);
  try {
    if (command === 'rewind-sql') {
      if (values.env !== undefined && values.env !== 'staging') throw new ConfigError('--env');
      console.log(rewindSqlCommand(values.env === 'staging'));
      return 0;
    }
    // Plaintext scratch of a killed earlier run goes first; a kill by SIGINT/SIGTERM removes this run's own.
    installSignalCleanup();
    await sweepStaleTmp(TMP_ROOT);
    const repoDir = resolve(values['repo-dir'] ?? REPO_DIR);
    const dir = runDir({ flag: values['run-dir'], env, platform: process.platform });
    const tmpRoot = resolve(TMP_ROOT);
    if (command === 'reset-rooms') {
      const target = await targetOf(values.target, env);
      await resetRooms(target, log);
      console.log('Odalar sıfırlandı.');
      return 0;
    }
    const store = openStore(values.store?.trim() ?? env.ERNATION_BACKUP_STORE ?? (command === 'drill' ? 'github:' : ''), env);
    if (command === 'drill') {
      const identity = identityOf(values.identity, env);
      const ok = await drill({
        store,
        identity,
        runDir: dir,
        repoDir,
        log,
        reportTo: values['report-to'] ?? 'https://ernation.chairman-atlas.workers.dev',
        key: await loadBackupKey(env),
        crosscheck: values['export-crosscheck'] ? 'on' : values['no-crosscheck'] ? 'off' : 'auto',
      });
      return ok ? 0 : 1;
    }
    const manifestId = await manifestOf(store, values.manifest, tmpRoot);
    if (command === 'migrate') {
      const upto = values.upto;
      if (upto !== 'manifest' && upto !== 'all') throw new ConfigError('--upto');
      if (!values.d1) throw new ConfigError('--d1');
      if (values.local === values.remote) throw new ConfigError('--local / --remote');
      if (values.local && !values['persist-to']) throw new ConfigError('--persist-to');
      if (values.env !== undefined && values.env !== 'staging') throw new ConfigError('--env');
      await mkdirTmp(tmpRoot);
      const tmp = await makeTmp(tmpRoot, 'migrate-');
      try {
        const manifest = await loadManifest(store, manifestId, join(tmp, 'm'));
        const out = await migrate({
          manifest,
          repoDir,
          upto,
          d1: values.d1,
          where: values.local ? { local: { persistTo: resolve(values['persist-to']!) } } : { remote: values.env === 'staging' ? { env: 'staging' } : {} },
          tmp,
        });
        console.log(`göçler uygulandı: ${out.applied.length}`);
        return 0;
      } finally {
        await removeTmp(tmp);
      }
    }
    const target = await targetOf(values.target, env);
    const identity = identityOf(values.identity, env);
    if (command === 'restore') {
      const out = await restore({
        manifestId,
        store,
        target,
        identity,
        runDir: dir,
        budget: count(values.budget, '--budget', DEFAULT_BUDGET),
        ...(values['files-max-bytes'] !== undefined ? { filesMaxBytes: count(values['files-max-bytes'], '--files-max-bytes', 0) } : {}),
        resetRooms: resetRoomsChoice(values),
        repoDir,
        log,
      });
      if (!out.done) return EXIT_BUDGET;
      console.log(`tamam: ${out.rowsWritten} satır yazıldı, ${out.skippedFiles.length} dosya atlandı`);
      const dropped = out.dropped.reduce((n, o) => n + o.keys.length, 0);
      // Rows whose parent the night lacks (P9-R85): their list is beside the check's report.
      if (dropped > 0) console.log(`bırakılan satırlar: ${dropped} (${out.dropped.map((o) => `${o.table} ${o.keys.length}`).join(', ')}); liste: ${droppedFile(dir, manifestId)}`);
      return 0;
    }
    await mkdirTmp(tmpRoot);
    const tmp = await makeTmp(tmpRoot, `${command}-`);
    try {
      if (command === 'heal') {
        await heal({ manifestId, store, target, identity, tmp, log });
        return 0;
      }
      // check: the files a limited restore left out are named by its ledger (while it exists) or are diffs.
      const skippedFiles = await skippedOf(dir, manifestId);
      const reportDir = join(dir, 'reports', manifestId);
      const result = await check({ manifestId, store, target, identity, tmp, reportDir, repoDir, skippedFiles, log });
      console.log(`rapor: ${join(reportDir, 'report.md')}`);
      const ok = result.diffs.length === 0;
      if (values['report-to']) {
        const key = await loadBackupKey(env);
        if (!key) throw new ConfigError('ERNATION_BACKUP_KEY');
        const now = Date.now();
        await new Target(values['report-to'], key).report({ kind: 'drill', ok, started_at: now, finished_at: now, manifest: manifestId });
      }
      return ok ? 0 : 1;
    } finally {
      await removeTmp(tmp);
    }
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`Ayar ${e.problem}: ${e.setting}`);
      console.error(RESTORE_USAGE);
      return 1;
    }
    const message = (e as { message?: unknown } | null)?.message;
    console.error(`${command} başarısız: ${errorCode(e)}${(e as { code?: unknown }).code === 'restore_schema_mismatch' && typeof message === 'string' ? ` (${message})` : ''}`);
    return 1;
  }
}

async function mkdirTmp(dir: string): Promise<void> {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
}

async function targetOf(origin: string | undefined, env: NodeJS.ProcessEnv): Promise<Target> {
  const o = origin?.trim();
  if (!o || !/^https?:\/\/[^/\s]+\/?$/.test(o)) throw new ConfigError('--target');
  const key = await loadBackupKey(env);
  if (!key) throw new ConfigError('ERNATION_BACKUP_KEY');
  return new Target(o, key);
}

/** The age identity file's path (`--identity` or AGE_IDENTITY); only the path is read here. */
function identityOf(flag: string | undefined, env: NodeJS.ProcessEnv): string {
  const path = flag?.trim() || env.AGE_IDENTITY?.trim();
  if (!path) throw new ConfigError('AGE_IDENTITY');
  return resolve(path);
}

/** `--manifest <gece-…>`, or the newest night the store holds. */
async function manifestOf(store: ReturnType<typeof openStore>, flag: string | undefined, tmpRoot: string): Promise<string> {
  if (flag && flag !== 'newest') {
    if (!/^(gece-)?\d{4}-\d{2}-\d{2}(-\d+)?$/.test(flag)) throw new ConfigError('--manifest');
    return flag.startsWith('gece-') ? flag : `gece-${flag}`;
  }
  await mkdirTmp(tmpRoot);
  const tmp = await makeTmp(tmpRoot, 'list-');
  try {
    const { manifests } = await loadManifests(store, await store.listSets(), tmp);
    const newest = newestManifest(manifests);
    if (!newest) throw new ConfigError('--manifest', 'depoda gece yok');
    return newest.id;
  } finally {
    await removeTmp(tmp);
  }
}

/** The ledger's skipped files while a limited restore's folder exists (a finished restore removes it; then none are known). */
async function skippedOf(runDirectory: string, manifestId: string): Promise<string[]> {
  try {
    return (JSON.parse(await readFile(join(runDirectory, 'restore', manifestId, 'restore-ledger.json'), 'utf8')) as { skippedFiles?: string[] }).skippedFiles ?? [];
  } catch {
    return [];
  }
}
