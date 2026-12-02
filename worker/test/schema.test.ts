import { env } from 'cloudflare:test';
import { normalizeForSearch } from '@ernation/shared';
import { describe, expect, it } from 'vitest';

const TABLES = [
  'users', 'invites', 'sessions', 'api_tokens', 'teamspaces', 'teamspace_members', 'pages',
  'acl_grants', 'favorites', 'databases', 'comment_threads', 'comments', 'notifications', 'changes', 'history',
  'files', 'pages_fts', 'meta', 'oauth_grants', 'register_quota', 'room_purge_queue', 'desktop_cancels',
];
const U = '00000000-0000-4000-8000-000000000001';

async function names(type: string) {
  const r = await env.DB.prepare('SELECT name FROM sqlite_master WHERE type = ?').bind(type).all<{ name: string }>();
  return r.results.map((x) => x.name);
}
function page(id: string, title: string, text = '') {
  return env.DB.prepare(
    `INSERT INTO pages (id, parent_kind, kind, space_kind, space_id, acl_id, title, content_text, search_title, search_body, created_by, created_at, edited_by, edited_at)
     VALUES (?, 'teamspace', 'page', 'teamspace', 'ts', 't:ts', ?, ?, ?, ?, ?, 1, ?, 1)`,
  ).bind(id, title, text, normalizeForSearch(title), normalizeForSearch(text), U, U);
}
async function search(q: string) {
  const r = await env.DB.prepare('SELECT rowid FROM pages_fts WHERE pages_fts MATCH ?').bind(normalizeForSearch(q)).all();
  return r.results.length;
}

