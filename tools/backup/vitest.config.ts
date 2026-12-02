import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // test/fake-target.ts runs on node:sqlite, which Node 22 (CI) still flags as experimental on import.
    execArgv: ['--disable-warning=ExperimentalWarning'],
  },
});
