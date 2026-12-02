import { applyD1Migrations, env } from 'cloudflare:test';

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
// A fresh test database has nothing written before migration 0022, so the search backfill
// (databases/backfill.ts) has nothing to do: marked done, a Workspace DO's wake never starts it in
// the middle of another test's measurement. backfill.test.ts sets it back to run it.
await env.DB.prepare(`UPDATE meta SET value = 'done' WHERE key = 'backfill'`).run();
