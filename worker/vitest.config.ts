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
          // The backfill starts only when a test asks (Workspace.kickBackfill / startBackfill).
          BACKFILL_AUTOSTART: 'off',
        },
        // The suite calls far more than 180 times a minute with one token; the limit itself is
        // tested with a counting stub in place of API_LIMIT (v1-door.test.ts).
        ratelimits: { API_LIMIT: { namespace_id: '1001', simple: { limit: 1_000_000, period: 60 } } },
      },
    }),
  ],
  // 20 s: a page test once hit the 5 s default on a slow CI runner (1.2 s locally).
  test: { setupFiles: ['./test/apply-migrations.ts'], testTimeout: 20_000 },
});
