// The SHA-256 of each D1 migration the live database applied (F13), so a restore can prove it rebuilds the
// same schema. A migration missing from the checkout is read from FETCH_HEAD (the workflow fetches `main`
// without checking it out); missing in both, the run fails with `migration_unknown`.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export class MigrationError extends Error {
  readonly code = 'migration_unknown';
  constructor() {
    super('migration_unknown');
    this.name = 'MigrationError';
  }
}

const MIGRATION_NAME = /^[A-Za-z0-9_.-]+$/;

export async function migrationHashes(names: string[], repoDir: string): Promise<{ name: string; sha256: string }[]> {
  const out: { name: string; sha256: string }[] = [];
  for (const name of names) {
    if (!MIGRATION_NAME.test(name) || name.startsWith('.')) throw new MigrationError();
    const bytes = (await readCheckout(repoDir, name)) ?? (await readFetchHead(repoDir, name));
    if (!bytes) throw new MigrationError();
    out.push({ name, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  return out;
}

async function readCheckout(repoDir: string, name: string): Promise<Buffer | null> {
  try {
    return await readFile(join(repoDir, 'worker', 'migrations', name));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

function readFetchHead(repoDir: string, name: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-C', repoDir, 'show', `FETCH_HEAD:worker/migrations/${name}`],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout),
    );
  });
}
