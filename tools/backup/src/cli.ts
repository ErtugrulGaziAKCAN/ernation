#!/usr/bin/env -S npx tsx
// ernation-backup nightly --target <origin> --store dir:<path> | github:<repo> [--repo-dir <path>]
// ernation-backup prune  --store … [--dry-run]     retention alone (the nightly prunes before it dumps)
// ernation-backup watch  --store … [--deep]        the morning watchdog (`izle` workflow)
// ernation-backup mirror --store … --to <path>     the local second copy
// ernation-backup forget-night --store … <date>    stop expecting a night deleted by hand (P9-R84)
// ernation-backup migrate | restore | reset-rooms | check | heal | drill | rewind-sql   the restore side (restore-cli.ts, docs/YEDEK.md)
//
// Settings: AGE_RECIPIENTS (age public keys, one per line), the backup key (ERNATION_BACKUP_KEY or the
// macOS Keychain item `ernation-backup-key`), ERNATION_BACKUP_REPO (the store repo when `github:` names
// none), GITHUB_TOKEN or GH_TOKEN (a `github:` store; in the workflows `github.token`, by hand
// `GITHUB_TOKEN=$(gh auth token)`). A missing setting stops the run before anything is read, naming the
// setting, never a value. Exit 0: done; 1: the run failed (a nightly reports `ok: false` when the door
// could be reached; a refused prune fails the night after it is stored). A nightly skipped because a restore is
// open on the target exits 0 with a workflow warning (P9-R86).
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { compactPlan } from './compact';
import { AGE_RECIPIENT } from './crypt';
import { mirror } from './mirror';
import { errorCode, NightAlertError, nightly, NightSkippedError } from './nightly';
import { applyPrune, chooseNights, forgetNight, planStorePrune } from './prune';
import { loadManifests } from './retention';
import { DirStore } from './store/dir';
import { GitHubReleaseStore } from './store/github';
import type { BackupStore } from './store/types';
import { loadBackupKey, Target } from './target';
import { RESTORE_COMMANDS, restoreMain, RESTORE_USAGE } from './restore-cli';
import { watch } from './watch';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(HERE, '../../..');
const TMP_ROOT = resolve(HERE, '../.tmp');

const USAGE = [
  'Kullanım: ernation-backup nightly --target <origin> --store dir:<klasör> | github:<depo> [--repo-dir <klasör>]',
  '          ernation-backup prune --store <depo> [--dry-run]',
  '          ernation-backup watch --store <depo> [--deep]',
  '          ernation-backup mirror --store <depo> --to <klasör>',
  '          ernation-backup forget-night --store <depo> <YYYY-AA-GG | gece-…>',
  RESTORE_USAGE,
].join('\n');

export { rewindSqlCommand } from './restore-cli';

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

/** `dir:<path>` or `github:<owner/repo>` (the repo from ERNATION_BACKUP_REPO when the spec names none). */
export function openStore(spec: string, env: NodeJS.ProcessEnv, fetchFn?: typeof fetch): BackupStore {
  if (spec.startsWith('dir:') && spec.length > 4) return new DirStore(resolve(spec.slice(4)));
  if (spec.startsWith('github:')) {
    const repo = spec.slice(7).trim() || env.ERNATION_BACKUP_REPO?.trim();
    if (!repo) throw new ConfigError('ERNATION_BACKUP_REPO');
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new ConfigError('--store');
    const token = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();
    if (!token) throw new ConfigError('GITHUB_TOKEN');
    return new GitHubReleaseStore(repo, token, fetchFn);
  }
  throw new ConfigError('--store');
}

export type StoreCommand =
  | { command: 'prune'; store: BackupStore; dryRun: boolean }
  | { command: 'watch'; store: BackupStore; deep: boolean }
  | { command: 'mirror'; store: BackupStore; to: DirStore }
  | { command: 'forget-night'; store: BackupStore; night: string };

/** The settings of `prune`, `watch`, `mirror` and `forget-night` (a store; no backup key, no age). */
export function readStoreConfig(argv: string[], env: NodeJS.ProcessEnv, fetchFn?: typeof fetch): StoreCommand {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { store: { type: 'string' }, 'dry-run': { type: 'boolean' }, deep: { type: 'boolean' }, to: { type: 'string' } },
    });
  } catch {
    throw new ConfigError(argv[0] ?? 'komut');
  }
  const { positionals, values } = parsed;
  const command = positionals[0];
  if (command === 'forget-night') {
    const night = positionals[1] ?? '';
    if (positionals.length !== 2 || !/^(gece-)?\d{4}-\d{2}-\d{2}(-\d+)?$/.test(night)) throw new ConfigError('gece');
    return { command, store: openStore(values.store?.trim() ?? '', env, fetchFn), night: night.startsWith('gece-') ? night : `gece-${night}` };
  }
  if (positionals.length !== 1 || (command !== 'prune' && command !== 'watch' && command !== 'mirror')) throw new ConfigError('komut');
  const store = openStore(values.store?.trim() ?? '', env, fetchFn);
  if (command === 'prune') return { command, store, dryRun: values['dry-run'] === true };
  if (command === 'watch') return { command, store, deep: values.deep === true };
  const to = values.to?.trim();
  if (!to) throw new ConfigError('--to');
  const toDir = resolve(to);
  // The local copy never shares a folder with a dir: store (its retention would prune the store), nor
  // sits inside one or holds one.
  if (store instanceof DirStore && (inside(toDir, store.root) || inside(store.root, toDir))) throw new ConfigError('--to', 'deponun kendi klasörü olamaz');
  return { command, store, to: new DirStore(toDir) };
}

