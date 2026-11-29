import { defineConfig, devices } from '@playwright/test';

// e2e: Chromium against `wrangler dev` with a fresh local D1 (e2e/serve.mjs).
// One command: `npm run e2e`.
const port = Number(process.env.E2E_PORT ?? 8799);

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 5_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'e2e/.report' }]] : 'list',
  outputDir: 'e2e/.results',
  use: {
    baseURL: `http://localhost:${port}`,
    trace: 'retain-on-failure',
    viewport: { width: 1280, height: 800 },
    ...devices['Desktop Chrome'],
  },
  // shell.spec.ts bootstraps the workspace (owner, member, the Genel teamspace); share.spec.ts and settings.spec.ts sign those people in.
  projects: [
    { name: 'shell', testMatch: 'shell.spec.ts', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    { name: 'share', testMatch: 'share.spec.ts', dependencies: ['shell'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // settings.spec.ts (Task 13) changes roles, passwords and disables an account: it runs last.
    { name: 'settings', testMatch: 'settings.spec.ts', dependencies: ['share'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
  ],
  webServer: {
    command: 'node e2e/serve.mjs',
    url: `http://localhost:${port}/api/health`,
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: 'ignore',
    stderr: 'pipe',
  },
});
