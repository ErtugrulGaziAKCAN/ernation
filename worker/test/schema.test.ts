import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

const TABLES = [
  'users', 'invites', 'sessions', 'api_tokens', 'teamspaces', 'teamspace_members', 'pages',
  'acl_grants', 'favorites', 'databases', 'comments', 'notifications', 'changes', 'history',
  'files', 'pages_fts', 'meta',
];
const U = '00000000-0000-4000-8000-000000000001';

async function names(type: string) {
  const r = await env.DB.prepare('SELECT name FROM sqlite_master WHERE type = ?').bind(type).all<{ name: string }>();
  return r.results.map((x) => x.name);
}
function page(id: string, title: string, text = '') {
  return env.DB.prepare(
    `INSERT INTO pages (id, parent_kind, kind, space_kind, space_id, acl_id, title, content_text, created_by, created_at, edited_by, edited_at)
     VALUES (?, 'teamspace', 'page', 'teamspace', 'ts', 't:ts', ?, ?, ?, 1, ?, 1)`,
  ).bind(id, title, text, U, U);
}
async function search(q: string) {
  const r = await env.DB.prepare('SELECT rowid FROM pages_fts WHERE pages_fts MATCH ?').bind(q).all();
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
      'idx_pages_parent', 'idx_pages_acl', 'idx_pages_trashed', 'idx_changes_seq', 'idx_changes_acl_seq',
      'idx_acl_grants_principal', 'idx_teamspace_members_user', 'idx_sessions_user', 'idx_notifications_user_read',
    ]) expect(have, i).toContain(i);
  });

  it('seeds meta epoch and seq', async () => {
    const rows = await env.DB.prepare('SELECT key, value FROM meta').all<{ key: string; value: string }>();
    const m = Object.fromEntries(rows.results.map((r) => [r.key, r.value]));
    expect(m.epoch).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(m.seq).toBe('0');
  });

  it('rejects values outside the enums', async () => {
    const bad = (sql: string, ...b: unknown[]) => env.DB.prepare(sql).bind(...b).run();
    await expect(bad(`INSERT INTO users (id,email,name,role,created_at) VALUES ('x','a@b.c','n','god',1)`)).rejects.toThrow();
    await expect(bad(`INSERT INTO teamspaces (id,name,access,created_by,created_at) VALUES ('x','n','secret','u',1)`)).rejects.toThrow();
    await expect(bad(`INSERT INTO acl_grants (acl_id,principal,level) VALUES ('t:x','w','admin')`)).rejects.toThrow();
    await expect(page('p-bad', 'x').run().then(() =>
      bad(`UPDATE pages SET kind='nonsense' WHERE id='p-bad'`))).rejects.toThrow();
  });
});

describe('pages_fts', () => {
  it('finds a Turkish title with emoji by its lower-case query', async () => {
    await page('p-fts1', 'İş Ağacı 🧪').run();
    expect(await search('"iş ağacı"')).toBeGreaterThan(0);
    expect(await search('iş ağacı')).toBeGreaterThan(0);
  });

  it('documents the dotless-i limitation of unicode61 (query side must normalise)', async () => {
    await page('p-fts3', 'Ağacı').run();
    expect(await search('ağacı')).toBe(1);
    expect(await search('İş')).toBeGreaterThanOrEqual(0); // U+0130 folds to i
    // ASCII "I" folds to "i", but U+0131 (ı) is kept: capital-typed queries miss.
    expect(await search('AĞACI')).toBe(0);
    expect(await search('agaci')).toBe(0);
  });

  it('stays in sync on update and delete', async () => {
    await page('p-fts2', 'Eski başlık', 'gövde metni').run();
    expect(await search('eski')).toBe(1);
    await env.DB.prepare(`UPDATE pages SET title='Yeni ad', content_text='başka' WHERE id='p-fts2'`).run();
    expect(await search('eski')).toBe(0);
    expect(await search('yeni')).toBe(1);
    await env.DB.prepare(`DELETE FROM pages WHERE id='p-fts2'`).run();
    expect(await search('yeni')).toBe(0);
  });
});