/** True when `dir` is `root` or inside it. */
function inside(dir: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(dir));
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (RESTORE_COMMANDS.includes(argv[0] ?? '')) return restoreMain(argv);
  if (argv[0] === 'prune' || argv[0] === 'watch' || argv[0] === 'mirror' || argv[0] === 'forget-night') return storeCommand(argv);
  let config: Awaited<ReturnType<typeof readConfig>>;
  try {
    config = await readConfig(argv, process.env);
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
    // The night to build on comes from the store (nightly picks the newest readable one).
    const manifest = await nightly({
      target,
      store: config.store,
      recipients: config.recipients,
      now,
      tmp: join(tmp, 'night'),
      repoDir: config.repoDir,
      log,
      compact: (m, live) => compactPlan(m, now, live),
    });
    log(`tamam: ${manifest.id}, ${manifest.stats.rows} satır, ${manifest.stats.requests} istek, ${manifest.stats.seconds} sn, ${manifest.stats.staged} bekleyen yükleme`);
    return 0;
  } catch (e) {
    if (e instanceof NightSkippedError) {
      // Not a failure: the owner is restoring (docs/YEDEK.md §3). The annotation shows on the workflow run, and the
      // morning watch reports the missing night while it lasts.
      console.log(`::warning::Yedek atlandı: hedefte açık bir geri yükleme var${e.manifest ? ` (${e.manifest})` : ''}; budama yapılmadı.`);
      return 0;
    }
    if (e instanceof NightAlertError) console.error(`Uyarı: ${e.code} (gece yedeği alındı: ${e.manifest})`);
    else console.error(`Yedek başarısız: ${errorCode(e)}`);
    return 1;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

async function storeCommand(argv: string[]): Promise<number> {
  let config: StoreCommand;
  try {
    config = readStoreConfig(argv, process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(`Ayar ${e.problem}: ${e.setting}`);
      console.error(USAGE);
      return 1;
    }
    throw e;
  }
  await mkdir(TMP_ROOT, { recursive: true });
  const tmp = await mkdtemp(join(TMP_ROOT, `${config.command}-`));
  const now = Date.now();
  try {
    if (config.command === 'watch') {
      const r = await watch(config.store, now, { deep: config.deep, tmp });
      for (const p of r.problems) console.error(p);
      if (r.ok) console.log(config.deep ? 'Yedek yerinde; bütün parçaların özeti tutuyor.' : 'Yedek yerinde.');
      return r.ok ? 0 : 1;
    }
    if (config.command === 'forget-night') {
      const r = await forgetNight(config.store, config.night, now, tmp, (l) => console.log(l));
      return r.ok ? 0 : 1;
    }
    if (config.command === 'mirror') {
      const r = await mirror({ from: config.store, to: config.to, now, tmp, log: (l) => console.log(l) });
      console.log(`ayna: ${r.copied.length} dosya kopyalandı, ${r.deleted.length} küme ve ${r.deletedAssets.length} parça silindi`);
      if (r.refused) console.error(`Yerel budama reddedildi: ${r.refused}`);
      return r.refused || r.unreadable.length > 0 ? 1 : 0;
    }
    // The owner's prune: the nightly's own planner and guards (an owner prune only ever deletes nights
    // retention drops, so it never trips the next nightly's listing check).
    const sets = await config.store.listSets();
    const { manifests, unreadable } = await loadManifests(config.store, sets, tmp);
    for (const name of unreadable) console.error(`Yedek listesi okunamadı: ${name}`);
    const plan = await planStorePrune(config.store, sets, manifests, chooseNights(sets, manifests).expectFrom, now);
    if (plan.refused) {
      console.error(`Budama reddedildi: ${plan.refused}`);
      return 1;
    }
    const targets = [...plan.deleteSets, ...plan.deleteAssets.map((a) => `${a.set}/${a.name}`)];
    if (config.dryRun) {
      for (const t of targets) console.log(`silinecek: ${t}`);
      return 0;
    }
    await applyPrune(config.store, plan, (l) => console.log(l), errorCode);
    if (targets.length === 0) console.log('Silinecek bir şey yok.');
    return 0;
  } catch (e) {
    console.error(`${config.command} başarısız: ${errorCode(e)}`);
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
