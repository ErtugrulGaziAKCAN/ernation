#!/usr/bin/env -S npx tsx
// ernation-backup nightly --target <origin> --store dir:<path> | github:<repo> [--repo-dir <path>]
//
// Settings: AGE_RECIPIENTS (age public keys, one per line), the backup key (ERNATION_BACKUP_KEY or the
// macOS Keychain item `ernation-backup-key`), ERNATION_BACKUP_REPO (the store repo when `github:` names
// none). A missing setting stops the run before anything is read, naming the setting, never a value.
// Exit 0: the night's set is stored and reported; 1: the run failed (reported `ok: false` when the door
// could be reached).
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AGE_RECIPIENT } from './crypt';
import { errorCode, loadPrevious, nightly } from './nightly';
import { DirStore } from './store/dir';
import type { BackupStore } from './store/types';
import { loadBackupKey, Target } from './target';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(HERE, '../../..');
const TMP_ROOT = resolve(HERE, '../.tmp');

const USAGE = 'Kullanım: ernation-backup nightly --target <origin> --store dir:<klasör> | github:<depo> [--repo-dir <klasör>]';

export class ConfigError extends Error {
  readonly setting: string;
  readonly problem: string;
  constructor(setting: string, problem = 'eksik ya da geçersiz') {
    super(`config_missing: ${setting}`);
    this.setting = setting;
    this.problem = problem;
  }
}

/** Reads the settings; throws ConfigError naming the first missing or invalid one. */
export async function readConfig(argv: string[], env: NodeJS.ProcessEnv, loadKey = loadBackupKey): Promise<{
  origin: string;
  key: string;
  recipients: string[];
  store: BackupStore;
  repoDir: string;
}> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { target: { type: 'string' }, store: { type: 'string' }, 'repo-dir': { type: 'string' } },
  });
  if (positionals[0] !== 'nightly' || positionals.length !== 1) throw new ConfigError('nightly');
  const origin = values.target?.trim();
  if (!origin || !/^https?:\/\/[^/\s]+\/?$/.test(origin)) throw new ConfigError('--target');
  const store = openStore(values.store?.trim() ?? '', env);
  const recipients = (env.AGE_RECIPIENTS ?? '')
    .split('\n')
    .map((r) => r.trim())
    .filter((r) => r && !r.startsWith('#'));
  if (recipients.length === 0 || !recipients.every((r) => AGE_RECIPIENT.test(r))) throw new ConfigError('AGE_RECIPIENTS');
  const key = await loadKey(env);
  if (!key) throw new ConfigError('ERNATION_BACKUP_KEY');
  return { origin, key, recipients, store, repoDir: resolve(values['repo-dir'] ?? REPO_DIR) };
}

function openStore(spec: string, env: NodeJS.ProcessEnv): BackupStore {
  if (spec.startsWith('dir:') && spec.length > 4) return new DirStore(resolve(spec.slice(4)));
  if (spec.startsWith('github:')) {
    const repo = spec.slice(7) || env.ERNATION_BACKUP_REPO?.trim();
    if (!repo) throw new ConfigError('ERNATION_BACKUP_REPO');
    // The GitHub release store comes with the workflows (Plan 9 Task 5).
    throw new ConfigError('--store github:', 'bu sürümde desteklenmiyor');
  }
  throw new ConfigError('--store');
}

async function main(): Promise<number> {
  let config: Awaited<ReturnType<typeof readConfig>>;
  try {
    config = await readConfig(process.argv.slice(2), process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`Ayar ${e.problem}: ${e.setting}`);
      console.error(USAGE);
      return 1;
    }
    throw e;
  }
  await sweepStaleRuns(TMP_ROOT);
  const tmp = await mkdtemp(join(TMP_ROOT, 'run-'));
  await writeFile(join(tmp, RUN_PID), String(process.pid));
  const log = (line: string) => console.log(line);
  const now = Date.now();
  try {
    const target = new Target(config.origin, config.key);
    let previous;
    try {
      previous = await loadPrevious(config.store, join(tmp, 'previous'));
    } catch (e) {
      // nightly() reports its own failures; this one happens before it starts.
      const code = e instanceof Error && 'code' in e ? errorCode(e) : 'previous_manifest_invalid';
      await target.report({ kind: 'nightly', ok: false, started_at: now, finished_at: Date.now(), code }).catch(() => undefined);
      throw e;
    }
    const manifest = await nightly({
      target,
      store: config.store,
      recipients: config.recipients,
      previous,
      now,
      tmp: join(tmp, 'night'),
      repoDir: config.repoDir,
      log,
    });
    log(`tamam: ${manifest.id}, ${manifest.stats.rows} satır, ${manifest.stats.requests} istek, ${manifest.stats.seconds} sn`);
    return 0;
  } catch (e) {
    console.error(`Yedek başarısız: ${errorCode(e)}`);
    return 1;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

const RUN_PID = 'pid';

/**
 * Removes the `run-*` folders of runs that are no longer alive (killed, cancelled or crashed: their
 * `finally` never ran), so no plaintext dump outlives its run. A run's folder holds its pid.
 */
export async function sweepStaleRuns(root: string): Promise<string[]> {
  await mkdir(root, { recursive: true });
  const removed: string[] = [];
  for (const name of await readdir(root)) {
    if (!name.startsWith('run-')) continue;
    const pid = Number(await readFile(join(root, name, RUN_PID), 'utf8').catch(() => ''));
    if (Number.isSafeInteger(pid) && pid > 0 && alive(pid)) continue;
    await rm(join(root, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
