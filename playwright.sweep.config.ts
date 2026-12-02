import { defineConfig, devices } from '@playwright/test';

// The app-wide UI sweep (`npm run sweep`, e2e/sweep): its own fresh local D1
// through e2e/serve.mjs, one seeded workspace (seed.setup.ts), then every
// screen × matrix cell (sweep.spec.ts). SWEEP_MATRIX=reduced runs one size;
// SWEEP_SLICE=k/n one n-th of the screens (e2e/sweep/select.ts: CI's shards).
// Output: e2e/.sweep (screenshots, results, index.html).
// SWEEP_MERGE=1 is CI's merge of the shards' results already copied into
// e2e/.sweep/results: no server, no seed, no wipe; merge.spec.ts proves they
// cover every screen in every cell and the summary tiles them all.
const port = Number(process.env.E2E_PORT ?? 8799);
const merge = process.env.SWEEP_MERGE === '1';

export default defineConfig({
  testDir: 'e2e/sweep',
  fullyParallel: true,
  workers: Number(process.env.SWEEP_WORKERS ?? 4),
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: 'list',
  outputDir: process.env.E2E_OUTPUT ?? 'e2e/.results-sweep',
  globalSetup: merge ? undefined : './e2e/sweep/global-setup.ts',
  globalTeardown: './e2e/sweep/summary.ts',
  use: {
    ...devices['Desktop Chrome'],
    baseURL: `http://localhost:${port}`,
    trace: 'off',
  },
  projects: merge
    ? [{ name: 'merge', testMatch: 'merge.spec.ts' }]
    : [
        { name: 'seed', testMatch: 'seed.setup.ts' },
        { name: 'sweep', testMatch: 'sweep.spec.ts', dependencies: ['seed'] },
      ],
  webServer: merge
    ? undefined
    : {
        command: 'node e2e/serve.mjs',
        url: `http://localhost:${port}/api/health`,
        reuseExistingServer: false,
        timeout: 180_000,
        stdout: 'ignore',
        stderr: 'pipe',
      },
});
