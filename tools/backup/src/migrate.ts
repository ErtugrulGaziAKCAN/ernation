// The schema half of a restore (Plan 9 Task 6, F13, P9-R77, P9-R78): a backup's migrations are a SET. Every
// migration the manifest names must exist in the checkout with the same SHA-256; a gap (0036 never merged) is
// legal and a checkout with newer files passes. `upto manifest` applies exactly the manifest's files, from a
// temp copy of the migrations folder, through a temp copy of `worker/wrangler.jsonc` that changes only
// `migrations_dir`; `upto all` applies the checkout's own.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Manifest } from '@ernation/shared/backup';

export class RestoreError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.name = 'RestoreError';
    this.code = code;
  }
}

/** The text a refused restore prints: the migration the checkout lacks or holds in another form. */
export const schemaMismatchText = (name: string) => `Bu yedeğin göçü ${name} bu depoda yok ya da içeriği farklı.`;

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** Throws `restore_schema_mismatch` for the first manifest migration the checkout lacks or holds with another hash. */
export async function checkMigrations(manifest: Pick<Manifest, 'migrations'>, repoDir: string): Promise<void> {
  for (const m of manifest.migrations) {
    let bytes: Buffer;
    try {
      bytes = await readFile(join(repoDir, 'worker', 'migrations', m.name));
    } catch {
      throw new RestoreError('restore_schema_mismatch', schemaMismatchText(m.name));
    }
    if (sha256(bytes) !== m.sha256) throw new RestoreError('restore_schema_mismatch', schemaMismatchText(m.name));
  }
}

export type MigrateContext = {
  manifest: Manifest;
  repoDir: string;
  upto: 'manifest' | 'all';
  /** The D1's name or binding as `worker/wrangler.jsonc` knows it (the config's `DB` binding for a local run). */
  d1: string;
  where: { local: { persistTo: string } } | { remote: { env?: 'staging' } };
  tmp: string;
  /** Runs wrangler (tests replace it): the program, its arguments and the folder to run in. */
  run?: (cmd: string, args: string[], cwd: string) => Promise<{ code: number; out: string }>;
};

const MIGRATION_FILE = /\b(\d{4}_[A-Za-z0-9_.-]+\.sql)\b/g;

/** `wrangler d1 migrations apply`; returns the migration files wrangler named as applied. */
export async function migrate(ctx: MigrateContext): Promise<{ applied: string[] }> {
  await checkMigrations(ctx.manifest, ctx.repoDir);
  const config = join(ctx.repoDir, 'worker', 'wrangler.jsonc');
  const run = ctx.run ?? spawnRun;
  let configPath = config;
  let temp: string | null = null;
  try {
    if (ctx.upto === 'manifest') {
      const dir = join(ctx.tmp, 'migrations');
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
      for (const m of ctx.manifest.migrations) await copyFile(join(ctx.repoDir, 'worker', 'migrations', m.name), join(dir, m.name));
      // Next to the original (its relative paths keep their meaning); only migrations_dir changes.
      temp = join(ctx.repoDir, 'worker', `.wrangler-restore-${process.pid}-${Date.now()}.jsonc`);
      await writeFile(temp, withMigrationsDir(await readFile(config, 'utf8'), dir));
      configPath = temp;
    }
    const where = 'local' in ctx.where ? ['--local', '--persist-to', ctx.where.local.persistTo] : ['--remote', ...(ctx.where.remote.env ? ['--env', ctx.where.remote.env] : [])];
    const wrangler = join(ctx.repoDir, 'node_modules', '.bin', 'wrangler');
    const res = await run(wrangler, ['d1', 'migrations', 'apply', ctx.d1, ...where, '--config', configPath], ctx.repoDir);
    if (res.code !== 0) throw new RestoreError('migrate_failed', `wrangler d1 migrations apply ${res.code} koduyla bitti.`);
    return { applied: [...new Set([...res.out.matchAll(MIGRATION_FILE)].map((m) => m[1]!))] };
  } finally {
    if (temp) await rm(temp, { force: true });
  }
}

/** `wrangler.jsonc` with every `migrations_dir` value (the top level's and each environment's) set to `dir`. */
export function withMigrationsDir(jsonc: string, dir: string): string {
  return jsonc.replace(/("migrations_dir"\s*:\s*)"(?:[^"\\]|\\.)*"/g, (_m, key: string) => `${key}${JSON.stringify(dir)}`);
}

function spawnRun(cmd: string, args: string[], cwd: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    // CI=1: wrangler asks nothing; the output is read for the applied names and never printed with a secret in it.
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1' } });
    let out = '';
    child.stdout.on('data', (d: Buffer) => void (out += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => void (out += d.toString('utf8')));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code: code ?? 1, out }));
  });
}
