import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { changesBody } from '../src/changes';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, type Who } from './helpers';

// D1 free plan: 5M rows read a day (spec §12, R23). An idle /api/changes poll
// must read a small constant number of rows, and /api/tree rows linear in the
// pages the caller sees, not in every page of the workspace.

let owner: Who;
let member: Who;
const others: Who[] = [];
let genel = '';
let arsiv = '';
let database = '';
let nested = '';

/** Rows read by one request through the real Worker (session lookup included). */
async function rowsOf(path: string, who: Who) {
  const counting = countingDb(env.DB);
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(ORIGIN + path, { headers: { cookie: who.cookie } }), { ...env, DB: counting.db } as never, ctx);
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(200);
  return { rows: counting.rowsRead(), body: (await res.json()) as Record<string, any> };
}

const top = async () => Number(await env.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first('value'));

beforeAll(async () => {
  owner = await bootstrapOwner('owner@quota.test');
  genel = await createTeamspace(owner, 'Genel', 'open');
  member = await newUser(owner, 'member@quota.test', 'member');
  for (let i = 0; i < 5; i++) others.push(await newUser(owner, `k${i}@quota.test`, 'member'));
  arsiv = await createTeamspace(owner, 'Arşiv', 'closed');
  // What the member sees: 10 pages in the open default teamspace.
  for (let i = 0; i < 9; i++) await insertPage({ title: `Görünür ${i}`, createdBy: owner.id, teamspace: genel });
  // ...and a database whose 500 rows live in its views, not in the sidebar tree (I2).
  database = await insertPage({ title: 'Görevler', createdBy: owner.id, teamspace: genel });
  await env.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(database).run();
  // What the member does not see: 890 pages in a closed teamspace (200 with their own
  // permissions, shared with two other people each) and 100 private pages of the owner
  // (20 shared with someone).
  const now = Date.now();
  const uuid = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;
  const bulk = (n: number, kind: string, spaceId: string, acl: string) =>
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
       SELECT ${uuid}, ?3, ?2, ?2, ?3, ?4, 'Gizli ' || i, 'gizli ' || i, '', ?5, ?6, ?5, ?6 FROM n`,
    ).bind(n, kind, spaceId, acl, owner.id, now);
  await env.DB.batch([
    bulk(890, 'teamspace', arsiv, `t:${arsiv}`),
    bulk(100, 'private', owner.id, `p:${owner.id}`),
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
       SELECT ${uuid}, ?1, 'database', 'row', 'teamspace', ?2, ?3, 'Görev ' || i, 'gorev ' || i, '', ?4, ?5, ?4, ?5 FROM n`,
    ).bind(database, genel, `t:${genel}`, owner.id, now),
  ]);
  await env.DB.batch([
    env.DB.prepare(`UPDATE pages SET perm_custom = 1, acl_id = 'c:' || id WHERE rid IN (SELECT rid FROM pages WHERE space_id = ?1 LIMIT 200)`).bind(arsiv),
    env.DB.prepare(`UPDATE pages SET perm_custom = 1, acl_id = 'c:' || id WHERE rid IN (SELECT rid FROM pages WHERE space_kind = 'private' AND space_id = ?1 LIMIT 20)`).bind(owner.id),
    ...[others[0]!, others[1]!].map((o) =>
      env.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) SELECT acl_id, ?1, 'edit' FROM pages WHERE perm_custom = 1`).bind(`u:${o.id}`),
    ),
    env.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) SELECT acl_id, 'u:' || ?1, 'full' FROM pages WHERE perm_custom = 1 AND space_kind = 'private'`).bind(owner.id),
    // 3,000 old changes the member cannot read.
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
       INSERT INTO changes (seq, page_id, kind, acl_id, actor_id, at)
       SELECT (SELECT MAX(seq) FROM changes) + i, '', 'update', ?1, ?2, ?3 FROM n`,
    ).bind(`t:${arsiv}`, owner.id, now),
    env.DB.prepare(`UPDATE meta SET value = CAST((SELECT MAX(seq) FROM changes) AS TEXT) WHERE key = 'seq'`),
  ]);
  // A nested tree only the owner sees (a teamspace page, 49 children, 3 grandchildren each: 197
  // pages, all but one under a page as in a real workspace), and a page with a child below one of
  // the database's rows (spec §17: not in the sidebar).
  nested = await createTeamspace(owner, 'İç içe', 'closed');
  const top = await insertPage({ title: 'Kök', createdBy: owner.id, teamspace: nested });
  const children = (parent: string, n: number, underRow: number) =>
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, under_row)
       SELECT ${uuid}, p.id, 'page', p.space_kind, p.space_id, p.acl_id, 'Alt ' || i, 'alt ' || i, '', ?3, ?4, ?3, ?4, ?5 FROM n, pages p WHERE p.id = ?1`,
    ).bind(parent, n, owner.id, now, underRow);
  await children(top, 49, 0).run();
  await env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3)
     INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
     SELECT ${uuid}, c.id, 'page', c.space_kind, c.space_id, c.acl_id, 'Torun ' || i, 'torun ' || i, '', ?2, ?3, ?2, ?3 FROM n, pages c WHERE c.parent_id = ?1`,
  ).bind(top, owner.id, now).run();
  const aRow = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? LIMIT 1`).bind(database).first<string>('id'))!;
  await children(aRow, 1, 1).run();
  const underRow = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ?`).bind(aRow).first<string>('id'))!;
  await children(underRow, 1, 1).run();
  expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE kind <> 'row'`).first('n')).toBe(1199);
});

describe('D1 rows read', () => {
  it('an idle /api/changes poll reads a small constant number of rows', async () => {
    const since = await top();
    const r = await rowsOf(`/api/changes?since=${since}`, member);
    expect(r.body).toMatchObject({ seq: since, more: false, changes: [] });
    // The changes query itself: the two meta rows (the other 3 are the session lookup).
    const body = countingDb(env.DB);
    await changesBody(body.db, member.id, since);
    expect(body.rowsRead()).toBeLessThanOrEqual(2);
    expect(r.rows).toBeLessThanOrEqual(5);
  });

  it('/api/tree reads rows in proportion to the pages the caller sees', async () => {
    const r = await rowsOf('/api/tree', member);
    // 9 pages and the database; its 500 rows are neither listed nor read.
    expect(r.body.pages).toHaveLength(10);
    expect(r.body.pages.map((p: { id: string }) => p.id)).toContain(database);
    expect(r.body.pages.some((p: { kind: string }) => p.kind === 'row')).toBe(false);
    expect(r.rows).toBeLessThan(100);
    // The owner sees 997 of them (not the 200 restricted to two others, nor the 2 below a row),
    // 197 of them nested: still a few rows per page, and no lookup per nested page (pages.under_row).
    const all = await rowsOf('/api/tree', owner);
    expect(all.body.pages).toHaveLength(997);
    expect(all.rows).toBeLessThan(all.body.pages.length * 3);
    // Measured (spec §12): member 74, owner 2,591. Looking the parent up per page read 2,791.
  });

  it('a poll that finds a new change reads the new rows, not the whole log or every grant', async () => {
    const since = await top();
    const res = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: genel }, title: 'Yeni' });
    expect(res.status).toBe(201);
    const r = await rowsOf(`/api/changes?since=${since}`, member);
    expect(r.body.changes.map((c: { kind: string }) => c.kind)).toEqual(['create']);
    expect(r.rows).toBeLessThan(80);
  });
});
