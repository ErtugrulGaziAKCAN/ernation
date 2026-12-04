// The restore drill (`npm run drill`, Plan 9 Task 6): restores the newest night into a throwaway local ErNation
// (both Workers through e2e/serve.mjs's `startLocalWorker`, RESTORE_MODE on), checks it, applies the later
// migrations to the restored database and reports the result to production's Settings › Yedekler. The state
// folder is deleted afterwards. With `--export-crosscheck` (on by default when none ran in 90 days) it also
// compares production's door dump with Cloudflare's own export (crosscheck.ts).
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appendToReport, check } from './check';
import { crosscheck, type CrosscheckContext, type LocalDoor } from './crosscheck';
import { migrate, RestoreError } from './migrate';
import { errorCode } from './nightly';
import { loadManifest, restore } from './restore';
import { loadManifests, newestManifest } from './retention';
import type { BackupStore } from './store/types';
import { Target } from './target';
import { spawn } from 'node:child_process';

export const CROSSCHECK_EVERY_MS = 90 * 86_400_000;
const PRODUCTION = 'https://ernation.chairman-atlas.workers.dev';

type LocalWorker = { url: string; persist: string; config: string; stop(): Promise<void> };
type ServeModule = { startLocalWorker(o: Record<string, unknown>): Promise<LocalWorker> };

export type DrillContext = {
  store: BackupStore;
  identity: string;
  runDir: string;
  repoDir: string;
  log: (line: string) => void;
  /** Where the result is reported (`kind: 'drill'`); null: nowhere. */
  reportTo?: string | null;
  /** The backup key for the report and the cross-check (production's). */
  key: string | null;
  crosscheck: 'auto' | 'on' | 'off';
  /** Port of the drill's local Worker (BACKUP_E2E_PORT, default 8851). */
  port?: number;
  now?: () => number;
  /** Tests replace the Workers' start. */
  serve?: ServeModule;
};

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

/** Resolves true when the restored database matched the night with no differences and the later migrations applied. */
export async function drill(ctx: DrillContext): Promise<boolean> {
  const now = ctx.now ?? Date.now;
  const started = now();
  const state = join(ctx.runDir, 'drill');
  await rm(state, { recursive: true, force: true });
  await mkdir(state, { recursive: true, mode: 0o700 });
  const tmp = join(state, 'tmp');
  await mkdir(tmp, { recursive: true });
  let manifestId = '';
  let ok = false;
  let code: string | undefined;
  let worker: LocalWorker | null = null;
  const serve = ctx.serve ?? ((await import(pathToFileURL(join(ctx.repoDir, 'e2e', 'serve.mjs')).href)) as ServeModule);
  const port = ctx.port ?? Number(process.env.BACKUP_E2E_PORT ?? 8851);
  try {
    const { manifests } = await loadManifests(ctx.store, await ctx.store.listSets(), join(tmp, 'list'));
    const newest = newestManifest(manifests);
    if (!newest) throw new RestoreError('no_night', 'Depoda gece yok.');
    manifestId = newest.id;
    const manifest = await loadManifest(ctx.store, manifestId, join(tmp, 'm'));
    // A key for this drill's Worker only: its hash is the Worker's, the key never leaves this process.
    const key = `erb_${randomBytes(32).toString('base64url')}`;
    worker = await serve.startLocalWorker({
      port,
      state: join(state, 'src'),
      vars: { RESTORE_MODE: 'on', BACKUP_KEY_SHA256: sha256(key) },
      wait: true,
      output: undefined,
      stdio: 'ignore',
      migrate: async ({ persist, config }: { persist: string; config: string }) => {
        void config;
        await migrate({ manifest, repoDir: ctx.repoDir, upto: 'manifest', d1: 'DB', where: { local: { persistTo: persist } }, tmp: join(tmp, 'mig-manifest') });
      },
    });
    const target = new Target(worker.url, key);
    ctx.log(`prova: ${manifestId} yerel çalışma alanına geri yükleniyor`);
    await restore({ manifestId, store: ctx.store, target, identity: ctx.identity, runDir: ctx.runDir, budget: Number.MAX_SAFE_INTEGER, resetRooms: true, repoDir: ctx.repoDir, now, log: ctx.log });
    const reportDir = join(state, 'reports', manifestId);
    const result = await check({ manifestId, store: ctx.store, target, identity: ctx.identity, tmp: join(tmp, 'check'), reportDir, repoDir: ctx.repoDir, log: ctx.log });
    // The later migrations (the ones after the night's) run on the restored database: a failure is a diff.
    let applied = 0;
    let migrationsOk = true;
    try {
      applied = (await migrate({ manifest, repoDir: ctx.repoDir, upto: 'all', d1: 'DB', where: { local: { persistTo: worker.persist } }, tmp: join(tmp, 'mig-all') })).applied.length;
      await appendToReport(reportDir, `Sonraki göçler sorunsuz uygulandı: ${applied} / later migrations applied cleanly: ${applied}`);
    } catch {
      migrationsOk = false;
      await appendToReport(reportDir, 'Sonraki göçler uygulanamadı (fark).');
    }
    ok = result.diffs.length === 0 && migrationsOk;
    ctx.log(ok ? `prova tamam: fark yok, sonraki göçler: ${applied}` : `prova başarısız: ${result.diffs.length} fark${migrationsOk ? '' : ', göçler uygulanamadı'}`);
    ctx.log(`rapor: ${join(reportDir, 'report.md')}`);
    await worker.stop();
    worker = null;
    if (ok && (await crosscheckDue(ctx))) ok = await runCrosscheck(ctx, serve, join(state, 'cc'), port + 1);
  } catch (e) {
    code = errorCode(e);
    ctx.log(`prova başarısız: ${code}`);
  } finally {
    if (worker) await worker.stop().catch(() => undefined);
    await rm(state, { recursive: true, force: true });
    await rm(join(ctx.runDir, 'restore', manifestId || 'x'), { recursive: true, force: true });
  }
  if (ctx.reportTo && ctx.key) {
    try {
      await new Target(ctx.reportTo, ctx.key).report({ kind: 'drill', ok, started_at: started, finished_at: Math.max(now(), started), ...(manifestId ? { manifest: manifestId } : {}), ...(!ok && code ? { code } : {}) });
    } catch (e) {
      ctx.log(`rapor gönderilemedi: ${errorCode(e)}`);
    }
  }
  return ok;
}

