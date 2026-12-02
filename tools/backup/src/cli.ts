#!/usr/bin/env -S npx tsx
// ernation-backup nightly --target <origin> --store dir:<path> | github:<repo> [--repo-dir <path>]
//
// Settings: AGE_RECIPIENTS (age public keys, one per line), the backup key (ERNATION_BACKUP_KEY or the
// macOS Keychain item `ernation-backup-key`), ERNATION_BACKUP_REPO (the store repo when `github:` names
// none). A missing setting stops the run before anything is read, naming the setting, never a value.
// Exit 0: the night's set is stored and reported; 1: the run failed (reported `ok: false` when the door
// could be reached).
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { AGE_RECIPIENT } from './crypt';
import { loadPrevious, nightly } from './nightly';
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
  await mkdir(TMP_ROOT, { recursive: true });
  const tmp = await mkdtemp(join(TMP_ROOT, 'run-'));
  const log = (line: string) => console.log(line);
  try {
    const target = new Target(config.origin, config.key);
    let previous;
    try {
      previous = await loadPrevious(config.store, join(tmp, 'previous'));
    } catch (e) {
      // nightly() reports its own failures; this one happens before it starts.
      await target.report({ ok: false, code: errorCode(e, 'previous_manifest_invalid') }).catch(() => undefined);
      throw e;
    }
    const manifest = await nightly({
      target,
      store: config.store,
      recipients: config.recipients,
      previous,
      now: Date.now(),
      tmp: join(tmp, 'night'),
      repoDir: config.repoDir,
      log,
    });
    log(`tamam: ${manifest.id}, ${manifest.stats.rows} satır, ${manifest.stats.requests} istek, ${manifest.stats.seconds} sn`);
    return 0;
  } catch (e) {
    console.error(`Yedek başarısız: ${errorCode(e, 'backup_failed')}`);
    return 1;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

function errorCode(e: unknown, fallback: string): string {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[a-z][a-z0-9_]*$/.test(code) ? code : fallback;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
