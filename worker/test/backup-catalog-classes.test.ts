import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import { b64url, ORIGIN, sha256Hex } from './helpers';

// Plan 9 Task 1 (F17): the catalog of the real, fully migrated local D1. Every table gets a class
// from shared/src/backup/tables.ts, so a table a later migration adds is backed up (`full`) unless
// the list names it.

// SQLite's statistics table, built from its parts (see shared/test/backup-tables.test.ts).
const STAT = (n: number) => `sqlite_stat${n}`;
/** The skip tables of this checkout (migrations 0001–0026 plus D1's and SQLite's own tables). */
const SKIP_HERE = [
  'd1_migrations', 'desktop_cancels', 'desktop_handoffs', 'login_attempts', 'oauth_grants',
  'pages_fts', 'pages_fts_config', 'pages_fts_data', 'pages_fts_docsize', 'pages_fts_idx',
  'register_quota', 'sessions', 'sqlite_sequence',
];
/** Skip tables allowed when present: D1's own (`_cf_METADATA` locally, `_cf_KV` remotely), SQLite statistics, and later plans' (Plans 7–9). */
const SKIP_LATER = ['_cf_METADATA', '_cf_KV', STAT(1), 'sqlite_stat4', 'file_uploads', 'import_keys', 'room_d1_lag', 'epoch_guard'];

describe('the backup catalog of the migrated D1', () => {
  it('every table of the migrated catalog has a class; the skip tables of this checkout are skip and every other non-virtual table except changes and history is full', async () => {
    const key = `erb_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/backup/catalog`, { headers: { authorization: `Bearer ${key}` } }),
      { ...env, BACKUP_KEY_SHA256: await sha256Hex(key) } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    const catalog = (await res.json()) as { tables: { name: string; kind: string; columns: string[]; key: string[] | null }[] };

    const schema = (await env.DB.prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'table' ORDER BY name`).all<{ name: string; sql: string }>()).results;
    expect(catalog.tables.map((t) => t.name)).toEqual(schema.map((t) => t.name));
    for (const t of catalog.tables) expect(['full', 'append', 'segment', 'skip'], t.name).toContain(t.kind);

    const skip = catalog.tables.filter((t) => t.kind === 'skip').map((t) => t.name);
    expect(skip).toEqual(expect.arrayContaining(SKIP_HERE));
    for (const name of skip) expect([...SKIP_HERE, ...SKIP_LATER], name).toContain(name);

    const virtual = new Set(schema.filter((t) => /^CREATE VIRTUAL TABLE/i.test(t.sql)).map((t) => t.name));
    expect([...virtual]).toEqual(['pages_fts']);
    for (const t of catalog.tables) {
      if (virtual.has(t.name) || skip.includes(t.name)) continue;
      const want = t.name === 'changes' ? 'append' : t.name === 'history' ? 'segment' : 'full';
      expect(t.kind, t.name).toBe(want);
      // Every copied table has its columns and a paging key (null only for a table without a PRIMARY KEY).
      expect(t.columns.length, t.name).toBeGreaterThan(0);
      expect(t.key, t.name).not.toBeNull();
    }
    expect(catalog.tables.filter((t) => t.kind === 'full').map((t) => t.name)).toEqual(
      expect.arrayContaining(['users', 'pages', 'teamspaces', 'acl_grants', 'files', 'file_shards', 'meta', 'purged_rows', 'databases', 'linked_views', 'comment_threads', 'comments', 'notifications', 'room_purge_queue']),
    );
  });
});
