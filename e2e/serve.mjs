// Starts the Worker for the e2e tests: a fresh local D1 (migrations applied),
// a fake BOOTSTRAP_SECRET in a git-ignored .dev.vars under e2e/.state, then
// `wrangler dev` (which builds web/dist first through the wrangler build command).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// E2E_STATE: a separate state folder per parallel run (default e2e/.state); E2E_PORT: its port.
const state = process.env.E2E_STATE ? join(root, process.env.E2E_STATE) : join(root, 'e2e', '.state');
const persist = join(state, 'wrangler');
const vars = join(state, '.dev.vars');
const config = join(root, 'worker', 'wrangler.jsonc');
// MCP query mode sql runs in its own Worker (ernation-sql, Plan 7 Task 8): started in the same `wrangler dev`.
const sqlConfig = join(root, 'worker', 'wrangler.sql.jsonc');
const port = process.env.E2E_PORT ?? '8799';
const wrangler = join(root, 'node_modules', '.bin', 'wrangler');

rmSync(state, { recursive: true, force: true });
mkdirSync(state, { recursive: true });
// A throwaway value for this run only; never committed (e2e/.state and .dev.vars are git-ignored).
// The page rooms run on shortened timings here only (production wrangler.jsonc sets none): the
// D1 copy after 1 s, snapshots after 3 s idle / 10 s at most, access rechecks every 2 s.
writeFileSync(
  vars,
  [
    `BOOTSTRAP_SECRET=e2e-${randomBytes(18).toString('base64url')}`,
    'ROOM_FLUSH_MS=1000',
    'ROOM_SNAPSHOT_IDLE_MS=3000',
    'ROOM_SNAPSHOT_MAX_MS=10000',
    'ROOM_RECHECK_MS=2000',
    '',
  ].join('\n'),
);

const migrate = spawnSync(wrangler, ['d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', persist, '--config', config], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, CI: '1' },
});
if (migrate.status !== 0) process.exit(migrate.status ?? 1);

const dev = spawn(
  wrangler,
  ['dev', '--config', config, '--config', sqlConfig, '--port', port, '--persist-to', persist, '--env-file', vars, '--show-interactive-dev-session=false'],
  { cwd: root, stdio: 'inherit', env: { ...process.env, CI: '1' } },
);
const stop = () => dev.kill('SIGTERM');
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
dev.on('exit', (code) => process.exit(code ?? 0));