describe('schema', () => {
  it('creates every table', async () => {
    const have = await names('table');
    for (const t of TABLES) expect(have, t).toContain(t);
  });

  it('creates the required indexes', async () => {
    const have = await names('index');
    for (const i of [
      'idx_pages_parent', 'idx_pages_acl', 'idx_pages_trashed', 'idx_changes_acl_seq',
      'idx_acl_grants_principal', 'idx_teamspace_members_user', 'idx_sessions_user', 'notifications_user', 'notifications_page',
      'comment_threads_page', 'comments_thread', 'comments_page',
      'idx_pages_private_custom', 'idx_pages_tree', 'idx_oauth_grants_user', 'history_page_at', 'files_page',
    ]) expect(have, i).toContain(i);
    // changes.seq is the primary key; a second index on it only costs writes (0006).
    expect(have).not.toContain('idx_changes_seq');
    // 0023 rebuilt the comment and notification tables (P6-R4): 0001's indexes are gone with them.
    expect(have).not.toContain('idx_notifications_user_read');
    expect(have).not.toContain('idx_comments_page');
  });

  it('keeps version snapshots as gzip Yjs blobs with their editors (0011), a restore its source time (0015)', async () => {
    const cols = (await env.DB.prepare('SELECT name, type, "notnull" AS nn FROM pragma_table_info(?)').bind('history').all<{ name: string; type: string; nn: number }>()).results;
    expect(cols.map((c) => [c.name, c.type, c.nn])).toEqual([
      ['id', 'TEXT', 0], ['page_id', 'TEXT', 1], ['at', 'INTEGER', 1], ['actors', 'TEXT', 1], ['kind', 'TEXT', 1],
      ['restored_from', 'TEXT', 0], ['snapshot', 'BLOB', 1], ['bytes', 'INTEGER', 1], ['restored_from_at', 'INTEGER', 0],
      ['format', 'TEXT', 1],
    ]);
    const bad = env.DB.prepare(`INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes) VALUES ('h1', 'p', 1, '[]', 'manual', x'00', 1)`);
    await expect(bad.run()).rejects.toThrow(/CHECK/);
  });

  it('keeps database versions, unique ids and row freshness stamps (0018), with the row triggers', async () => {
    const colsOf = async (table: string) =>
      (await env.DB.prepare('SELECT name, type, "notnull" AS nn FROM pragma_table_info(?)').bind(table).all<{ name: string; type: string; nn: number }>()).results
        .map((c) => [c.name, c.type, c.nn]);
    const dbCols = await colsOf('databases');
    for (const c of [['version', 'INTEGER', 1], ['schema_version', 'INTEGER', 1], ['synced', 'TEXT', 1], ['uid_prefix', 'TEXT', 0]]) expect(dbCols).toContainEqual(c);
    const pageCols = await colsOf('pages');
    for (const c of [['dbv', 'INTEGER', 1], ['unique_num', 'INTEGER', 0], ['props_edited_at', 'INTEGER', 0]]) expect(pageCols).toContainEqual(c);
    const indexes = await names('index');
    for (const i of ['databases_uid_prefix', 'pages_rows_dbv', 'pages_unique_num']) expect(indexes, i).toContain(i);
    const triggers = await names('trigger');
    for (const t of ['rows_version_ai', 'rows_version_au', 'databases_schema_version']) expect(triggers, t).toContain(t);
    const bad = env.DB.prepare(`INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes, format) VALUES ('h2', 'p', 1, '[]', 'auto', x'00', 1, 'other')`);
    await expect(bad.run()).rejects.toThrow(/CHECK/);
  });

  it('files carry their Files shard (0016): a row without one is shard 0, the original object; file_shards keeps bytes per shard', async () => {
    const cols = (await env.DB.prepare('SELECT name, type, "notnull" AS nn, dflt_value AS d FROM pragma_table_info(?)').bind('files').all<{ name: string; type: string; nn: number; d: string | null }>()).results;
    expect(cols.find((c) => c.name === 'shard')).toEqual({ name: 'shard', type: 'INTEGER', nn: 1, d: '0' });
    const shardCols = (await env.DB.prepare('SELECT name, type, pk FROM pragma_table_info(?)').bind('file_shards').all<{ name: string; type: string; pk: number }>()).results;
    // full_bytes (0017, N7): the shard's D1 bytes when its object said it is full; NULL while it takes files.
    expect(shardCols.map((c) => [c.name, c.type, c.pk])).toEqual([['shard', 'INTEGER', 1], ['bytes', 'INTEGER', 0], ['full_bytes', 'INTEGER', 0]]);
    // An insert that names no shard (the Worker before this migration) lands in shard 0.
    await env.DB.prepare(`INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at) VALUES ('f-eski', 'p', 'a', 'b', 1, 1, 'u', 1)`).run();
    expect(await env.DB.prepare(`SELECT shard FROM files WHERE id = 'f-eski'`).first('shard')).toBe(0);
    await env.DB.prepare(`DELETE FROM files WHERE id = 'f-eski'`).run();
    expect(await env.DB.prepare('SELECT shard FROM file_shards WHERE shard = 0').first('shard')).toBe(0);
  });

  it('keeps the page body’s own edit time and editor, apart from edited_at (0012)', async () => {
    const cols = (await env.DB.prepare('SELECT name, type, "notnull" AS nn FROM pragma_table_info(?)').bind('pages').all<{ name: string; type: string; nn: number }>()).results;
    expect(cols.filter((c) => c.name.startsWith('content_edited')).map((c) => [c.name, c.type, c.nn])).toEqual([
      ['content_edited_at', 'INTEGER', 0], ['content_edited_by', 'TEXT', 0],
    ]);
  });

  it('keeps the page style, small text and full width per page (0013)', async () => {
    const cols = (await env.DB.prepare('SELECT name, type, "notnull" AS nn, dflt_value AS d FROM pragma_table_info(?)').bind('pages').all<{ name: string; type: string; nn: number; d: string }>()).results;
    expect(cols.filter((c) => ['font', 'small_text', 'full_width'].includes(c.name)).map((c) => [c.name, c.type, c.nn, c.d])).toEqual([
      ['font', 'TEXT', 1, "'default'"], ['small_text', 'INTEGER', 1, '0'], ['full_width', 'INTEGER', 1, '0'],
    ]);
    await page('p-font', 'x').run();
    await expect(env.DB.prepare(`UPDATE pages SET font = 'comic' WHERE id = 'p-font'`).run()).rejects.toThrow(/CHECK/);
    expect((await env.DB.prepare(`UPDATE pages SET font = 'serif' WHERE id = 'p-font'`).run()).success).toBe(true);
  });

  it('indexes files by page and seeds the file quota meta rows (0014)', async () => {
    const cols = (await env.DB.prepare('SELECT name FROM pragma_index_info(?)').bind('files_page').all<{ name: string }>()).results;
    expect(cols.map((c) => c.name)).toEqual(['page_id']);
    const rows = await env.DB.prepare(`SELECT key, value FROM meta WHERE key IN ('files_bytes', 'max_file_mb') ORDER BY key`).all();
    expect(rows.results).toEqual([{ key: 'files_bytes', value: '0' }, { key: 'max_file_mb', value: '20' }]);
  });

  it('seeds meta epoch and seq', async () => {
    const rows = await env.DB.prepare('SELECT key, value FROM meta').all<{ key: string; value: string }>();
    const m = Object.fromEntries(rows.results.map((r) => [r.key, r.value]));
    expect(m.epoch).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(m.seq).toBe('0');
  });

  it('rejects values outside the enums', async () => {
    const bad = (sql: string, ...b: unknown[]) => env.DB.prepare(sql).bind(...b).run();
    await expect(bad(`INSERT INTO users (id,email,name,role,created_at) VALUES ('x','a@b.c','n','god',1)`)).rejects.toThrow(/CHECK/);
    await expect(bad(`INSERT INTO teamspaces (id,name,access,created_by,created_at) VALUES ('x','n','secret','u',1)`)).rejects.toThrow(/CHECK/);
    await expect(bad(`INSERT INTO acl_grants (acl_id,principal,level) VALUES ('t:x','w','admin')`)).rejects.toThrow(/CHECK/);
    await page('p-bad', 'x').run();
    await expect(bad(`UPDATE pages SET kind='nonsense' WHERE id='p-bad'`)).rejects.toThrow(/CHECK/);
  });

  it('treats emails case-insensitively', async () => {
    await env.DB.prepare(`INSERT INTO users (id,email,name,role,created_at) VALUES ('u1','Ada@Example.com','A','member',1)`).run();
    await expect(env.DB.prepare(`INSERT INTO users (id,email,name,role,created_at) VALUES ('u2','ada@example.com','B','member',1)`).run()).rejects.toThrow(/UNIQUE/);
  });
});

