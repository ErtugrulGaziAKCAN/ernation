import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // test/fake-target.ts runs on node:sqlite, which Node 22 (CI) still flags as experimental on import.
    execArgv: ['--disable-warning=ExperimentalWarning'],
    // The retention and mirror suites run several whole nights (age, tar, the fake stores) per test; with
    // every file in parallel one can pass vitest's 5 s default.
    testTimeout: 30_000,
  },
});