async function crosscheckDue(ctx: DrillContext): Promise<boolean> {
  if (ctx.crosscheck === 'on') return true;
  if (ctx.crosscheck === 'off' || !ctx.key) return false;
  const at = await readFile(join(ctx.runDir, 'drill-state.json'), 'utf8').then((t) => (JSON.parse(t) as { crosscheck_at?: number }).crosscheck_at, () => undefined);
  return at === undefined || (ctx.now ?? Date.now)() - at > CROSSCHECK_EVERY_MS;
}

/** The export cross-check against production; its result is logged, and a differing table fails the drill. */
async function runCrosscheck(ctx: DrillContext, serve: ServeModule, dir: string, port: number): Promise<boolean> {
  if (!ctx.key) return false;
  const result = await crosscheck({
    target: new Target(PRODUCTION, ctx.key),
    runDir: ctx.runDir,
    tmp: join(dir, 'tmp'),
    repoDir: ctx.repoDir,
    startLocal: (opts) => startLocalDoor(ctx, serve, dir, port, opts),
  } satisfies CrosscheckContext);
  const different = result.tables.filter((t) => !t.equal).map((t) => t.name);
  ctx.log(`dışa aktarma karşılaştırması: ${result.tables.length} tablo, ${different.length} fark${different.length ? ` (${different.join(', ')})` : ''}`);
  if (different.length === 0) await writeFile(join(ctx.runDir, 'drill-state.json'), JSON.stringify({ crosscheck_at: (ctx.now ?? Date.now)() }));
  return different.length === 0;
}

/** A second local ErNation migrated to production's migrations and loaded with wrangler's exports. */
async function startLocalDoor(ctx: DrillContext, serve: ServeModule, dir: string, port: number, opts: Parameters<CrosscheckContext['startLocal']>[0]): Promise<LocalDoor> {
  const key = `erb_${randomBytes(32).toString('base64url')}`;
  const names = new Set(opts.migrations);
  const files = await Promise.all(
    [...names].map(async (name) => ({ name, sha256: sha256(await readFile(join(ctx.repoDir, 'worker', 'migrations', name))) })),
  );
  const manifest = { migrations: files } as never;
  let persist = '';
  let config = '';
  const wrangler = join(ctx.repoDir, 'node_modules', '.bin', 'wrangler');
  const execute = (args: string[]) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(wrangler, ['d1', 'execute', 'DB', '--local', '--persist-to', persist, '--config', config, ...args], { cwd: ctx.repoDir, stdio: 'ignore', env: { ...process.env, CI: '1' } });
      child.once('error', reject);
      child.once('close', (c) => (c === 0 ? resolve() : reject(new RestoreError('execute_failed'))));
    });
  const worker = await serve.startLocalWorker({
    port,
    state: join(dir, 'local'),
    vars: { BACKUP_KEY_SHA256: sha256(key) },
    wait: false,
    stdio: 'ignore',
    migrate: async (m: { persist: string; config: string }) => {
      persist = m.persist;
      config = m.config;
      await migrate({ manifest, repoDir: ctx.repoDir, upto: 'manifest', d1: 'DB', where: { local: { persistTo: persist } }, tmp: join(dir, 'mig') });
      for (const f of opts.files) await execute(['--file', f.file]);
    },
  });
  // The Worker answers once its start finishes; the first catalog waits for it.
  for (let i = 0; i < 360; i++) {
    if (await fetch(`${worker.url}/api/health`).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  return {
    target: new Target(worker.url, key),
    async reload(table, file) {
      await execute(['--command', `DELETE FROM "${table.replaceAll('"', '""')}"`]);
      await execute(['--file', file]);
    },
    stop: () => worker.stop(),
  };
}
