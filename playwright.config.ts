import { defineConfig, devices } from '@playwright/test';

// e2e: Chromium against `wrangler dev` with a fresh local D1 (e2e/serve.mjs).
// One command: `npm run e2e`.
const port = Number(process.env.E2E_PORT ?? 8799);
// E2E_WEBKIT=1 adds the phone specs on WebKit with iPhone emulation (CI's e2e-webkit job); the four e2e shards install Chromium only.
const webkit = process.env.E2E_WEBKIT === '1';

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 5_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'e2e/.report' }]] : 'list',
  outputDir: process.env.E2E_OUTPUT ?? 'e2e/.results',
  use: {
    baseURL: `http://localhost:${port}`,
    trace: 'retain-on-failure',
    viewport: { width: 1280, height: 800 },
    ...devices['Desktop Chrome'],
    // A Turkish browser: the specs read the Turkish interface (the language follows the browser
    // until an account picks one, Task 15); i18n.spec.ts opens English browsers itself.
    locale: 'tr-TR',
  },
  // shell.spec.ts bootstraps the workspace (owner, member, the Genel teamspace); share.spec.ts and settings.spec.ts sign those people in.
  // shell → share → settings → i18n → mcp → signup is one chain: each step builds on the people and settings the step before
  // it left. editor and database hang off its end and do not depend on each other (every file of theirs makes its own
  // teamspace), so they are the leaves CI shards: `--shard=i/n` runs a project's dependencies in full in every shard and splits
  // only the projects nothing depends on (.github/workflows/ci.yml). A new spec project depends on 'signup' to be sharded too.
  projects: [
    { name: 'shell', testMatch: 'shell.spec.ts', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    { name: 'share', testMatch: 'share.spec.ts', dependencies: ['shell'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // settings.spec.ts (Task 13) changes roles, passwords and disables an account: it runs after share.
    { name: 'settings', testMatch: 'settings.spec.ts', dependencies: ['share'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // i18n.spec.ts (Task 15) switches the owner to English and back; English browsers for the rest.
    { name: 'i18n', testMatch: 'i18n.spec.ts', dependencies: ['settings'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // mcp.spec.ts (Task 17): the AI connector's OAuth flow as the owner, after the owner is back in Turkish.
    { name: 'mcp', testMatch: 'mcp.spec.ts', dependencies: ['i18n'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // signup.spec.ts (plan 2, Task 4): self sign-up, approval and rejection, closing sign-up, the legal pages.
    { name: 'signup', testMatch: 'signup.spec.ts', dependencies: ['mcp'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // editor*.spec.ts (plan 3): the live page editor with two people (owner and member) in two browsers.
    { name: 'editor', testMatch: /editor.*\.spec\.ts/, dependencies: ['signup'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // database*.spec.ts (plan 4, P4-R26): databases, versions and duplicates. In one unsharded run they still follow the
    // editor's specs (projects run in this order); they need nothing of them.
    { name: 'database', testMatch: /database.*\.spec\.ts/, dependencies: ['signup'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // collab*.spec.ts (plan 6): comments, search, templates, import/export and the button block; a leaf off 'signup' so CI shards it.
    { name: 'collab', testMatch: /collab.*\.spec\.ts/, dependencies: ['signup'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // polish*.spec.ts (plan 6 Task 13): the smoke's UI findings (narrow settings, Home "Yeni sayfa", sidebar context menu,
    // the trash banner, the first "/", an inline database's new row, a board's Status); a leaf off 'signup'.
    { name: 'polish', testMatch: /polish.*\.spec\.ts/, dependencies: ['signup'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // api-*.spec.ts (plan 7): access token capabilities, the /v1 door; a leaf off 'signup'.
    { name: 'api', testMatch: /\/api-[^/]*\.spec\.ts$/, dependencies: ['signup'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // import-*.spec.ts (plan 8): the Notion import's lock and settings (Task 1) and its people (Task 2: placeholders, "Davet et", claiming); a leaf off 'signup'.
    { name: 'import', testMatch: /\/import-[^/]*\.spec\.ts$/, dependencies: ['signup'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // rooms-epoch.spec.ts (plan 8 Task 5): a device copy of another rooms epoch is dropped before it syncs; a leaf off 'signup'.
    { name: 'rooms', testMatch: /(rooms-epoch|rewind)\.spec\.ts$/, dependencies: ['signup'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    // phone-*.spec.ts (mobile web plan): the phone layout in Chromium emulating a Pixel 7; a leaf off 'signup' so CI shards it.
    // Named phone-* so the editor and database regexes above never match them.
    { name: 'phone', testMatch: /\/phone-[^/]*\.spec\.ts$/, dependencies: ['signup'], use: { ...devices['Pixel 7'], locale: 'tr-TR' } },
    // The same phone specs on WebKit (iPhone 14), only when E2E_WEBKIT=1. The chain shell → … → signup still runs in Chromium.
    ...(webkit
      ? [
          {
            name: 'phone-webkit',
            testMatch: /\/phone-[^/]*\.spec\.ts$/,
            dependencies: ['signup'],
            use: { ...devices['iPhone 14'], locale: 'tr-TR' },
            // Linux WebKit's iPhone emulation drops a tap or a focus now and then, a different test each run;
            // one retry there (only on CI). A test that fails twice still fails the job.
            retries: process.env.CI ? 1 : 0,
          },
        ]
      : []),
    // backups.spec.ts (plan 9 Task 3): Ayarlar › Yedekler, backup alerts in the Inbox, the permanent delete's backup line; a leaf off 'signup'.
    { name: 'backups', testMatch: /\/backups\.spec\.ts$/, dependencies: ['signup'], use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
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
