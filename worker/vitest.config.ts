import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { build } from 'esbuild';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { defineConfig } from 'vitest/config';

const migrations = await readD1Migrations('./migrations');

// The `ernation-sql` Worker (wrangler.sql.jsonc; review round 3 P7-R110): SqlRunner lives in its own
// script, which the main Worker binds by `script_name`. The tests run it as an auxiliary Miniflare
// worker: test/sql-entry.ts bundled here (the production SqlRunner subclassed with the test-only RPCs
// `diagnostics` and `configure`, review round 4 S1; its .wasm imports kept as separate CompiledWasm
// modules, as wrangler uploads them). The deployed entry, src/sql/index.ts, has neither method.
const sqlOut = mkdtempSync(join(tmpdir(), 'ernation-sql-test-'));
await build({
  entryPoints: ['./test/sql-entry.ts'],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  outfile: join(sqlOut, 'index.js'),
  logLevel: 'error',
  external: ['cloudflare:workers'],
  plugins: [
    {
      name: 'wasm-modules',
      setup(b) {
        b.onResolve({ filter: /\.wasm$/ }, (args) => ({ path: `./${basename(args.path)}`, external: true }));
      },
    },
  ],
});
const wasm = readdirSync('./src/sql').filter((f) => f.endsWith('.wasm'));
for (const f of wasm) copyFileSync(join('./src/sql', f), join(sqlOut, f));
// The bundle is this run's alone: removed when the run ends.
process.on('exit', () => rmSync(sqlOut, { recursive: true, force: true }));

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      // BOOTSTRAP_SECRET and the GOOGLE_* values are fake test values; the real ones are Worker secrets.
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: migrations,
          BOOTSTRAP_SECRET: 'test-bootstrap',
          GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.test',
          GOOGLE_CLIENT_SECRET: 'fake-google-secret',
          // The backfill starts only when a test asks (Workspace.kickBackfill / startBackfill). Task 8's
          // round 3 dropped this line with the config's rewrite: every test file's first wake then ran
          // the backfill passes beside the tests (their D1 calls landing in measured windows).
          BACKFILL_AUTOSTART: 'off',
        },
        // The suite calls far more than 180 times a minute with one token; the limit itself is
        // tested with a counting stub in place of API_LIMIT (v1-door.test.ts).
        ratelimits: { API_LIMIT: { namespace_id: '1001', simple: { limit: 1_000_000, period: 60 } } },
        workers: [
          {
            name: 'ernation-sql',
            compatibilityDate: '2026-08-22',
            modulesRoot: sqlOut,
            modules: [
              { type: 'ESModule', path: join(sqlOut, 'index.js') },
              ...wasm.map((f) => ({ type: 'CompiledWasm' as const, path: join(sqlOut, f) })),
            ],
            durableObjects: { SQL_RUNNER: { className: 'SqlRunner', useSQLite: true } },
          },
        ],
      },
    }),
  ],
  // 20 s: a page test once hit the 5 s default on a slow CI runner (1.2 s locally).
  test: { setupFiles: ['./test/apply-migrations.ts'], testTimeout: 20_000 },
});
