// Starts the Worker for the e2e tests: a fresh local D1 (migrations applied),
// a fake BOOTSTRAP_SECRET in a git-ignored .dev.vars under e2e/.state, then
// `wrangler dev` (which builds web/dist first through the wrangler build command).
//
// Run as a script (Playwright's webServer) it serves until it is stopped. `startLocalWorker()` does the
// same for a program (tools/migrate's end-to-end rehearsal, Plan 8 Task 11) and hands back the address,
// the bootstrap secret, the local D1 folder and a `stop()` that ends only the process it started.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const config = join(root, 'worker', 'wrangler.jsonc');
// MCP query mode sql runs in its own Worker (ernation-sql, Plan 7 Task 8): started in the same `wrangler dev`.
const sqlConfig = join(root, 'worker', 'wrangler.sql.jsonc');
const wrangler = join(root, 'node_modules', '.bin', 'wrangler');

/** A folder given relative to the repo root (E2E_STATE, E2E_OUTPUT), or absolute. */
const inRepo = (p) => (isAbsolute(p) ? p : join(root, p));

/**
 * A fresh local Worker. E2E_STATE: a separate state folder per parallel run (default e2e/.state);
 * E2E_PORT: its port (default 8799); E2E_OUTPUT: where a program's run writes the Worker's log
 * (`worker.log`; the script inherits the terminal instead). Options override the variables.
 * `wait`: resolve only once /api/health answers (a program; Playwright waits by itself).
 * `vars`: more Worker variables (`--var NAME:value`), e.g. the backup tool's RESTORE_MODE and BACKUP_KEY_SHA256.
 * `migrate`: an async function that applies the schema instead of the default (every migration of
 * worker/migrations): `({ persist, config, root })`, run with the state folder and the Worker not yet started.
 */
export async function startLocalWorker(o = {}) {
  const port = String(o.port ?? process.env.E2E_PORT ?? '8799');
  const state = o.state ? inRepo(o.state) : process.env.E2E_STATE ? inRepo(process.env.E2E_STATE) : join(root, 'e2e', '.state');
  const output = o.output ?? process.env.E2E_OUTPUT;
  const persist = join(state, 'wrangler');
  const vars = join(state, '.dev.vars');
  const secret = `e2e-${randomBytes(18).toString('base64url')}`;

  rmSync(state, { recursive: true, force: true });
  mkdirSync(state, { recursive: true });
  // A throwaway value for this run only; never committed (e2e/.state and .dev.vars are git-ignored).
  // The page rooms run on shortened timings here only (production wrangler.jsonc sets none): the
  // D1 copy after 1 s, snapshots after 3 s idle / 10 s at most, access rechecks every 2 s.
  writeFileSync(
    vars,
    [`BOOTSTRAP_SECRET=${secret}`, 'ROOM_FLUSH_MS=1000', 'ROOM_SNAPSHOT_IDLE_MS=3000', 'ROOM_SNAPSHOT_MAX_MS=10000', 'ROOM_RECHECK_MS=2000', ''].join('\n'),
  );

  let stdio = o.stdio ?? 'inherit';
  if (o.stdio === undefined && output) {
    mkdirSync(inRepo(output), { recursive: true });
    const log = openSync(join(inRepo(output), 'worker.log'), 'a');
    stdio = ['ignore', log, log];
  }

  if (typeof o.migrate === 'function') {
    await o.migrate({ persist, config, root });
  } else {
    const migrate = spawnSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persist, '--config', config], {
      cwd: root,
      stdio,
      env: { ...process.env, CI: '1' },
    });
    if (migrate.status !== 0) throw new Error(`wrangler d1 migrations apply ended with ${migrate.status}`);
  }
  const extraVars = Object.entries(o.vars ?? {}).flatMap(([name, value]) => ['--var', `${name}:${value}`]);

  const dev = spawn(
    wrangler,
    ['dev', '--config', config, '--config', sqlConfig, '--port', port, '--persist-to', persist, '--env-file', vars, ...extraVars, '--show-interactive-dev-session=false'],
    { cwd: root, stdio, env: { ...process.env, CI: '1' } },
  );
  const exited = new Promise((resolve) => dev.once('exit', (code, signal) => resolve({ code, signal })));
  const url = `http://localhost:${port}`;
  /** Ends the `wrangler dev` this call started (by its pid), and waits for it. */
  const stop = async () => {
    if (dev.exitCode === null && dev.signalCode === null) dev.kill('SIGTERM');
    await exited;
  };

  if (o.wait) {
    const deadline = Date.now() + (o.timeoutMs ?? 180_000);
    for (;;) {
      if (dev.exitCode !== null) throw new Error(`wrangler dev ended with ${dev.exitCode} before it answered`);
      try {
        const res = await fetch(`${url}/api/health`);
        if (res.ok) break;
      } catch {
        // Not listening yet.
      }
      if (Date.now() > deadline) {
        await stop();
        throw new Error(`wrangler dev did not answer on ${url} in time`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return { url, port, state, persist, vars, config, secret, pid: dev.pid, process: dev, exited, stop };
}

function isEntryPoint() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const w = await startLocalWorker({ stdio: 'inherit' });
  const end = () => w.process.kill('SIGTERM');
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
  w.exited.then(({ code }) => process.exit(code ?? 0));
}
