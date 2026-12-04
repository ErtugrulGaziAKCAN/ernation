// The export cross-check (Plan 9 Task 6, F34): is the door's dump of production the same as what Cloudflare's own
// `wrangler d1 export` holds? Each `full` table is exported with wrangler, loaded into a second local D1 (migrated
// from `worker/migrations` up to production's migrations), dumped through a local Worker's door with the nightly's
// own `dump`, and compared by `plain_sha256` with a door dump of production taken right after the exports.
// A table that differs (a write landed in between) is exported and dumped once more and reported only if it
// still differs. An export blocks D1 while it runs: the drill runs it off-peak and rarely.
import { spawn } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { dumpTable } from './dump';
import type { Target } from './target';

/** A second, local ErNation holding the exported rows: its door, a way to load one table again, and its end. */
export type LocalDoor = { target: Target; reload(table: string, file: string): Promise<void>; stop(): Promise<void> };

export type CrosscheckContext = {
  /** Production's door. */
  target: Target;
  runDir: string;
  tmp: string;
  repoDir: string;
  /** Exports one table: `wrangler d1 export ernation --remote --table <t> --no-schema --output <file>`. Tests replace it. */
  exportTable?: (table: string, file: string) => Promise<void>;
  /** Starts the local D1 (migrated to `migrations`) loaded with the exported files. Tests replace it. */
  startLocal: (opts: { migrations: string[]; files: { table: string; file: string }[]; tmp: string }) => Promise<LocalDoor>;
};

export async function crosscheck(ctx: CrosscheckContext): Promise<{ tables: { name: string; equal: boolean }[] }> {
  const exportTable = ctx.exportTable ?? defaultExport(ctx.repoDir);
  await mkdir(ctx.tmp, { recursive: true });
  const catalog = await ctx.target.catalog();
  // Never virtual, shadow or skip tables: the catalog's `full` tables only.
  const tables = catalog.tables.filter((t) => t.kind === 'full');
  const files = tables.map((t) => ({ table: t.name, file: join(ctx.tmp, `${t.name}.sql`) }));
  try {
    for (const f of files) await exportTable(f.table, f.file);
    const prod = new Map<string, string>();
    for (const t of tables) prod.set(t.name, (await dumpTable(ctx.target, t, join(ctx.tmp, `${t.name}.prod.ndjson`))).plain_sha256);
    const local = await ctx.startLocal({ migrations: catalog.migrations, files, tmp: ctx.tmp });
    try {
      const localCatalog = await local.target.catalog();
      const result: { name: string; equal: boolean }[] = [];
      for (const t of tables) {
        const lt = localCatalog.tables.find((x) => x.name === t.name);
        const same = async () => lt !== undefined && (await dumpTable(local.target, lt, join(ctx.tmp, `${t.name}.local.ndjson`))).plain_sha256 === prod.get(t.name);
        let equal = await same();
        if (!equal) {
          // One more look: export again, dump production again, load again.
          const file = join(ctx.tmp, `${t.name}.again.sql`);
          await exportTable(t.name, file);
          prod.set(t.name, (await dumpTable(ctx.target, t, join(ctx.tmp, `${t.name}.prod.ndjson`))).plain_sha256);
          await local.reload(t.name, file);
          equal = await same();
        }
        result.push({ name: t.name, equal });
      }
      return { tables: result };
    } finally {
      await local.stop();
    }
  } finally {
    await rm(ctx.tmp, { recursive: true, force: true });
  }
}

function defaultExport(repoDir: string): (table: string, file: string) => Promise<void> {
  return (table, file) =>
    new Promise((resolve, reject) => {
      const wrangler = join(repoDir, 'node_modules', '.bin', 'wrangler');
      const child = spawn(wrangler, ['d1', 'export', 'ernation', '--remote', '--table', table, '--no-schema', '--output', file, '--config', join(repoDir, 'worker', 'wrangler.jsonc')], {
        cwd: repoDir,
        stdio: ['ignore', 'ignore', 'ignore'],
        env: { ...process.env, CI: '1' },
      });
      child.once('error', reject);
      child.once('close', (code) => (code === 0 ? resolve() : reject(Object.assign(new Error('export_failed'), { code: 'export_failed' }))));
    });
}