describe('pages_fts', () => {
  it('finds a Turkish title with emoji by its lower-case query', async () => {
    await page('p-fts1', 'İş Ağacı 🧪').run();
    expect(await search('"iş ağacı"')).toBeGreaterThan(0);
    expect(await search('iş ağacı')).toBeGreaterThan(0);
    expect(await search('is agaci')).toBeGreaterThan(0);
    expect(await search('İŞ AĞACI')).toBeGreaterThan(0);
  });

  it('finds Kırmızı by all four Turkish spellings', async () => {
    await page('p-fts3', 'Kırmızı').run();
    for (const q of ['kırmızı', 'kirmizi', 'KIRMIZI', 'KİRMİZİ']) expect(await search(q), q).toBe(1);
  });

  it('stays in sync on update and delete', async () => {
    await page('p-fts2', 'Eski başlık', 'gövde metni').run();
    expect(await search('eski')).toBe(1);
    await env.DB.prepare(`UPDATE pages SET title='Yeni ad', content_text='başka', search_title=?, search_body=? WHERE id='p-fts2'`)
      .bind(normalizeForSearch('Yeni ad'), normalizeForSearch('başka')).run();
    expect(await search('eski')).toBe(0);
    expect(await search('yeni')).toBe(1);
    await env.DB.prepare(`DELETE FROM pages WHERE id='p-fts2'`).run();
    expect(await search('yeni')).toBe(0);
  });
});
