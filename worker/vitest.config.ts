import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

const migrations = await readD1Migrations('./migrations');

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
        },
      },
    }),
  ],
  test: { setupFiles: ['./test/apply-migrations.ts'] },
});
