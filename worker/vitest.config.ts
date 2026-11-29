import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

const migrations = await readD1Migrations('./migrations');

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      // BOOTSTRAP_SECRET is a fake test value; the real one is a Worker secret.
      miniflare: { bindings: { TEST_MIGRATIONS: migrations, BOOTSTRAP_SECRET: 'test-bootstrap' } },
    }),
  ],
  test: { setupFiles: ['./test/apply-migrations.ts'] },
});
