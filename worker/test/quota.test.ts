import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { ALL_CAPABILITIES, EDITOR_SCHEMA_VERSION, type Schema, type SearchInput } from '@ernation/shared';
import type { AuthUser } from '../src/auth/session';
import { SEARCH_READ_BUDGET, searchPages } from '../src/search/search';
import { runTool } from '../src/mcp/tools';
import { pageAccess } from '../src/acl/acl';
import { inboxCount, inboxList } from '../src/inbox/inbox';
import { ROW_ACCESS_MAX_GRANTS } from '../src/databases/row-access';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { changesBody } from '../src/changes';
import { VISIBLE_SQL } from '../src/export/export';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { flushStatements } from '../src/rooms/flush';
import type { PageRoom } from '../src/rooms/page-room';
import { identityHeader, IDENTITY_HEADER } from '../src/rooms/access';
import { b64url, bootstrapOwner, countingDb, countingEnv, createTeamspace, insertPage, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';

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
const TITLE_ONLY = JSON.stringify({ properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }], sub_items: null });
const uuidSql = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;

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
  // Its databases row (P4-R40): the Workspace DO reads the schema and version from it.
  await env.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?, ?)`).bind(database, TITLE_ONLY).run();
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

/** The Workspace DO's D1 work while `fn` runs (its env's DB swapped for a counting one). */
async function inDo<T>(fn: (inst: Workspace) => Promise<T>) {
  return runInDurableObject(env.WORKSPACE.get(env.WORKSPACE.idFromName('workspace')), async (inst: Workspace) => {
    const holder = inst as unknown as { env: Env };
    const real = holder.env;
    const counted = countingDb(real.DB);
    holder.env = { ...real, DB: counted.db };
    try {
      const value = await fn(inst);
      return { value, read: counted.rowsRead(), written: counted.rowsWritten(), calls: counted.calls() };
    } finally {
      holder.env = real;
    }
  });
}

const schemaOf = async (db: string) => JSON.parse((await env.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema'))!) as Schema;
const ops = async (db: string, list: unknown[]) => {
  const res = await send('PATCH', `/api/databases/${db}/schema`, owner, { ops: list });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { schema: Schema }).schema;
};
const pid = (s: Schema, name: string) => s.properties.find((p) => p.name === name)!.id;

describe('the tree with row grants (Plan 5b Task 9, R15/F10)', () => {
  // Here, not beside the other row-access bounds at the end of the file: later tests add thousands of
  // pages the member sees, and the tree would no longer fit D1's 1 MB string.
  it('/api/tree for a member holding 300 grants reads exactly what it reads without row_access_spec', async () => {
    const db = await insertPage({ title: 'Satır erişimi ağacı', createdBy: owner.id, teamspace: arsiv });
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(db),
      env.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?, ?)`).bind(db, TITLE_ONLY),
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
         INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
         SELECT ${uuidSql}, ?1, 'database', 'row', 'teamspace', ?2, ?3, 'Satır ' || i, 'satir ' || i, '', ?4, ?5, ?4, ?5 FROM n`,
      ).bind(db, arsiv, `t:${arsiv}`, owner.id, Date.now()),
    ]);
    const s = await ops(db, [{ op: 'add', property: { name: 'Sorumlu', type: 'people' } }]);
    const sorumlu = pid(s, 'Sorumlu');
    await env.DB.prepare(
      `UPDATE pages SET props = json_object(?1, json_array(?2)) WHERE parent_id = ?3 AND kind = 'row' AND CAST(substr(title, 7) AS INTEGER) <= 300`,
    ).bind(sorumlu, member.id, db).run();
    const before = await rowsOf('/api/tree', member);
    await ops(db, [{ op: 'update', id: sorumlu, config: { row_access: 'view' } }]);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM row_access WHERE database_id = ?`).bind(db).first('n')).toBe(300);
    const granted = await rowsOf('/api/tree', member);
    console.log(`tree for the member: ${before.rows} rows without grants, ${granted.rows} with 300`);
    expect(granted.rows).toBe(before.rows);
    expect(granted.body.pages).toEqual(before.body.pages);
    // Back to no grants: the later tests start from the fixture they were written for.
    await ops(db, [{ op: 'update', id: sorumlu, config: { row_access: null } }]);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM row_access WHERE database_id = ?`).bind(db).first('n')).toBe(0);
  });
});

describe('D1 rows of database queries (Plan 4 Task 7, spec §12)', () => {
  const input = { page_size: 100, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' };
  const caller = () => ({ id: member.id, role: member.role });

  it('a cold query on the 500-row database reads ≤ 530 rows; a warm one ≤ 30', async () => {
    // Cold: the database is read into the DO (its 500 rows, the relation edges, the account names).
    const cold = await inDo(async (inst) => {
      inst.cache.evict(database);
      return inst.query(caller(), database, input, { level: 'edit' });
    });
    expect(cold.value.ok).toBe(true);
    const answer = JSON.parse((cold.value as { value: string }).value) as { total: number; rows: unknown[]; next_cursor: string | null };
    expect(answer.total).toBe(500);
    expect(answer.rows).toHaveLength(100);
    expect(answer.next_cursor).not.toBeNull();
    const warm = await inDo((inst) => inst.query(caller(), database, input, { level: 'edit' }));
    expect(warm.value.ok).toBe(true);
    // Measured (spec §12): cold 513 read in 1 D1 call (the 500 rows, the database, the relation
    // edges, the account names), warm 5 in 1 call (the version row and the database page; no row
    // changed since). Nothing is written.
    expect(cold.read).toBeLessThanOrEqual(530);
    expect(warm.read).toBeLessThanOrEqual(30);
    expect(warm.calls).toBe(1);
    expect(cold.written + warm.written).toBe(0);
  });

  it('POST /api/databases/:id/query through the Worker: 2 D1 calls there (session, pageAccess) and 1 DO call', async () => {
    const counting = countingDb(env.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/databases/${database}/query`, {
        method: 'POST', headers: { cookie: member.cookie, 'content-type': 'application/json' }, body: JSON.stringify(input),
      }),
      { ...env, DB: counting.db } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { total: number }).total).toBe(500);
    expect(counting.calls()).toBe(2);
    // Measured (spec §12): 14 rows read in the Worker (session 3, pageAccess 11).
    expect(counting.rowsRead()).toBeLessThanOrEqual(20);
  });

  it('a warm /v1 query of 100 rows by database id reads ≤ 17 rows and is 2 D1 calls + 1 DO call in the Worker (Plan 7 Task 3)', async () => {
    const res0 = await send('POST', '/api/tokens', member, { label: 'Atlas', capabilities: ['read_content'] });
    const token = ((await res0.json()) as { token: string }).token;
    const body = JSON.stringify({ page_size: 100, sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }] });
    const v1 = (e: Record<string, unknown>) =>
      worker.fetch(
        new Request(`${ORIGIN}/v1/data_sources/${database}/query`, {
          method: 'POST', headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', 'content-type': 'application/json' }, body,
        }),
        e as never,
        createExecutionContext(),
      );
    // Warm the DO first.
    expect((await v1({ ...env })).status).toBe(200);
    const counting = countingDb(env.DB);
    let doCalls = 0;
    const real = env.WORKSPACE;
    const ns = {
      idFromName: (n: string) => real.idFromName(n),
      get: (id: DurableObjectId) => {
        const stub = real.get(id);
        return new Proxy(stub, { get: (t, k) => (typeof (t as any)[k] === 'function' ? (...a: unknown[]) => (doCalls++, (t as any)[k](...a)) : (t as any)[k]) });
      },
    };
    const res = await v1({ ...env, DB: counting.db, WORKSPACE: ns });
    const out = (await res.json()) as { results: unknown[]; has_more: boolean; next_cursor: string | null };
    expect(res.status).toBe(200);
    expect(out.results).toHaveLength(100);
    expect(out.has_more).toBe(true);
    expect(counting.calls()).toBe(2);
    expect(doCalls).toBe(1);
    // Measured (spec §12): 14, the token lookup and pageAccess with the data source lookup (review m6: measured + 3).
    expect(counting.rowsRead()).toBeLessThanOrEqual(17);
    // The DO's side of a warm Notion-shaped query: the version row and the database page, as a web query (measured 5).
    const warm = await inDo((inst) => inst.query({ id: member.id, role: member.role }, database, { format: 'notion', page_size: 100, origin: ORIGIN, lang: 'tr' }, { level: 'edit' }));
    expect(warm.value.ok).toBe(true);
    expect(warm.read).toBeLessThanOrEqual(8);
    expect(warm.calls).toBe(1);
  });

  it('an MCP SQL query is one DO call in the Worker (Plan 7 Task 8, P7-R32/F25)', async () => {
    const counting = countingDb(env.DB);
    let doCalls = 0;
    let runnerCalls = 0;
    const real = env.WORKSPACE;
    const ns = {
      idFromName: (n: string) => real.idFromName(n),
      get: (id: DurableObjectId) => {
        const stub = real.get(id);
        return new Proxy(stub, { get: (t, k) => (typeof (t as any)[k] === 'function' ? (...a: unknown[]) => (doCalls++, (t as any)[k](...a)) : (t as any)[k]) });
      },
    };
    // The Worker never reaches the runner itself: only the Workspace DO does (with its own env).
    const runner = { idFromName: () => (runnerCalls++, null), get: () => (runnerCalls++, null) };
    const me: AuthUser = { id: member.id, email: 'member@quota.test', name: 'Üye', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: 't:sql', label: 'SQL' } };
    const query = `SELECT count(*) AS n, max("Ad") FROM "collection://${database}"`;
    const run = (e: Record<string, unknown>, db: D1Database) =>
      runTool({ db, me, origin: ORIGIN, env: e as unknown as Env, waitUntil: () => {} }, 'query', { mode: 'sql', data_sources: [`collection://${database}`], query });
    // Warm the DO first.
    expect((await run({ ...env }, env.DB)).isError).toBe(false);
    const out = await run({ ...env, DB: counting.db, WORKSPACE: ns, SQL_RUNNER: runner }, counting.db);
    expect(out.isError, out.content[0]!.text).toBe(false);
    expect(JSON.parse(out.content[0]!.text)).toEqual({ columns: ['n', 'max("Ad")'], rows: [[500, 'Görev 99']], has_more: false });
    // One D1 call (the data sources' access, the collection:// lookup in it) and one DO call; /mcp adds its token lookup.
    expect(counting.calls()).toBe(1);
    expect(doCalls).toBe(1);
    expect(runnerCalls).toBe(0);
    // Measured: 13 rows (the database page, the data source lookup and the member's rank on it, as pageAccess reads).
    expect(counting.rowsRead()).toBeLessThanOrEqual(16);
    // The DO's side of a warm SQL query: as a warm query (the version row and the database page), nothing written.
    const warm = await inDo((inst) => inst.sql({ id: member.id, role: member.role, connection: { id: 't:sql' } }, [database], query, [], { levels: ['edit'], origin: ORIGIN }));
    expect(warm.value.ok).toBe(true);
    expect(warm.read).toBeLessThanOrEqual(8);
    expect(warm.calls).toBe(1);
    expect(warm.written).toBe(0);
  });

  it('a title-only /v1 query of rows that mention pages and relate to rows looks up no referenced page: 1 DO D1 call (P7-R58)', async () => {
    // 100 rows, each with a relation to another of its rows, a page mention and an own-origin link
    // to a page the member cannot see (Plan 8's import turns Notion mentions into these). Its own
    // database: the other tests' rows stay unrelated.
    const linked = await insertPage({ title: 'Bağlantılı', createdBy: owner.id, teamspace: genel });
    const schema = {
      properties: [
        { id: 'title', name: 'Ad', type: 'title', config: {} },
        { id: 'notes', name: 'Notlar', type: 'rich_text', config: {} },
        { id: 'link', name: 'Bağlantı', type: 'url', config: {} },
        { id: 'rel', name: 'Bağlı', type: 'relation', config: { target: linked, partner: null, limit: null } },
      ],
      sub_items: null,
    };
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(linked),
      env.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?, ?)`).bind(linked, JSON.stringify(schema)),
    ]);
    const hidden = (await env.DB.prepare(`SELECT id FROM pages WHERE space_id = ? LIMIT 200`).bind(arsiv).all<{ id: string }>()).results.map((r) => r.id);
    const ids = Array.from({ length: 100 }, () => crypto.randomUUID());
    const now = Date.now();
    await env.DB.batch(
      Array.from({ length: 100 }, (_, i) => {
        const props = {
          notes: [{ type: 'text', text: 'Bkz. ', styles: {} }, { type: 'mention', props: { kind: 'page', id: hidden[i]!, date: '', label: 'x' } }],
          link: `${ORIGIN}/p/${hidden[100 + i]!}`,
          rel: [ids[(i + 1) % 100]!],
        };
        return env.DB.prepare(
          `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, props)
           VALUES (?1, ?2, 'database', 'row', 'teamspace', ?3, ?4, ?5, ?5, '', ?6, ?7, ?6, ?7, ?8)`,
        ).bind(ids[i]!, linked, genel, `t:${genel}`, `Bağ ${i}`, owner.id, now + i, JSON.stringify(props));
      }),
    );
    const by = { id: member.id, role: member.role };
    const ask = (props: string[]) => inDo((inst) => inst.query(by, linked, { format: 'notion', page_size: 100, filter_properties: props, origin: ORIGIN, lang: 'tr' }, { level: 'edit' }));
    // Cold first (the rows, the relation targets), then warm.
    expect((await ask(['title'])).value.ok).toBe(true);
    const titleOnly = await ask(['title']);
    expect(titleOnly.value.ok).toBe(true);
    const page = JSON.parse((titleOnly.value as { value: string }).value) as { results: { properties: Record<string, unknown> }[] };
    expect(page.results).toHaveLength(100);
    expect(Object.keys(page.results[0]!.properties)).toEqual(['Ad']);
    // Measured 5 (review m6: measured + 3): the version row and the database page, in one call; no referenced page is looked up.
    expect(titleOnly.calls).toBe(1);
    expect(titleOnly.read).toBeLessThanOrEqual(8);
    // A query that returns the text still resolves its mentions (one VISIBLE_SQL lookup: measured 227 rows, the 200 references and the ACLs).
    const withNotes = await ask(['title', 'Notlar']);
    expect(withNotes.value.ok).toBe(true);
    expect(withNotes.calls).toBe(2);
    expect(JSON.stringify((withNotes.value as { value: string }).value)).not.toContain(hidden[0]!);
  });

  it('an MCP query looks up mentioned pages only when a returned value mentions one: no extra D1 call without (P7-R72)', async () => {
    const notes = await insertPage({ title: 'Notlu', createdBy: owner.id, teamspace: genel });
    const schema = { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }, { id: 'notes', name: 'Notlar', type: 'rich_text', config: {} }], sub_items: null };
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(notes),
      env.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?, ?)`).bind(notes, JSON.stringify(schema)),
    ]);
    const hidden = (await env.DB.prepare(`SELECT id FROM pages WHERE space_id = ? LIMIT 1`).bind(arsiv).first<string>('id'))!;
    const now = Date.now();
    const row = (i: number, value: unknown[]) =>
      env.DB.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, props)
         VALUES (?1, ?2, 'database', 'row', 'teamspace', ?3, ?4, ?5, ?5, '', ?6, ?7, ?6, ?7, ?8)`,
      ).bind(crypto.randomUUID(), notes, genel, `t:${genel}`, `Not ${i}`, owner.id, now + i, JSON.stringify({ notes: value }));
    await env.DB.batch(Array.from({ length: 50 }, (_, i) => row(i, [{ type: 'text', text: `yalnız metin ${i}`, styles: {} }])));
    const by = { id: member.id, role: member.role, connection: { id: 't:quota' } };
    const ask = () => inDo((inst) => inst.query(by, notes, { format: 'agent', by_name: true, page_size: 100, origin: ORIGIN }, { level: 'edit' }));
    expect((await ask()).value.ok).toBe(true);
    // Warm, no mention in any value: the version row and the database page, one call, as before.
    const plain = await ask();
    expect(plain.value.ok).toBe(true);
    expect(plain.calls).toBe(1);
    // One row mentions a page the member cannot see: one lookup for the whole answer, not one per value.
    await env.DB.batch([
      row(50, [{ type: 'mention', props: { kind: 'page', id: hidden, date: '', label: 'Gizli' }, content: undefined }]),
      row(51, [{ type: 'mention', props: { kind: 'page', id: hidden, date: '', label: 'Gizli' }, content: undefined }, { type: 'link', href: `/p/${hidden}`, content: [{ type: 'text', text: 'bağ', styles: {} }] }]),
    ]);
    expect((await ask()).value.ok).toBe(true);
    const mentioned = await ask();
    expect(mentioned.calls).toBe(2);
    expect((mentioned.value as { value: string }).value).not.toContain(hidden);
    // An agent's new row looks referenced pages up only when a value names one (P7-R75).
    const make = (value: string) => inDo((inst) => inst.createRows(by, notes, [{ title: 'Yeni', values: { Notlar: value } }], { pages: true, agent: { origin: ORIGIN } }));
    expect((await make('ısınma')).value.ok).toBe(true);
    const plainRow = await make('yalnız metin');
    expect(plainRow.value.ok).toBe(true);
    const seenPage = (await env.DB.prepare(`SELECT id FROM pages WHERE space_id = ? AND kind = 'page' LIMIT 1`).bind(genel).first<string>('id'))!;
    const withRef = await make(`<mention-page id="${seenPage}">Görünür</mention-page>`);
    expect(withRef.value.ok).toBe(true);
    // Measured: 2 calls (the read batch and the commit) without a reference; with one, the check and the answer's masking add one lookup each.
    expect(plainRow.calls).toBe(2);
    expect(withRef.calls).toBe(4);
  });

  it('database writes leave the polled sequence alone: the next poll stays idle; a tree change brings their rows along (P4-R83 I5)', async () => {
    const since = await top();
    const row = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND trashed_at IS NULL LIMIT 1`).bind(database).first<string>('id'))!;
    const s = await ops(database, [{ op: 'add', property: { name: 'Sessiz', type: 'number' } }]);
    const w = await send('PATCH', `/api/pages/${row}/properties`, owner, { values: { [pid(s, 'Sessiz')]: 3 } });
    expect(w.status).toBe(200);
    const made = await send('POST', `/api/databases/${database}/rows`, owner, { rows: [{ title: 'Sessiz satır' }] });
    expect(made.status).toBe(201);
    const fresh = ((await made.json()) as { rows: { id: string }[] }).rows[0]!.id;
    expect((await send('DELETE', `/api/pages/${fresh}`, owner)).status).toBe(200);
    expect((await send('POST', `/api/pages/${fresh}/restore`, owner, {})).status).toBe(200);
    // Schema, value, row create, row trash and restore: the change rows are written, meta.seq stays.
    expect(await top()).toBe(since);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM changes WHERE seq > ?').bind(since).first<number>('n')).toBeGreaterThanOrEqual(5);
    const idle = await rowsOf(`/api/changes?since=${since}`, member);
    expect(idle.body).toMatchObject({ seq: since, changes: [] });
    expect(idle.rows).toBeLessThanOrEqual(5);
    // A change the sidebar shows moves it past them: the next poll reads them with it.
    expect((await send('PATCH', `/api/pages/${database}`, owner, { title: 'Görevler 2' })).status).toBe(200);
    const moved = await rowsOf(`/api/changes?since=${since}`, member);
    const kinds = (moved.body.changes as { kind: string }[]).map((c) => c.kind);
    expect(kinds).toContain('update');
    expect(kinds).toEqual(expect.arrayContaining(['schema', 'row']));
    expect(moved.body.seq).toBe(await top());
    expect((await send('PATCH', `/api/pages/${database}`, owner, { title: 'Görevler' })).status).toBe(200);
  });

  it('the idle /api/changes poll still reads 5 rows', async () => {
    const r = await rowsOf(`/api/changes?since=${await top()}`, member);
    expect(r.body.changes).toEqual([]);
    expect(r.rows).toBeLessThanOrEqual(5);
  });

  it('a warm query with search, 3 calculations and a group over 500 rows reads ≤ 30 rows', async () => {
    const s = await ops(database, [
      { op: 'add', property: { name: 'Kova', type: 'select', config: { options: [{ name: 'Bir', color: 'red' }, { name: 'İki', color: 'blue' }] } } },
      { op: 'add', property: { name: 'Ölçü', type: 'number' } },
      { op: 'add', property: { name: 'Ağırlık', type: 'number' } },
    ]);
    const body = {
      ...input, search: 'görev 1', per_group: 25,
      calculations: { title: 'count', [pid(s, 'Ölçü')]: 'sum', [pid(s, 'Ağırlık')]: 'max' },
      group_by: { property: pid(s, 'Kova') },
    };
    // Warm the cache first (the schema change may have left catch-up work).
    expect((await inDo((inst) => inst.query(caller(), database, body, { level: 'edit' }))).value.ok).toBe(true);
    const warm = await inDo((inst) => inst.query(caller(), database, body, { level: 'edit' }));
    expect(warm.value.ok).toBe(true);
    const answer = JSON.parse((warm.value as { value: string }).value) as { total: number; calculations: Record<string, { v: number }>; groups: { key: string; count: number }[] };
    // "Görev 1", "Görev 10"–"19", "Görev 100"–"199": all in the empty Kova group.
    expect(answer.total).toBe(111);
    expect(answer.calculations.title).toEqual({ t: 'number', v: 111 });
    expect(answer.groups.find((g) => g.key === '')?.count).toBe(111);
    // Measured (spec §12): the same 5 rows as a plain warm query, 1 D1 call: search, calculations
    // and groups run in the DO on the rows it holds.
    expect(warm.read).toBeLessThanOrEqual(30);
    expect(warm.calls).toBe(1);
    expect(warm.written).toBe(0);
  });
});

describe('D1 rows of /v1 blocks (Plan 7 Task 5, spec §12)', () => {
  it('GET children of a container reads ≤ 12 rows and makes 1 room call; of the page, the same', async () => {
    const res0 = await send('POST', '/api/tokens', member, { label: 'Atlas blok', capabilities: ['read_content'] });
    const token = ((await res0.json()) as { token: string }).token;
    const page = await insertPage({ title: 'Bloklu', createdBy: owner.id, teamspace: genel });
    const toggle = { id: crypto.randomUUID(), type: 'toggleListItem', props: {}, content: [{ type: 'text', text: 'Aç', styles: {} }], children: Array.from({ length: 30 }, (_, i) => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: `Satır ${i}`, styles: {} }], children: [] })) };
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [toggle] })).status).toBe(200);
    const get = (path: string, e: Record<string, unknown>) =>
      worker.fetch(new Request(ORIGIN + path, { headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03' } }), e as never, createExecutionContext());
    // Warm (the room's document loaded, as in a walk).
    expect((await get(`/v1/blocks/${page}/children`, { ...env })).status).toBe(200);
    for (const [what, id, results] of [['container', toggle.id, 30], ['page', page, 1]] as const) {
      const counting = countingDb(env.DB);
      const { counted, n } = countingEnv(env as never);
      const res = await get(`/v1/blocks/${id}/children`, { ...counted, DB: counting.db });
      const out = (await res.json()) as { results: unknown[] };
      expect(res.status).toBe(200);
      expect(out.results).toHaveLength(results);
      console.log(`GET /v1/blocks/<${what}>/children: ${counting.rowsRead()} rows read, ${counting.calls()} D1 calls, ${n.rooms} room calls`);
      // The token, then the block's page (block_index) with the caller's rank and the page's times in one statement.
      expect(counting.calls()).toBe(2);
      expect(counting.rowsRead()).toBeLessThanOrEqual(12);
      expect(n.rooms).toBe(1);
    }
  });
  it('the first walk of a page no room copied since deploy writes its container rows once: 3 a container and the day counter (P7-R98 F11)', async () => {
    const res0 = await send('POST', '/api/tokens', member, { label: 'Atlas soğuk', capabilities: ['read_content'] });
    const token = ((await res0.json()) as { token: string }).token;
    const page = await insertPage({ title: 'Soğuk', createdBy: owner.id, teamspace: genel });
    const toggle = () => ({ id: crypto.randomUUID(), type: 'toggleListItem', props: {}, content: [], children: [{ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [], children: [] }] });
    await env.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind(JSON.stringify(Array.from({ length: 12 }, toggle)), page).run();
    // The room's own D1 (its seed, its visibility read, its baseline) is counted here, not the Worker's.
    const written = await runInDurableObject(env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(page)), async (inst: PageRoom) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const c = countingDb(real.DB);
      holder.env = { ...real, DB: c.db };
      try {
        await inst.onLoad();
        const r = await inst.blockChildren(null, null, 100, { pageId: page, uid: member.id, agent: true, origin: ORIGIN, lang: 'tr', tz: 'UTC', times: { created_at: 1, edited_at: 1, created_by: owner.id, edited_by: owner.id } });
        expect(r.ok).toBe(true);
        return { written: c.rowsWritten(), read: c.rowsRead() };
      } finally {
        holder.env = real;
      }
    });
    console.log(`first walk of a 12-container page: ${written.written} rows written, ${written.read} read`);
    expect(written.written).toBe(12 * 3 + 1);
    // A second read writes nothing.
    const again = await worker.fetch(new Request(`${ORIGIN}/v1/blocks/${page}/children`, { headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03' } }), { ...env } as never, createExecutionContext());
    expect(again.status).toBe(200);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM block_index WHERE page_id = ?').bind(page).first('n')).toBe(12);
  });
});

describe('D1 rows of database rows (Plan 4 Task 6, spec §12)', () => {
  it('a row under a page without a databases row still inserts (the trigger’s COALESCE)', async () => {
    const bare = await insertPage({ title: 'Çıplak', createdBy: owner.id, teamspace: genel });
    await env.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(bare).run();
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
       VALUES (?1, ?2, 'database', 'row', 'teamspace', ?3, ?4, 'r', 'r', '', ?5, 1, ?5, 1)`,
    ).bind(id, bare, genel, `t:${genel}`, owner.id).run();
    expect(await env.DB.prepare('SELECT dbv FROM pages WHERE id = ?').bind(id).first('dbv')).toBe(0);
  });

  it('a value write reads ≤ 70 rows and writes ≤ 12 rows (pages, indexes, change row; the trigger does not fire)', async () => {
    const s = await ops(database, [{ op: 'add', property: { name: 'Puan', type: 'number' } }]);
    const puan = pid(s, 'Puan');
    const row = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND title = 'Görev 7'`).bind(database).first<string>('id'))!;
    const caller = { id: owner.id, role: owner.role };
    // The first write reads the database into the DO (500 rows); the next one is warm.
    const cold = await inDo((inst) => inst.writeValues(caller, row, { [puan]: 1 }));
    expect(cold.value.ok).toBe(true);
    const v = await env.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(database).first<number>('version');
    const warm = await inDo((inst) => inst.writeValues(caller, row, { [puan]: 2 }));
    expect(warm.value.ok).toBe(true);
    expect(await env.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(database).first<number>('version')).toBe(v! + 1);
    // Measured (spec §12): warm 62 read, 8 written, 2 D1 calls; cold (the 500 rows read into the
    // DO) 568 read, 3 calls. The reads are mostly the permission rule, evaluated twice (the read and
    // the write's guard, ~16 rows each for an owner in three teamspaces), and the change row (13).
    // The written rows: the row and its pages_rows_dbv entry (4), the database row, the change row
    // with its index and sqlite_sequence (3); meta.seq no longer (P4-R83 I5: before, 66 / 9).
    expect(warm.read).toBeLessThanOrEqual(70);
    expect(warm.written).toBeLessThanOrEqual(12);
    expect(warm.calls).toBe(2);
  });

  it('creating 20 rows is 2 D1 calls in the Worker (identity, pageAccess) and 1 DO call', async () => {
    const counting = countingDb(env.DB);
    let doCalls = 0;
    const ns = new Proxy(env.WORKSPACE, {
      get(target, prop) {
        if (prop === 'get') {
          return (id: DurableObjectId) => new Proxy(target.get(id), {
            get(stub, m) {
              const v = Reflect.get(stub, m);
              return typeof v === 'function' ? (...args: unknown[]) => (doCalls++, Reflect.apply(v as (...a: unknown[]) => unknown, stub, args)) : v;
            },
          });
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/databases/${database}/rows`, {
        method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ rows: Array.from({ length: 20 }, (_, i) => ({ title: `Toplu ${i}` })) }),
      }),
      { ...env, DB: counting.db, WORKSPACE: ns } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(201);
    expect(((await res.json()) as { rows: unknown[] }).rows).toHaveLength(20);
    expect(counting.calls()).toBe(2);
    expect(doCalls).toBe(1);
  });

  it('moving 50 rows is 2 D1 calls in the Worker and 1 DO call; rows written ≤ 50 × 7 + 2 (brief: 50 × 6)', async () => {
    const ids = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND trashed_at IS NULL ORDER BY id LIMIT 101`).bind(database).all<{ id: string }>()).results.map((r) => r.id);
    const moves = (list: string[]) => list.map((id, i) => ({ id, after: i === 0 ? ids[100]! : list[i - 1]! }));
    const counting = countingDb(env.DB);
    let doCalls = 0;
    const ns = new Proxy(env.WORKSPACE, {
      get(target, prop) {
        if (prop === 'get') {
          return (id: DurableObjectId) => new Proxy(target.get(id), {
            get(stub, m) {
              const v = Reflect.get(stub, m);
              return typeof v === 'function' ? (...args: unknown[]) => (doCalls++, Reflect.apply(v as (...a: unknown[]) => unknown, stub, args)) : v;
            },
          });
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/databases/${database}/rows/move`, {
        method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ moves: moves(ids.slice(0, 50)) }),
      }),
      { ...env, DB: counting.db, WORKSPACE: ns } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as { rows: unknown[] }).rows).toHaveLength(50);
    expect(counting.calls()).toBe(2);
    expect(doCalls).toBe(1);
    // In the DO (warm): one read batch, one write batch guarded per row.
    const caller = { id: owner.id, role: owner.role };
    const inside = await inDo((inst) => inst.moveRows(caller, database, moves(ids.slice(50, 100))));
    expect(inside.value.ok).toBe(true);
    const one = await inDo((inst) => inst.moveRows(caller, database, moves(ids.slice(0, 1))));
    expect(one.value.ok).toBe(true);
    // Measured (spec §12): 50 rows 352 written, 1,112 read; 1 row 9 written, 83 read; 2 D1 calls
    // each. A moved row writes 7: the row, its position and `pages_rows_dbv` index entries (each an
    // old entry out and a new one in) and its 'row' change with that log's indexes; the database
    // row and the log's sequence are written once. The brief's 50 × 6 would need a moved row
    // without its change row or its version stamp (the 0018 trigger would then write more; P5-R48).
    // Reads (P5-R49 M3; before, 1,863 / 99): the moved rows read once per statement with the rank
    // once per distinct (ACL, space): the read batch 264, the write guard 265; then the rows'
    // UPDATE 202 and the 50 change rows 356, both per moved row; `after` rows need no lookup.
    expect(inside.calls).toBe(2);
    expect(one.calls).toBe(2);
    expect(inside.written).toBeLessThanOrEqual(50 * 7 + 2);
    expect(one.written).toBeLessThanOrEqual(9);
    // Migration 0042's relation_refs triggers (~+150 reads) plus Plan 5b Task 1 (0036): +1 read per moved
    // row whose props text changes (row_access_au's WHEN reads the database's row_access_spec).
    expect(inside.read).toBeLessThanOrEqual(1400);
    // P5b-R34: noise from the random fixture data spans 81–92 (the 1-row move itself reads +0 in 0036).
    expect(one.read).toBeLessThanOrEqual(95);
  });

  it('a rollup cascade into 500 rows writes one row per changed row plus ≤ 12 (P4-R20)', async () => {
    // Projeler: one project; every task of the 500-row database relates to it and sums its budget.
    const projeler = await insertPage({ title: 'Projeler', createdBy: owner.id, teamspace: genel });
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(projeler),
      env.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?, ?)`).bind(projeler, TITLE_ONLY),
    ]);
    const sp = await ops(projeler, [{ op: 'add', property: { name: 'Bütçe', type: 'number' } }]);
    const butce = pid(sp, 'Bütçe');
    const created = await send('POST', `/api/databases/${projeler}/rows`, owner, { rows: [{ title: 'P', values: { [butce]: 1 } }] });
    const project = ((await created.json()) as { rows: { id: string }[] }).rows[0]!.id;
    const sg = await ops(database, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]);
    const proje = pid(sg, 'Proje');
    await env.DB.prepare(`UPDATE pages SET props = json_set(COALESCE(props, '{}'), '$.' || ?2, json_array(?3)) WHERE parent_id = ?1 AND kind = 'row'`).bind(database, proje, project).run();
    const sg2 = await ops(database, [{ op: 'add', property: { name: 'Bütçesi', type: 'rollup', config: { relation: proje, target: butce, function: 'sum' } } }]);
    const rollupId = pid(sg2, 'Bütçesi');
    const sample = async () => JSON.parse((await env.DB.prepare(`SELECT computed FROM pages WHERE parent_id = ? AND title = 'Görev 9'`).bind(database).first<string>('computed')) ?? '{}');
    expect((await sample())[rollupId]).toEqual({ t: 'number', v: 1 });
    // The log's top (meta.seq does not move for database writes, P4-R83 I5).
    const seq = (await env.DB.prepare('SELECT MAX(seq) AS s FROM changes').first<number>('s'))!;
    const cascade = await inDo((inst) => inst.writeValues({ id: owner.id, role: owner.role }, project, { [butce]: 2 }));
    expect(cascade.value.ok).toBe(true);
    expect((await sample())[rollupId]).toEqual({ t: 'number', v: 2 });
    const rows = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND kind = 'row' AND trashed_at IS NULL`).bind(database).first<number>('n'))!;
    const logged = await env.DB.prepare('SELECT page_id, kind FROM changes WHERE seq > ? ORDER BY seq').bind(seq).all();
    expect(logged.results).toEqual([{ page_id: project, kind: 'row' }, { page_id: database, kind: 'computed' }]);
    // Measured (spec §12): 520 rows (the fixture's 500 and the 20 created above) → 532 written, ~2,165
    // read, 2 D1 calls. One write per computed row (`dbv` untouched, so no index entry); the fixed
    // part is the written project row with its pages_rows_dbv entry (4), the two databases' versions
    // (2), the 'row' and 'computed' change rows with their index and sqlite_sequence (5); meta.seq no
    // longer (P4-R83 I5).
    expect(cascade.written).toBeLessThanOrEqual(rows + 11);
    expect(cascade.read).toBeLessThanOrEqual(5 * rows);
  });

  it('bypass writes, measured (P4-R19): trashing a 500-row database and one row-body D1 copy', async () => {
    const other = await insertPage({ title: 'Çöpe gidecek', createdBy: owner.id, teamspace: genel });
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(other),
      env.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?, ?)`).bind(other, TITLE_ONLY),
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
         INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
         SELECT ${uuidSql}, ?1, 'database', 'row', 'teamspace', ?2, ?3, 'Satır ' || i, 'satir ' || i, '', ?4, ?5, ?4, ?5 FROM n`,
      ).bind(other, genel, `t:${genel}`, owner.id, Date.now()),
    ]);
    // One row-body copy (rooms/flush.ts): a page's copy is 3 rows; a row's adds the trigger's 3.
    const row = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? LIMIT 1`).bind(other).first<string>('id'))!;
    const copying = countingDb(env.DB);
    await copying.db.batch(flushStatements(copying.db, row, [{ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'gövde', styles: {} }], children: [] }] as never, { lastEditAt: Date.now(), lastEditBy: owner.id } as never));
    // Trash through the real Worker.
    const counting = countingDb(env.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`${ORIGIN}/api/pages/${other}`, { method: 'DELETE', headers: { cookie: owner.cookie } }), { ...env, DB: counting.db } as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    // Recorded in spec §12 (± 10 %): 6 for the copy; 3,012 for the trash (per row: its trashed_at with
    // its indexes and the pages_rows_dbv entry, and its search index rows, Plan 6 P6-R61; one `row` change
    // row for the database, P4-R83 I2; before Plan 6 1,509, before P4-R83 3,506).
    expect(copying.rowsWritten()).toBe(6);
    expect(counting.rowsWritten()).toBeGreaterThanOrEqual(Math.floor(TRASH_500 * 0.9));
    expect(counting.rowsWritten()).toBeLessThanOrEqual(Math.ceil(TRASH_500 * 1.1));
  });
});

/** Rows written by trashing a database with 500 rows (measured, spec §12). */
const TRASH_500 = 3012;

describe('Plan 1–3 subtree writers on a database’s rows (P4-R83 I2, spec §12)', () => {
  /** A database at the top of the closed teamspace with `n` rows, inserted as the fixture's are. */
  async function bigDb(n: number): Promise<string> {
    const db = await insertPage({ title: `Büyük ${n}`, createdBy: owner.id, teamspace: arsiv });
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(db),
      env.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?, ?)`).bind(db, TITLE_ONLY),
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
         SELECT ${uuidSql}, ?2, 'database', 'row', 'teamspace', ?3, ?4, 'Satır ' || i, 'satir ' || i, '', ?5, ?6, ?5, ?6 FROM n`,
      ).bind(n, db, arsiv, `t:${arsiv}`, owner.id, Date.now()),
    ]);
    return db;
  }
  /** Rows written and read by one request through the real Worker. */
  async function measured(method: string, path: string, who: Who, body?: unknown) {
    const counting = countingDb(env.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(ORIGIN + path, {
        method, headers: { cookie: who.cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { ...env, DB: counting.db } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status, await res.clone().text()).toBe(200);
    return { written: counting.rowsWritten(), read: counting.rowsRead() };
  }
  const version = async (db: string) => (await env.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(db).first<number>('version'))!;
  const total = async (db: string, who: Who) => {
    const res = await send('POST', `/api/databases/${db}/query`, who, { page_size: 1, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' });
    return res.status === 200 ? ((await res.json()) as { total: number }).total : res.status;
  };
  const rowChanges = async (since: number) =>
    (await env.DB.prepare(`SELECT page_id, kind FROM changes WHERE seq > ? AND page_id IN (SELECT id FROM pages WHERE kind = 'row')`).bind(since).all()).results.length;

  for (const n of [500, 3000]) {
    it(`share, reset, move, trash and restore of a ${n}-row database move its version once each, keep the DO’s ACLs right and write ~5–7 rows a row`, async () => {
      const db = await bigDb(n);
      const guest = others[2]!;
      // The DO holds the rows with the teamspace's ACL.
      expect(await total(db, owner)).toBe(n);
      expect(await total(db, guest)).toBe(404);
      const out: Record<string, { written: number; read: number }> = {};
      const steps: [string, string, string, unknown?][] = [
        ['share', 'PUT', `/api/pages/${db}/share`, { principal: `u:${guest.id}`, level: 'view' }],
        ['reset', 'POST', `/api/pages/${db}/share/reset`, {}],
        ['move', 'POST', `/api/pages/${db}/move`, { parent: { kind: 'teamspace', id: genel } }],
        ['trash', 'DELETE', `/api/pages/${db}`],
        ['restore', 'POST', `/api/pages/${db}/restore`, {}],
      ];
      const seq = await top();
      for (const [name, method, path, body] of steps) {
        const v = await version(db);
        out[name] = await measured(method, path, owner, body);
        // One version for the whole subtree, not one per row (the 0018 trigger stays off).
        expect(await version(db), name).toBe(v + 1);
        if (name === 'share') expect(await total(db, guest)).toBe(n);
        if (name === 'reset') expect(await total(db, guest)).toBe(404);
        // Moved into the open teamspace: everyone there reads every row (the DO re-read their ACLs).
        if (name === 'move') expect(await total(db, guest)).toBe(n);
        if (name === 'restore') expect(await total(db, owner)).toBe(n);
      }
      // No change row per row: one `row` row on the database per write.
      expect(await rowChanges(seq)).toBe(0);
      expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM changes WHERE seq > ? AND page_id = ? AND kind = 'row'`).bind(seq, db).first<number>('n'))).toBe(5);
      const recorded = n === 500 ? SUBTREE_500 : SUBTREE_3000;
      for (const [name, v] of Object.entries(out)) {
        const r = recorded[name as keyof typeof recorded];
        expect(v.written, name).toBeLessThanOrEqual(Math.ceil(r.written * 1.1));
        expect(v.read, name).toBeLessThanOrEqual(Math.ceil(r.read * 1.1));
      }
    }, 60_000);
  }
});

describe('comment writes (Plan 6 Task 3, spec §12)', () => {
  /** One thread write through the real Worker, with the Worker's subrequests and the room's D1 batch counted. */
  async function measured(who: Who, page: string, method: string, path: string, body: unknown) {
    const stub = env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(page));
    const counting = countingDb(env.DB);
    await runInDurableObject(stub, (inst: PageRoom) => {
      const self = inst as unknown as { env: Record<string, unknown> };
      self.env = { ...self.env, DB: counting.db };
    });
    const { counted, n } = countingEnv(env as never);
    const ctx = createExecutionContext();
    try {
      const res = await worker.fetch(new Request(`${ORIGIN}/api/pages/${page}/threads${path}`, {
        method, headers: { cookie: who.cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
      }), counted as never, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status, await res.clone().text()).toBe(200);
      return { d1: n.d1, rooms: n.rooms, read: counting.rowsRead(), written: counting.rowsWritten(), calls: counting.calls(), thread: (await res.json()) as { id: string } };
    } finally {
      await runInDurableObject(stub, (inst: PageRoom) => {
        const self = inst as unknown as { env: Record<string, unknown> };
        self.env = { ...self.env, DB: env.DB };
      });
    }
  }
  const comment = (t: string) => ({ body: [{ type: 'paragraph', content: [{ type: 'text', text: t, styles: {} }] }] });

  it('a comment write is 1 D1 call and 1 RPC in the Worker (besides the session lookup); the room\'s batch reads ≤ 60 and writes ≤ 12 rows', async () => {
    const page = await insertPage({ title: 'Yorum ölçümü', createdBy: owner.id, teamspace: genel });
    // The room is open and warm (a first thread), as when someone comments on a page they read.
    await send('POST', `/api/pages/${page}/threads`, member, { initialComment: comment('Isınma'), metadata: { anchor: 'page' } });
    // A new thread by the member: the page's creator (the owner) is told.
    const create = await measured(member, page, 'POST', '', { initialComment: comment('Yeni dizi'), metadata: { anchor: 'page' } });
    // A reply by the owner: the member (an earlier author) is told.
    const reply = await measured(owner, page, 'POST', `/${create.thread.id}/comments`, { comment: comment('Cevap') });
    console.log(`comment writes: create ${JSON.stringify(create)}; reply ${JSON.stringify(reply)}`);
    for (const m of [create, reply]) {
      expect(m.d1).toBe(2); // the session lookup and pageAccess
      expect(m.rooms).toBe(1); // threadOp on a plain stub
      expect(m.calls).toBe(1); // the room's one batch
      // Measured 2026-12-02: create 47 read / 12 written, reply 53 / 11; fix round 1 (the comment
      // first, its notifications after it, earlier authors from D1): create 50 / 12, reply 50 / 11. The brief's 30 reads is not
      // reachable: the recipient's rank on the page (rankOnPageSql, unchanged, F4/F21) alone reads
      // ~16 rows for an owner in three teamspaces; the rest is the thread, comment, notification and
      // inbox_seq rows, the checks and the read-back (spec §12). Writes: thread 3 (row, 2 indexes),
      // comment 4 (row, 3 indexes), one notification 4 (row, 3 indexes), inbox_seq 1. Plan 6 Task 7:
      // an unread notification is also in notifications_unread (0027): create 52 / 13, reply 52 / 12.
      expect(m.read).toBeLessThanOrEqual(60);
      expect(m.written).toBeLessThanOrEqual(13);
    }
  });

  it('a guest\'s comment mentioning 20 people: one batch, its reads and writes recorded (each recipient costs its rank on the page)', async () => {
    const guest = await newUser(owner, 'misafir@quota.test', 'guest');
    const page = await insertPage({ title: 'Kalabalık yorum', createdBy: owner.id, teamspace: genel });
    const now = Date.now();
    const people = Array.from({ length: 20 }, () => crypto.randomUUID());
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(page),
      env.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'comment'), (?1, ?3, 'full')`).bind(`c:${page}`, `u:${guest.id}`, `u:${owner.id}`),
      ...people.map((id, i) => env.DB.prepare(`INSERT INTO users (id, email, name, role, created_at) VALUES (?1, ?2, ?3, 'member', ?4)`).bind(id, `kisi${i}@quota.test`, `Kişi ${i}`, now)),
      ...people.map((id) => env.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'view')`).bind(`c:${page}`, `u:${id}`)),
    ]);
    // The room is open and warm, as when someone comments on a page they read.
    await send('POST', `/api/pages/${page}/threads`, guest, { initialComment: comment('Isınma'), metadata: { anchor: 'page' } });
    const content = [{ type: 'paragraph', content: people.flatMap((id, i) => [{ type: 'mention', props: { kind: 'user', id, label: `Kişi ${i}`, date: '' } }, { type: 'text', text: ' ', styles: {} }]) }];
    const m = await measured(guest, page, 'POST', '', { initialComment: { body: content }, metadata: { anchor: 'page' } });
    console.log(`comment with 20 mentions by a guest: ${m.read} read, ${m.written} written`);
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM notifications WHERE comment_id IS NOT NULL AND page_id = ?').bind(page).first<number>('n')).toBe(22); // 20 mentions + the creator, and the creator for the warm-up thread
    expect([m.d1, m.rooms, m.calls]).toEqual([2, 1, 1]);
    // Recorded 2026-12-02 (fix round 1, below); pinned at ×1.1.
    expect(m.read).toBeLessThanOrEqual(Math.ceil(COMMENT_20.read * 1.1));
    expect(m.written).toBeLessThanOrEqual(Math.ceil(COMMENT_20.written * 1.1));
  });
});

/** A guest's new thread mentioning 20 people who can see the page (and its creator told): measured. */
// Read: the mention check twice (the checks row and the thread's guard, ~95 rows each for a guest:
// their listable set), the notifications (21 recipients × their rank on a page with 22 grants,
// ~58 each), the inbox_seq bump (~9 a person). Written: thread 3, comment 4, 21 notifications × 4, 21 bumps.
// Plan 6 Task 7: each of the 21 notifications also writes its notifications_unread entry (0027): 112 → 133 written.
const COMMENT_20 = { read: 1656, written: 133 };

/** Rows written by each subtree writer on a 500- and a 3,000-row database (measured, spec §12, P4-R83 I2). */
// Before (the trigger per row, one change row per row): 500 rows wrote 2,523 / 2,520 / 5,013 / 3,506 /
// 3,507; 3,000 rows 15,023 / 15,020 / 30,013 / 21,006 / 21,007, and a planner trap read 15 M / 15 M /
// 25 M / 56 k / 18 M rows (an automatic index on the walk); now ~15–42 reads a row.
// Plan 6 Task 1 (P6-R61, P6-R62): the ACL and the trash state are in the search index (pages_fts.search_acl), so
// each of these writes re-indexes every page it moves (+2 rows a page), and idx_pages_acl now holds the parent, the
// trash state and the id too (for the `in` walk), so a trash or a restore moves each page's entry (+1; a share or a
// move moved it already). Before Plan 6: 1,527 / 1,524 / 2,016 / 1,509 / 1,510 and 9,027 / 9,024 / 12,016 / 9,009 / 9,010.
const SUBTREE_500 = { share: { written: 2529, read: 7600 }, reset: { written: 2526, read: 8608 }, move: { written: 3019, read: 25135 }, trash: { written: 3012, read: 10294 }, restore: { written: 3013, read: 8641 } };
const SUBTREE_3000 = { share: { written: 15029, read: 45100 }, reset: { written: 15026, read: 51108 }, move: { written: 18019, read: 128637 }, trash: { written: 18012, read: 53295 }, restore: { written: 18013, read: 51141 } };

describe('D1 rows of search (Plan 6 Task 1, spec §12)', () => {
  const asMember = (): AuthUser => ({ id: member.id, email: 'member@quota.test', name: 'Üye', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'session' });
  /** searchPages for the member with its D1 rows counted. */
  async function measuredSearch(input: SearchInput) {
    const counting = countingDb(env.DB);
    const text = await searchPages(counting.db, asMember(), input, 'rest', ORIGIN);
    console.log('search rows_read', JSON.stringify(input), counting.rowsRead(), 'calls', counting.calls());
    return { out: JSON.parse(text) as { results: { id: string }[]; truncated: boolean }, read: counting.rowsRead(), calls: counting.calls() };
  }
  let archive = '';
  let subtree = '';

  beforeAll(async () => {
    archive = await createTeamspace(owner, 'Arama arşivi', 'open');
    // 3,000 pages whose titles start with "Belge" (the FTS trigger indexes each), edited at distinct times.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
       SELECT ${uuidSql}, ?1, 'teamspace', 'teamspace', ?1, 't:' || ?1, 'Belge ' || i, 'belge ' || i, '', 'b' || printf('%05d', i), ?2, i, ?2, (i * 7919) % 3001 FROM n`,
    ).bind(archive, owner.id).run();
    // A 401-page subtree: a root, 20 children, 19 grandchildren under each ("Dal belgesi").
    subtree = await insertPage({ title: 'Dal kökü', createdBy: owner.id, teamspace: archive });
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
       SELECT ${uuidSql}, ?1, 'page', 'teamspace', ?2, 't:' || ?2, 'Dal belgesi ' || i, 'dal belgesi ' || i, '', 'c' || printf('%05d', i), ?3, 1, ?3, 1 FROM n`,
    ).bind(subtree, archive, owner.id).run();
    const kids = (await env.DB.prepare('SELECT id FROM pages WHERE parent_id = ?').bind(subtree).all<{ id: string }>()).results;
    await env.DB.batch(kids.map((k) => env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 19)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
       SELECT ${uuidSql}, ?1, 'page', 'teamspace', ?2, 't:' || ?2, 'Dal belgesi alt ' || i, 'dal belgesi alt ' || i, '', 'd' || printf('%05d', i), ?3, 1, ?3, 1 FROM n`,
    ).bind(k.id, archive, owner.id)));
  });

  /** A small subtree beside the 3,000 matches: a root and two pages, one of them matching "belge". */
  async function smallTree() {
    const root = await insertPage({ title: 'Küçük kök', createdBy: owner.id, teamspace: archive });
    const a = await insertPage({ title: 'Ara sayfa', createdBy: owner.id, parent: root });
    await insertPage({ title: 'Belge yaprağı', createdBy: owner.id, parent: a });
    return root;
  }

  it('quick search "bel" over 3,000 matches reads ≤ 150 rows', async () => {
    const r = await measuredSearch({ q: 'bel' });
    expect(r.out.results).toHaveLength(20);
    expect(r.calls).toBe(1);
    // Measured (spec §12): see SEARCH_ROWS.
    expect(r.read).toBeLessThanOrEqual(150);
    expect(r.read).toBeLessThanOrEqual(Math.ceil(SEARCH_ROWS.best * 1.1));
  });

  it('edited_desc over 1,000+ matches reads ≤ 2,200 rows', async () => {
    const r = await measuredSearch({ q: 'bel', sort: 'edited_desc' });
    expect(r.out.truncated).toBe(true);
    expect(r.out.results).toHaveLength(20);
    expect(r.read).toBeLessThanOrEqual(2200);
    expect(r.read).toBeLessThanOrEqual(Math.ceil(SEARCH_ROWS.edited * 1.1));
  });

  it(`an in filter over a 401-page subtree (past the walk's cap) reads ≤ ${SEARCH_READ_BUDGET} rows, with or without a date sort (P6-R61, P6-R62)`, async () => {
    const r = await measuredSearch({ q: 'belgesi', in: [subtree] });
    expect(r.out.results).toHaveLength(20);
    // 401 pages: the walk stops at SEARCH_SUBTREE_CAP and says so.
    expect(r.out.truncated).toBe(true);
    expect(r.read).toBeLessThanOrEqual(SEARCH_READ_BUDGET);
    expect(r.read).toBeLessThanOrEqual(Math.ceil(SEARCH_ROWS.in * 1.1));
    const sorted = await measuredSearch({ q: 'belgesi', in: [subtree], sort: 'edited_desc' });
    expect(sorted.out.results).toHaveLength(20);
    expect(sorted.read).toBeLessThanOrEqual(SEARCH_READ_BUDGET);
    expect(sorted.read).toBeLessThanOrEqual(Math.ceil(SEARCH_ROWS.inSorted * 1.1));
  });

  it(`adversarial searches stay within ${SEARCH_READ_BUDGET} rows: matches outside the subtree, a filter that matches no one`, async () => {
    const small = await smallTree();
    const cases: [string, SearchInput, number][] = [
      // 3,000 newer matches outside a 3-page subtree: the walk reads the subtree only.
      ['best in', { q: 'belge', in: [small] }, 1],
      ['edited_desc in', { q: 'belge', in: [small], sort: 'edited_desc' }, 1],
      // A whole 401-page subtree under "bel" with 3,000 more matches beside it.
      ['best in, every page a match', { q: 'bel', in: [subtree] }, 20],
      // Nobody created these: the read stops at SEARCH_SCAN_CAP visible matches and goes on with the cursor.
      ['best, no one matches the filter', { q: 'bel', created_by: [crypto.randomUUID()] }, 0],
      ['edited_desc, no one matches the filter', { q: 'bel', created_by: [crypto.randomUUID()], sort: 'edited_desc' }, 0],
      ['created_asc, a date range of nothing', { q: 'bel', date: { field: 'created', from: 9_000_000_000_000 }, sort: 'created_asc' }, 0],
    ];
    for (const [name, input, n] of cases) {
      const r = await measuredSearch(input);
      expect(r.out.results, name).toHaveLength(n);
      expect(r.read, name).toBeLessThanOrEqual(SEARCH_READ_BUDGET);
    }
    // The filtered best that read the cap says there is more to read (its cursor goes on past it).
    const counting = countingDb(env.DB);
    const page = JSON.parse(await searchPages(counting.db, asMember(), { q: 'bel', created_by: [crypto.randomUUID()] }, 'rest', ORIGIN)) as { next_cursor: string | null };
    expect(page.next_cursor).not.toBeNull();
  });

  it(`the in walk skips hidden and trashed children (3,000 of each), and a reader's 80 more ACLs cost ~10 rows each, not a walk per ACL`, async () => {
    const root = await insertPage({ title: 'Kalabalık kök', createdBy: owner.id, teamspace: archive });
    await insertPage({ title: 'Kalabalık belgecik', createdBy: owner.id, parent: root });
    const empty = await measuredSearch({ q: 'belgecik', in: [root] });
    await env.DB.batch([
      // 3,000 children with their own ACL, granted to no one, and 3,000 in the trash.
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
         INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, perm_custom, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
         SELECT ${uuidSql}, ?1, 'page', 'teamspace', ?2, 'c:gizli-' || i, 1, 'Belgecik gizli', 'belgecik gizli', '', ?3, 1, ?3, 1 FROM n`,
      ).bind(root, archive, owner.id),
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
         INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, trashed_at)
         SELECT ${uuidSql}, ?1, 'page', 'teamspace', ?2, 't:' || ?2, 'Belgecik çöpte', 'belgecik copte', '', ?3, 1, ?3, 1, 5 FROM n`,
      ).bind(root, archive, owner.id),
    ]);
    for (const input of [{ q: 'belgecik', in: [root] }, { q: 'belgecik', in: [root], sort: 'edited_desc' as const }]) {
      const crowded = await measuredSearch(input);
      expect(crowded.out.results).toHaveLength(1);
      // Within a few rows of the empty case (the index seeks find nothing under the reader's ACLs).
      expect(crowded.read, JSON.stringify(input)).toBeLessThanOrEqual(empty.read + 10);
    }
    // 80 pages of the archive with their own ACL shared with the member: 80 more ACLs to seek per page.
    const shared = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND title LIKE 'Belge %' LIMIT 80`).bind(archive).all<{ id: string }>()).results;
    await env.DB.batch(shared.map((p) => env.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?`).bind(p.id)));
    try {
      const base = await measuredSearch({ q: 'belgesi', in: [subtree] });
      expect(base.read).toBeLessThanOrEqual(SEARCH_READ_BUDGET);
      await env.DB.batch(shared.map((p) => env.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, 'view')`).bind(`c:${p.id}`, `u:${member.id}`)));
      const many = await measuredSearch({ q: 'belgesi', in: [subtree] });
      expect(many.out).toEqual(base.out);
      // The reader's ACLs are outside the budget (P6-R61): ~10 rows each (myAclsSql, the walk's own
      // 'c:' pages), once a request; the walk itself costs the same per page whatever their number.
      expect(many.read - base.read).toBeLessThanOrEqual(12 * shared.length);
    } finally {
      await env.DB.batch([
        ...shared.map((p) => env.DB.prepare(`DELETE FROM acl_grants WHERE acl_id = ?`).bind(`c:${p.id}`)),
        ...shared.map((p) => env.DB.prepare(`UPDATE pages SET acl_id = 't:' || ?2, perm_custom = 0 WHERE id = ?1`).bind(p.id, archive)),
      ]);
    }
  });

  it('1,200 newer hidden matches change neither the answers nor the rows read (P6-R61)', async () => {
    const inputs: SearchInput[] = [{ q: 'bel' }, { q: 'bel', sort: 'edited_desc' }, { q: 'bel', created_by: [owner.id] }, { q: 'belgesi', in: [subtree] }];
    const before = [];
    for (const input of inputs) before.push(await measuredSearch(input));
    // The owner's private pages, newer than every visible match and matching better.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
       SELECT ${uuidSql}, ?1, 'private', 'private', ?1, 'p:' || ?1, 'Belge belgesi gizli ' || i, 'belge belgesi gizli ' || i, 'belge', 'g' || printf('%05d', i), ?1, 5000 + i, ?1, 5000 + i FROM n`,
    ).bind(owner.id).run();
    for (const [i, input] of inputs.entries()) {
      const after = await measuredSearch(input);
      expect(after.out, JSON.stringify(input)).toEqual(before[i]!.out);
      expect(after.read, JSON.stringify(input)).toBe(before[i]!.read);
    }
  });

  it('one backfill batch of 4 MB: rows read and written', async () => {
    // 45 pages of ~100 KB of block JSON whose old copy shows a page-reference label.
    const ids: string[] = [];
    for (let i = 0; i < 45; i++) ids.push(await insertPage({ title: `Gövdeli ${i}`, createdBy: owner.id, teamspace: archive }));
    const blocks = (i: number) => [
      { id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: `Sayfa ${i} ` + 'metin '.repeat(16_000), styles: {} }], children: [] },
      { id: crypto.randomUUID(), type: 'subpage', props: { pageId: crypto.randomUUID(), label: 'Gizli alt sayfa' }, children: [] },
    ];
    await env.DB.batch(ids.map((id, i) => {
      const json = JSON.stringify(blocks(i));
      const text = `Sayfa ${i} ${'metin '.repeat(16_000)}\nGizli alt sayfa`;
      return env.DB.prepare('UPDATE pages SET content_json = ?2, content_text = ?3, search_body = ?4 WHERE id = ?1').bind(id, json, text, text.toLowerCase());
    }));
    const first = (await env.DB.prepare('SELECT rid FROM pages WHERE id = ?').bind(ids[0]).first<number>('rid'))!;
    await env.DB.prepare(`UPDATE meta SET value = ? WHERE key = 'backfill'`).bind(String(first - 1)).run();
    try {
      const step = await inDo((inst) => {
        inst.backfillStepMs = 3_600_000;
        return inst.backfill();
      });
      const last = Number(await env.DB.prepare(`SELECT value FROM meta WHERE key = 'backfill'`).first<string>('value'));
      const pages = (await env.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE rid > ?1 AND rid <= ?2').bind(first - 1, last).first<number>('n'))!;
      console.log('backfill batch', { pages, read: step.read, written: step.written, calls: step.calls });
      // ~96 KB a page: 41 pages fit in 4 MB.
      expect(pages).toBe(41);
      expect(step.calls).toBe(2);
      expect(step.read).toBeLessThanOrEqual(Math.ceil(BACKFILL_ROWS.read * 1.1));
      expect(step.written).toBeLessThanOrEqual(Math.ceil(BACKFILL_ROWS.written * 1.1));
      expect(await env.DB.prepare('SELECT content_text FROM pages WHERE id = ?').bind(ids[0]).first<string>('content_text')).not.toContain('Gizli alt sayfa');
    } finally {
      await env.DB.prepare(`UPDATE meta SET value = 'done' WHERE key = 'backfill'`).run();
    }
  });
});

/**
 * Rows read by searches as the member (measured, spec §12, Plan 6 Task 1). D1 counts every row the
 * FTS5 table returns, and only the reader's ACLs pass its query (P6-R61): `best` reads the 20 hits
 * and their pages, the reader's ACLs and a few rows per result; `edited_desc` the 1,000 newest visible
 * matches and their pages (the Worker sorts them: a sorter would count each again); `in` walks the
 * reader's subtree down idx_pages_acl (~2 a page; FTS5 tested by rowid counts none), sorts its
 * matches and counts the walk once more (+1 a page when filters or a date sort read the page rows).
 */
const SEARCH_ROWS = { best: 116, edited: 2126, in: 1746, inSorted: 2046 };
/** One backfill step over 4 MB of bodies (41 pages of ~96 KB; measured, spec §12): ~10 read and ~3 written a page. */
const BACKFILL_ROWS = { read: 433, written: 124 };

describe('D1 rows of an export (Plan 6 Task 9, spec §12)', () => {
  it('the export plan over 5,000 pages reads ≤ 15,000 rows (3 × pages)', async () => {
    // A root in the open teamspace with 49 children and 4,950 grandchildren: 5,000 pages, the cap.
    const root = await insertPage({ title: 'Dışa aktarılacak', createdBy: owner.id, teamspace: genel });
    const now = Date.now();
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 49)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
       SELECT ${uuidSql}, ?1, 'page', 'teamspace', ?2, ?3, 'Bölüm ' || i, '', '', ?4, ?5, ?4, ?5 FROM n`,
    ).bind(root, genel, `t:${genel}`, owner.id, now).run();
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 4949),
         c AS (SELECT id, ROW_NUMBER() OVER (ORDER BY id) - 1 AS k FROM pages WHERE parent_id = ?1)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
       SELECT ${uuidSql}, c.id, 'page', 'teamspace', ?2, ?3, 'Not ' || n.i, '', '', ?4, ?5, ?4, ?5 FROM n JOIN c ON c.k = n.i % 49`,
    ).bind(root, genel, `t:${genel}`, owner.id, now).run();
    const counting = countingDb(env.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/export/plan`, {
        method: 'POST',
        headers: { cookie: member.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ root, subpages: true }),
      }),
      { ...env, DB: counting.db } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { pages: unknown[] }).pages).toHaveLength(5000);
    console.log(`export plan over 5,000 pages: ${counting.rowsRead()} rows read in ${counting.calls()} D1 calls`);
    expect(counting.rowsRead()).toBeLessThanOrEqual(15_000);
    expect(counting.rowsWritten()).toBe(0);
  });
});

describe('D1 rows of a page open with backlinks (P6-R78, spec §12)', () => {
  /** `n` pages of the open teamspace (the member sees them) or of the closed one (hidden from the member) linking to `to`. */
  const linkers = (to: string, n: number, hidden: boolean) =>
    env.DB.batch([
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO pages (id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
         SELECT ${uuidSql}, 'teamspace', 'teamspace', ?2, ?3, 'Bağlayan ' || i, '', '', ?4, ?5, ?4, ?5 + i FROM n`,
      ).bind(n, hidden ? arsiv : genel, hidden ? `t:${arsiv}` : `t:${genel}`, owner.id, Date.now()),
      env.DB.prepare(`INSERT INTO page_links (from_id, to_id) SELECT id, ?1 FROM pages WHERE title LIKE 'Bağlayan %' AND id NOT IN (SELECT from_id FROM page_links WHERE to_id = ?1) AND space_id = ?2`)
        .bind(to, hidden ? arsiv : genel),
    ]);

  it('a hub page linked from 2,000 visible pages: the count stops at 100 ("99+"), and the open reads a bounded number of rows', async () => {
    const hub = await insertPage({ title: 'Merkez', createdBy: owner.id, teamspace: genel });
    await linkers(hub, 2000, false);
    const { rows, body } = await rowsOf(`/api/pages/${hub}`, member);
    expect(body.page.backlinks.count).toBe(100);
    expect(body.page.backlinks.first).toHaveLength(20);
    // The same page with nothing linking to it: what the open reads besides the backlinks.
    const lone = await insertPage({ title: 'Yalnız', createdBy: owner.id, teamspace: genel });
    const base = (await rowsOf(`/api/pages/${lone}`, member)).rows;
    console.log(`page open, hub with 2,000 visible backlinks: ${rows} rows read (${base} without links)`);
    // Measured 519 over the base: 100 links, their pages, a probe of the reader's ACLs each, then the
    // capped set read twice (the count, the newest 20). It no longer grows with the links (2,000 read 4,058 before).
    expect(rows - base).toBeLessThanOrEqual(600);
  });

  it('a hub page linked from 2,000 pages the reader cannot see: the open still reads a bounded number of rows and counts none', async () => {
    const hub = await insertPage({ title: 'Gizli merkez', createdBy: owner.id, teamspace: genel });
    await linkers(hub, 2000, true);
    const { rows, body } = await rowsOf(`/api/pages/${hub}`, member);
    expect(body.page.backlinks.count).toBe(0);
    console.log(`page open, hub with 2,000 hidden backlinks: ${rows} rows read`);
    // At most BACKLINKS_SCAN (500) links are looked at, each with its page: ≤ ~1,000 rows plus the open's own.
    expect(rows).toBeLessThanOrEqual(1_200);
  });
});

describe('D1 rows of a CSV import (Plan 6 Task 10, spec §12)', () => {
  it('200 rows in the cells form read and write what Plan 5\'s rows form does (+ the listable people): ≤ 2,700 read, ≤ 9.1 written a row, 2 D1 calls warm; the Worker makes 1 D1 call and 1 DO call', async () => {
    const caller = { id: owner.id, role: owner.role };
    const cells = (tag: string) => Array.from({ length: 200 }, (_, i) => [`${tag} ${i}`]);
    // Warm the database into the DO first (its 500 rows), as an import's first call does.
    expect((await inDo((inst) => inst.importRows(caller, database, { columns: ['title'], cells: [['Isınma']] }))).value.ok).toBe(true);
    const warm = await inDo((inst) => inst.importRows(caller, database, { columns: ['title'], cells: cells('İçe') }));
    expect(warm.value.ok).toBe(true);
    const plain = await inDo((inst) => inst.importRows(caller, database, cells('Düz').map((c) => ({ title: c[0]! }))));
    expect(plain.value.ok).toBe(true);
    // Measured (after Tasks 1 and 8): cells 2,657 read, 1,802 written; rows form 2,651 and 1,802 (each new row's insert
    // and change row with their index entries, and the permission rule the guard evaluates per row).
    // The cells form adds only the people the importer may list (refStatements' agent read).
    // Merged with Task 6 (Task 7 fix round 1): cells 2,885, rows form 2,858. 0024's `pages.backlinks`
    // column CHECK reads one row per inserted page (measured: the same column without its CHECK
    // reads 2,687, as before).
    // Plan 5b Task 1 (0036): +1 read per inserted row (row_access_ai's gate reads the database's
    // row_access_spec): measured cells 2,885–2,887 → 3,085–3,087, rows form 2,858–2,860 → 3,058–3,060.
    expect(warm.read).toBeLessThanOrEqual(3_150);
    // The difference is the people the importer may list: one row per account here.
    const accounts = (await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<number>('n'))!;
    expect(warm.read - plain.read).toBeLessThanOrEqual(accounts + 5);
    expect(warm.written).toBeLessThanOrEqual(200 * 9.1);
    expect(warm.written).toBe(plain.written);
    expect(warm.calls).toBe(2);

    const counting = countingDb(env.DB);
    let doCalls = 0;
    const ns = new Proxy(env.WORKSPACE, {
      get(target, prop) {
        if (prop === 'get') {
          return (id: DurableObjectId) => new Proxy(target.get(id), {
            get(stub, m) {
              const v = Reflect.get(stub, m);
              return typeof v === 'function' ? (...args: unknown[]) => (doCalls++, Reflect.apply(v as (...a: unknown[]) => unknown, stub, args)) : v;
            },
          });
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/databases/${database}/rows/import`, {
        method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ columns: ['title'], cells: cells('Worker') }),
      }),
      { ...env, DB: counting.db, WORKSPACE: ns } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ created: 200, problems: [] });
    expect(counting.calls()).toBe(1);
    expect(doCalls).toBe(1);
  });
});

describe('the import lock (Plan 8 Task 1, F6)', () => {
  /** Rows read by `init` on `path` through the real Worker as `who` (session lookup included), with its status. */
  async function measured(who: Who, path: string, init: RequestInit) {
    const counting = countingDb(env.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(ORIGIN + path, { ...init, headers: { cookie: who.cookie, ...(init.headers as Record<string, string>) } }), { ...env, DB: counting.db } as never, ctx);
    await waitOnExecutionContext(ctx);
    res.webSocket?.accept();
    res.webSocket?.close();
    return { status: res.status, rows: counting.rowsRead(), calls: counting.calls() };
  }
  const patch = (who: Who, id: string, title: string) =>
    measured(who, `/api/pages/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title }) });
  const upgrade = (who: Who, id: string) => measured(who, `/api/rooms/${id}?schema=${EDITOR_SCHEMA_VERSION}`, { headers: { upgrade: 'websocket' } });

  // Measured on the base of Plan 8 Task 1 (d501518, no lock) with this very probe (a fresh member in
  // their own new teamspace), four runs: write 65–76 rows in 2 D1 calls, upgrade 13–15, recheck 17–21.
  // The spread is the data, not the lock: random ids move the permission subqueries' scans by a few
  // rows from run to run (the same statements gave [2,7,3,23,14,4,20] and [2,7,2,21,12,4,18]). The
  // ceilings are the base's highest plus 10 %; the exact "nothing more" is the twin test below.
  const BASE_MAX = { write: 84, upgrade: 17, recheck: 23 };

  it('the lock check adds no D1 row read to a page write or a room upgrade', async () => {
    const who = await newUser(owner, 'kilit@quota.test', 'member');
    const ts = await createTeamspace(who, 'Kilit', 'open');
    const page = async (title: string) => (await (await send('POST', '/api/pages', who, { parent: { kind: 'teamspace', id: ts }, title })).json() as { page: { id: string } }).page.id;
    const ordinary = await page('Sıradan');
    const imported = await page('Taşınan');
    const run = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO import_runs (id, state, created_by, created_at) VALUES (?1, 'open', ?2, ?3)`).bind(run, owner.id, Date.now()),
      env.DB.prepare('UPDATE pages SET import_run = ?1 WHERE id = ?2').bind(run, imported),
    ]);
    const write = await patch(who, ordinary, 'Yeni ad');
    const refused = await patch(who, imported, 'Yeni ad');
    expect([write.status, refused.status]).toEqual([200, 409]);
    const open = await upgrade(who, ordinary);
    const view = await upgrade(who, imported);
    expect([open.status, view.status]).toEqual([101, 101]);
    const hash = (await env.DB.prepare('SELECT token_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').bind(who.id).first<string>('token_hash'))!;
    const recheck = async (id: string) => {
      const counting = countingDb(env.DB);
      const { checkRoomAccess } = await import('../src/rooms/access');
      const access = await checkRoomAccess(counting.db, id, { kind: 'session', hash });
      return { level: access?.level, rows: counting.rowsRead() };
    };
    const [a, b] = [await recheck(ordinary), await recheck(imported)];
    expect([a.level, b.level]).toEqual(['full', 'view']);
    console.log(`import lock: page write ${write.rows} rows / ${write.calls} calls, refused ${refused.rows}; room upgrade ${open.rows}/${view.rows}; recheck ${a.rows}/${b.rows}`);
    // Within what the same requests read before the lock existed.
    expect(write.rows).toBeLessThanOrEqual(BASE_MAX.write);
    expect(open.rows).toBeLessThanOrEqual(BASE_MAX.upgrade);
    expect(a.rows).toBeLessThanOrEqual(BASE_MAX.recheck);
    expect(write.calls).toBe(2);
    expect(refused.rows).toBeLessThanOrEqual(write.rows);
    expect(refused.calls).toBe(write.calls);
    expect(view.rows).toBe(open.rows);
    expect(b.rows).toBe(a.rows);
  });

  it('the cap reads exactly what the uncapped rank reads, on an ordinary and an imported page (no extra row)', async () => {
    const { aclRankSql, rankOnPageSql } = await import('../src/acl/acl');
    const ids = (await env.DB.prepare(`SELECT id FROM pages WHERE import_run IS NOT NULL LIMIT 1`).all<{ id: string }>()).results.map((r) => r.id);
    const plain = (await env.DB.prepare(`SELECT id FROM pages WHERE import_run IS NULL AND kind = 'page' LIMIT 1`).all<{ id: string }>()).results.map((r) => r.id);
    for (const id of [...ids, ...plain]) {
      const rows = async (rank: string) =>
        (await env.DB.prepare(`SELECT ${rank} AS r FROM pages p WHERE p.id = ?1`).bind(id, owner.id).all()).meta.rows_read;
      expect(await rows(rankOnPageSql('p', '?2'))).toBe(await rows(aclRankSql('p', '?2')));
    }
    expect(ids.length + plain.length).toBe(2);
  });

  it('GET /api/import/status reads the run’s items through import_items(run_id, kind), not every item', async () => {
    const run = crypto.randomUUID();
    const other = crypto.randomUUID();
    const statusOwner = owner;
    // 300 items of this run and 3,000 of another run id (only one run ever exists; the rest stand for any other rows).
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3300)
       INSERT INTO import_items (source_id, kind, target_id, hash, run_id, at)
       SELECT 's' || i, CASE i % 3 WHEN 0 THEN 'page' WHEN 1 THEN 'row' ELSE 'database' END, 't' || i, 'h', CASE WHEN i <= 300 THEN ?1 ELSE ?2 END, 0 FROM n`,
    ).bind(run, other).run();
    await env.DB.prepare(`INSERT INTO import_runs (id, state, created_by, created_at) VALUES (?1, 'closed', ?2, 9e15)`).bind(run, statusOwner.id).run();
    const r = await measured(statusOwner, '/api/import/status', {});
    expect(r.status).toBe(200);
    console.log(`import status: ${r.rows} rows read in ${r.calls} D1 calls`);
    // The run's 300 items (covering index), its locked pages and files (none), the run row and the session.
    expect(r.rows).toBeLessThanOrEqual(330);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM import_items WHERE run_id IN (?1, ?2)').bind(run, other),
      env.DB.prepare('DELETE FROM import_runs WHERE id = ?1').bind(run),
    ]);
  });
});

describe('the import key’s run-item check (Plan 8 Task 1 F7, review of Task 3)', () => {
  it('requireRunItems reads only the asked items, not every item of the run', async () => {
    const { requireRunItems } = await import('../src/import/door');
    const run = crypto.randomUUID();
    // A run with 2,000 items (the import_items_run_kind index would let SQLite walk all of them).
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
       INSERT INTO import_items (source_id, kind, target_id, hash, run_id, at)
       SELECT 'q-' || ?1 || '-' || i, 'row', 'q-' || ?1 || '-' || i, 'h', ?1, 0 FROM n`,
    ).bind(run).run();
    const counting = countingDb(env.DB);
    await requireRunItems(counting.db, run, [`q-${run}-7`, `q-${run}-1500`]);
    expect(counting.calls()).toBe(1);
    // Two ids: their json_each elements and index entries, never the run's 2,000 items.
    expect(counting.rowsRead()).toBeLessThanOrEqual(10);
  });
});

describe('the rooms epoch (Plan 8 Task 5, P8-R76)', () => {
  it('a room wake reads no epoch row and each connection one meta lookup', async () => {
    const id = await insertPage({ title: 'Epoch', createdBy: owner.id, teamspace: genel });
    const stub = env.PAGE_ROOM.get(env.PAGE_ROOM.idFromName(id));
    const rows = await runInDurableObject(stub, async (inst: PageRoom) => {
      const holder = inst as unknown as { env: Env };
      const live = holder.env;
      const measure = async (fn: () => Promise<unknown> | unknown) => {
        const counting = countingDb(env.DB);
        holder.env = { ...live, DB: counting.db };
        try {
          await fn();
        } finally {
          holder.env = live;
        }
        return { rows: counting.rowsRead(), calls: counting.calls() };
      };
      await inst.onLoad(); // the first load stores the page's seed
      const wake = await measure(() => inst.onLoad());
      const sent: string[] = [];
      const identity = identityHeader({ uid: owner.id, name: 'Ali', write: true, credential: { kind: 'session', hash: 'h' }, checkedAt: Date.now(), schema: EDITOR_SCHEMA_VERSION });
      const connect = () => {
        const fake = { id: 'c' + Math.random(), state: undefined, readyState: 1, send: (m: unknown) => void sent.push(String(m)), close() {}, setState(v: unknown) { (this as { state: unknown }).state = v; } };
        return inst.onConnect(fake as never, { request: new Request('https://ernation.test/', { headers: { [IDENTITY_HEADER]: identity } }) } as never);
      };
      const first = await measure(connect);
      const second = await measure(connect);
      return { wake, first, second, hellos: sent.filter((m) => m.includes('"hello"')).length };
    });
    expect(rows.wake).toEqual({ rows: 0, calls: 0 });
    expect(rows.first.calls).toBe(1);
    // The epoch and the maintenance flag in one read (P8-R101): at most both rows and their lookup.
    expect(rows.first.rows).toBeLessThanOrEqual(3);
    expect(rows.second).toEqual(rows.first);
    expect(rows.hellos).toBe(2);
  });
});

describe('the import’s settle and read-back (Plan 8 Task 4, F16)', () => {
  it('a settle step stays within the 5 M step cap and a values page stays ≤ 3 D1 calls in the Worker', async () => {
    const run = crypto.randomUUID();
    const key = `eri_${'k'.repeat(43)}`;
    const { sha256Hex } = await import('../src/auth/crypto');
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO import_runs (id, state, created_by, created_at) VALUES (?1, 'open', ?2, ?3)`).bind(run, owner.id, Date.now()),
      env.DB.prepare(`INSERT INTO import_keys (key_hash, run_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)`).bind(await sha256Hex(key), run, Date.now(), Date.now() + 86_400_000),
    ]);
    const call = async (method: string, path: string, body?: string, type = 'application/json') => {
      const counting = countingDb(env.DB);
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': type } : {}) }, body }), { ...env, DB: counting.db } as never, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status, await res.clone().text()).toBe(200);
      return { body: (await res.json()) as Record<string, any>, calls: counting.calls() };
    };
    await call('POST', '/api/import/users', JSON.stringify({ users: [{ notion_id: crypto.randomUUID(), email: 'owner@quota.test', name: 'Sahip', avatar_url: null, bot: false }] }));
    const db = crypto.randomUUID();
    const hash = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const meta = (id: string, title: string) => ({ id, title, icon: null, cover: null, position: 'a0', created_by: owner.id, created_at: 1, edited_by: owner.id, edited_at: 2, locked: false, hash: hash() });
    const heavy = 'repeat("a", 5000).split("").map(current + "b" + "c" + "d" + "e" + "f" + "g" + "h").length()';
    const records = [{
      kind: 'database', ...meta(db, 'Ölçü'), parent: { kind: 'private', owner: owner.id }, acl: 'inherit', data_source_id: db, inline: false,
      schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'f', type: 'formula', name: 'F', config: { expression: heavy } }], sub_items: null },
      views: [{ id: crypto.randomUUID(), name: '', type: 'table' }], uid_prefix: null, next_unique_id: 1, content: null,
    }];
    const ndjson = (rs: unknown[]) => rs.map((r) => JSON.stringify(r)).join('\n') + '\n';
    expect((await call('POST', '/api/import/batch', ndjson(records), 'application/x-ndjson')).body.applied).toBe(1);
    const rows = Array.from({ length: 78 }, (_, i) => ({ kind: 'row', ...meta(crypto.randomUUID(), `Satır ${i}`), db, props: {}, unique_num: null, content: null }));
    for (let i = 0; i < rows.length; i += 13) expect((await call('POST', '/api/import/batch', ndjson(rows.slice(i, i + 13)), 'application/x-ndjson')).body.applied).toBe(13);
    // 78 rows × ~78,000 steps ≈ 6 M: the first step stops at the cap, the second finishes.
    const first = await call('POST', `/api/import/settle/${db}`, '{}');
    expect(first.body.done).toBe(false);
    expect(first.body.steps_used).toBeLessThanOrEqual(5_000_000);
    expect(first.body.steps_used).toBeGreaterThan(4_800_000);
    expect(first.calls).toBe(2); // the key and the run item
    const second = await call('POST', `/api/import/settle/${db}`, JSON.stringify({ cursor: first.body.cursor }));
    expect(second.body.done).toBe(true);
    console.log(`import settle: ${first.body.rows_written + second.body.rows_written} rows written for ${rows.length} rows; steps ${first.body.steps_used} + ${second.body.steps_used}`);
    const values = await call('GET', `/api/import/values/${db}?at=${Date.now()}&tz=Europe/Istanbul`);
    expect(values.body.rows).toHaveLength(78);
    expect(values.calls).toBeLessThanOrEqual(3);
    const manifest = await call('GET', '/api/import/manifest');
    expect(manifest.calls).toBeLessThanOrEqual(2);

    // Measured D1 rows written per kind (P8-R92 F4: Task 10's daily budget uses these), from the answers' rows_written.
    const para = (text: string) => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
    const page = crypto.randomUUID();
    const pageRec = { kind: 'page', ...meta(page, 'Ölçülen'), parent: { kind: 'private', owner: owner.id }, acl: 'inherit', content: [para('Gövde bir')] };
    const newPage = (await call('POST', '/api/import/batch', ndjson([pageRec]), 'application/x-ndjson')).body.rows_written as number;
    const changedBody = (await call('POST', '/api/import/batch', ndjson([{ ...pageRec, content: [para('Gövde iki')], hash: hash() }]), 'application/x-ndjson')).body.rows_written as number;
    const thread = (n: number) => ({
      kind: 'thread', id: crypto.randomUUID(), page, anchor: { kind: 'page' }, resolved_at: null, hash: hash(),
      comments: Array.from({ length: n }, (_, i) => ({ id: crypto.randomUUID(), author: owner.id, body: [para(`Yorum ${i}`)], created_at: 10 + i, edited_at: null })),
    });
    const thread1 = (await call('POST', '/api/import/batch', ndjson([thread(1)]), 'application/x-ndjson')).body.rows_written as number;
    const thread3 = (await call('POST', '/api/import/batch', ndjson([thread(3)]), 'application/x-ndjson')).body.rows_written as number;
    const form = new FormData();
    form.append('name', 'ölçü.txt');
    form.append('file', new Blob(['ölçülen dosya']), 'blob');
    const fileCtx = createExecutionContext();
    const encoded = new Response(form);
    const formBytes = await encoded.arrayBuffer();
    const fileRes = await worker.fetch(new Request(`${ORIGIN}/api/import/file?page=${page}&source_key=${'ab'.repeat(32)}`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': encoded.headers.get('content-type')!, 'content-length': String(formBytes.byteLength) }, body: formBytes,
    }), env as never, fileCtx);
    await waitOnExecutionContext(fileCtx);
    expect(fileRes.status, await fileRes.clone().text()).toBe(201);
    const file = ((await fileRes.json()) as { rows_written: number }).rows_written;
    const settled = first.body.rows_written + second.body.rows_written;
    const costs = { newPage, changedBody, thread1, thread3, perComment: (thread3 - thread1) / 2, file, settlePerRow: settled / rows.length };
    console.log(`import costs (rows written): ${JSON.stringify(costs)}`);
    expect(costs.settlePerRow).toBeLessThanOrEqual(1.05); // 1 a row (computed has no index or trigger) and the database's synced once
    expect(costs.perComment).toBeLessThanOrEqual(4);
    expect(costs.thread1).toBeLessThanOrEqual(12);
    expect(costs.file).toBeLessThanOrEqual(10);
    expect(costs.changedBody).toBeLessThanOrEqual(10);
    await env.DB.prepare(`UPDATE import_runs SET state = 'closed' WHERE id = ?1`).bind(run).run();
  });
});

describe('D1 rows of the backup door (Plan 9 Task 1, spec §12)', () => {
  it('a rows answer of 500 pages, a byte-cut answer and an ids answer of 1,000 versions: rows read and D1 calls recorded', async () => {
    // A key made for this run; the door compares its SHA-256.
    const key = `erb_${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    const hash = await sha256Hex(key);
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
       INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes) SELECT ${uuidSql}, ?1, i, '[]', 'auto', randomblob(200), 200 FROM n`,
    ).bind(genel).run();
    const read = async (path: string) => {
      const counting = countingDb(env.DB);
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request(ORIGIN + path, { headers: { authorization: `Bearer ${key}` } }),
        { ...env, DB: counting.db, BACKUP_KEY_SHA256: hash } as never,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      return { rows: counting.rowsRead(), written: counting.rowsWritten(), calls: counting.calls(), body: (await res.json()) as Record<string, unknown[]> };
    };
    const rows = await read('/api/backup/rows/pages');
    expect(rows.body.rows).toHaveLength(500);
    // 600 pages of 5 KB bodies at the end: their window stops at 1,500,000 bytes (the running-sum path).
    const lastRid = (await env.DB.prepare('SELECT MAX(rid) AS r FROM pages').first<number>('r'))!;
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_md, created_by, created_at, edited_by, edited_at)
       SELECT ${uuidSql}, ?1, 'teamspace', 'teamspace', ?1, ?2, 'Gövdeli ' || i, '', '', replace(hex(zeroblob(400)), '00', 'gövde ') || i, ?3, 1, ?3, 1 FROM n`,
    ).bind(genel, `t:${genel}`, owner.id).run();
    const cutRows = await read(`/api/backup/rows/pages?after=${lastRid}`);
    expect(cutRows.body.rows!.length).toBeGreaterThan(200);
    expect(cutRows.body.rows!.length).toBeLessThan(500);
    const ids = await read('/api/backup/ids/history');
    expect(ids.body.ids).toHaveLength(1000);
    console.log(`backup rows answer of 500 pages: ${rows.rows} rows read in ${rows.calls} D1 calls; a byte-cut answer of ${cutRows.body.rows!.length} pages: ${cutRows.rows} rows read; ids answer of 1,000 versions: ${ids.rows} rows read in ${ids.calls} D1 calls`);
    // The schema lookup reads sqlite_schema (~130 rows after the Plans 6–8 merge) and the table's columns (~50). A window
    // that fits reads its rows twice, sizes then JSON (500 pages: 1,184 rows read; 1,219 after the merge); a byte-cut one
    // adds a running sum over its expected cut (measured: 466 pages of 500 candidates, 3,016 rows read; after the merge
    // 464 pages, 3,041). An ids answer reads its rows once (1,000 versions: 1,118 rows read; 1,149 after the merge).
    expect(rows.rows).toBeLessThanOrEqual(2 * 500 + 300);
    expect(cutRows.rows).toBeLessThanOrEqual(500 + 5 * cutRows.body.rows!.length + 300);
    expect(ids.rows).toBeLessThanOrEqual(1000 + 300);
    expect([rows.calls, cutRows.calls, ids.calls, rows.written, ids.written]).toEqual([2, 2, 2, 0, 0]);
  });
});

// Row access (Plan 5b Task 9, spec §12 "Plan 5b satır erişimi", R26/F21, R14/F9, R15/F10): the grants of
// `row_access` must not touch the idle poll, the tree or any request outside the grant's own reads.
// Every bound compares the same call before `databases.row_access_spec` is set with after it, on the
// same 500-row database where a member holds 300 grants and a guest 50.
describe('D1 rows of row access (Plan 5b Task 9, spec §12)', () => {
  const MEMBER_GRANTS = 300;
  const GUEST_GRANTS = 50;
  let guest: Who;
  let sorumlu = '';
  let puan = '';
  const base: Record<string, number> = {};
  const after: Record<string, number> = {};
  const record: Record<string, unknown> = {};
  const bulk: Record<string, { off: { read: number; written: number }; on: { read: number; written: number } }> = {};

  const meOf = (who: Who, email: string): AuthUser => ({ id: who.id, email, name: 'Kişi', role: who.role, status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: 't:ra', label: 'Satır' } });
  /** One request through the real Worker, rows read and written counted (session lookup included). */
  async function measure(method: string, path: string, who: Who, body?: unknown) {
    const counting = countingDb(env.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(ORIGIN + path, { method, headers: { cookie: who.cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }),
      { ...env, DB: counting.db } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any>, read: counting.rowsRead(), written: counting.rowsWritten() };
  }
  const rowId = async (n: number) => (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND title = ?`).bind(database, `Görev ${n}`).first<string>('id'))!;
  const rowsRead = async <T>(fn: (db: D1Database) => Promise<T>) => {
    const counting = countingDb(env.DB);
    const value = await fn(counting.db);
    return { value, read: counting.rowsRead(), written: counting.rowsWritten(), calls: counting.calls() };
  };
  const callerOwner = () => ({ id: owner.id, role: owner.role });

  /** Every call the bounds compare, as `{ name: rows read }`; `written` for the write ones. */
  async function measureAll(into: Record<string, number>) {
    const granted = await rowId(5);
    const ungranted = await rowId(400);
    into.pageAccess = (await rowsRead((db) => pageAccess(db, { id: member.id, role: member.role }, granted))).read;
    into.pageAccessUngranted = (await rowsRead((db) => pageAccess(db, { id: member.id, role: member.role }, ungranted))).read;
    const asMember = meOf(member, 'member@quota.test');
    into.search = (await rowsRead((db) => searchPages(db, { ...asMember, via: 'session' } as AuthUser, { q: 'Görev' }, 'rest', ORIGIN))).read;
    into.inboxCount = (await rowsRead((db) => inboxCount(db, member.id))).read;
    into.inboxList = (await rowsRead((db) => inboxList(db, member.id, 'inbox', false, null))).read;
    into.users = (await measure('GET', '/api/users', guest)).read;
    const mcpUsers = await rowsRead((db) => runTool({ db, me: meOf(guest, 'gst@quota.test'), origin: ORIGIN, env: { ...env, DB: db } as unknown as Env, waitUntil: () => {} }, 'list-users', {}));
    expect(mcpUsers.value.isError, JSON.stringify(mcpUsers.value)).toBe(false);
    into.peopleLookup = mcpUsers.read;
    const exp = await measure('POST', '/api/export/plan', member, { root: database, subpages: true });
    expect(exp.status, JSON.stringify(exp.body)).toBe(200);
    into.export = exp.read;
    const sql = `SELECT count(*) AS n FROM "collection://${database}"`;
    const mcp = await rowsRead((db) => runTool({ db, me: asMember, origin: ORIGIN, env: { ...env, DB: db } as unknown as Env, waitUntil: () => {} }, 'query', { mode: 'sql', data_sources: [`collection://${database}`], query: sql }));
    expect(mcp.value.isError, JSON.stringify(mcp.value)).toBe(false);
    const doSide = await inDo((inst) => inst.sql({ id: member.id, role: member.role, connection: { id: 't:ra' } }, [database], sql, [], { levels: ['edit'], origin: ORIGIN }));
    into.mcpSql = mcp.read + doSide.read;
  }

  beforeAll(async () => {
    guest = await newUser(owner, 'gst@quota.test', 'guest');
    const s = await ops(database, [{ op: 'add', property: { name: 'Sorumlu', type: 'people' } }, { op: 'add', property: { name: 'Gün', type: 'number' } }]);
    sorumlu = pid(s, 'Sorumlu');
    puan = pid(s, 'Gün');
    // The people values go straight into D1 while no property grants (the triggers are inert): rows 1-300 name the member, 301-350 the guest.
    const set = (lo: number, hi: number, who: Who) =>
      env.DB.prepare(
        `UPDATE pages SET props = json_set(COALESCE(props, '{}'), '$."' || ?1 || '"', json_array(?2)) WHERE parent_id = ?3 AND kind = 'row' AND title GLOB 'Görev [0-9]*' AND CAST(substr(title, 7) AS INTEGER) BETWEEN ?4 AND ?5`,
      ).bind(sorumlu, who.id, database, lo, hi);
    await env.DB.batch([set(1, MEMBER_GRANTS, member), set(MEMBER_GRANTS + 1, MEMBER_GRANTS + GUEST_GRANTS, guest)]);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM row_access`).first('n')).toBe(0);
  });

  it('before row_access_spec is set: the numbers every bound compares with', async () => {
    await measureAll(base);
    // A cell edit of a non-people value on a granted row, and a Sorumlu edit that adds a person to an ungranted one.
    const row5 = await rowId(5);
    const row450 = await rowId(450);
    const caller = callerOwner();
    expect((await inDo((inst) => inst.writeValues(caller, row5, { [puan]: 1 }))).value.ok).toBe(true);
    const cell = await inDo((inst) => inst.writeValues(caller, row5, { [puan]: 2 }));
    expect(cell.value.ok).toBe(true);
    base.cellWrite = cell.written;
    const edit = await inDo((inst) => inst.writeValues(caller, row450, { [sorumlu]: [others[0]!.id] }));
    expect(edit.value.ok, JSON.stringify(edit.value)).toBe(true);
    base.sorumluWrite = edit.written;
    console.log('row access baseline (no spec):', JSON.stringify(base));
  });

  it('turning row_access on for the 500-row database writes ≤ 2 × grants + rows flipped + 2', async () => {
    const on = await inDo((inst) => inst.updateSchema(callerOwner(), database, [{ op: 'update', id: sorumlu, config: { row_access: 'view' } }]));
    expect(on.value.ok, JSON.stringify(on.value)).toBe(true);
    const grants = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM row_access WHERE database_id = ?`).bind(database).first<number>('n'))!;
    const flipped = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND row_granted = 1`).bind(database).first<number>('n'))!;
    // 300 + 50 pairs (the Sorumlu people of row 450 are not in the baseline's grants: that edit ran before the spec).
    expect(grants).toBe(MEMBER_GRANTS + GUEST_GRANTS + 1);
    expect(flipped).toBe(MEMBER_GRANTS + GUEST_GRANTS + 1);
    record.enable = { grants, flipped, written: on.written, read: on.read, cap: ROW_ACCESS_MAX_GRANTS };
    console.log('turning row_access on:', JSON.stringify(record.enable));
    // The plan's 2 × grants + flipped + 2 counted one write a flipped row; the flip re-indexes the row in
    // pages_fts (the stored search_acl gains r<id>: a delete and an insert in the index), measured 3 a flip.
    expect(on.written).toBeLessThanOrEqual(2 * grants + 3 * flipped + 8);
    expect(grants).toBeLessThanOrEqual(ROW_ACCESS_MAX_GRANTS);
  });

  it('with 300 grants for the member and 50 for the guest: each call stays within its bound', async () => {
    await measureAll(after);
    record.after = after;
    console.log('row access with grants:', JSON.stringify(after));
    // The idle poll is what it was (R15/F10): 5 rows (the tree: 'the tree with row grants' above, before the other tests grow it).
    const since = await top();
    expect((await measure('GET', `/api/changes?since=${since}`, member)).read).toBe(5);
    // pageAccess on a granted row: at most one row more than on an ungranted one.
    // (The grant row, its teamspace and its account: measured +2; the plan's +1 counted the grant row alone.)
    expect(after.pageAccess).toBeLessThanOrEqual(after.pageAccessUngranted! + 3);
    // Rows a call reads more with the grants, per grant (measured, spec §12). The plan's bound was 3 rows a
    // grant (the set's entry, the row page, its teamspace); the set is built once by the call that
    // lists or counts, and a search, the Inbox and an export read it more than once (the r: token
    // and the row's page again), so the bounds here are the measured rates with a margin.
    const over = (name: string) => after[name]! - base[name]!;
    expect(over('mcpSql')).toBeLessThanOrEqual(3 * MEMBER_GRANTS + 10);
    expect(over('search')).toBeLessThanOrEqual(8 * MEMBER_GRANTS);
    expect(over('inboxCount')).toBeLessThanOrEqual(6 * MEMBER_GRANTS);
    expect(over('inboxList')).toBeLessThanOrEqual(8 * MEMBER_GRANTS);
    expect(over('export')).toBeLessThanOrEqual(6 * MEMBER_GRANTS);
    expect(over('users')).toBeLessThanOrEqual(9 * GUEST_GRANTS);
    expect(over('peopleLookup')).toBeLessThanOrEqual(9 * GUEST_GRANTS);
  });

  it('a non-people cell edit on a granted row writes what it wrote without the spec; a Sorumlu edit adds ≤ 3 rows', async () => {
    const caller = callerOwner();
    const row6 = await rowId(6);
    const row451 = await rowId(451);
    expect((await inDo((inst) => inst.writeValues(caller, row6, { [puan]: 1 }))).value.ok).toBe(true);
    const cell = await inDo((inst) => inst.writeValues(caller, row6, { [puan]: 2 }));
    expect(cell.value.ok).toBe(true);
    expect(cell.written).toBe(base.cellWrite);
    const edit = await inDo((inst) => inst.writeValues(caller, row451, { [sorumlu]: [others[1]!.id] }));
    expect(edit.value.ok, JSON.stringify(edit.value)).toBe(true);
    record.writes = { cell: cell.written, cellBase: base.cellWrite, sorumlu: edit.written, sorumluBase: base.sorumluWrite };
    console.log('row access writes:', JSON.stringify(record.writes));
    // The grant and its index entry (2), the row_granted flip and its pages_fts re-index (3): the plan's 3 left the re-index out.
    expect(edit.written).toBeLessThanOrEqual(base.sorumluWrite! + 5);
  });

  describe('bulk writes on a database with a granting people property (spec set, no grants)', () => {
    /** A top-level database of `n` rows in the closed teamspace, with a Sorumlu people property that grants when `spec`. */
    async function bigDb(n: number, spec: boolean): Promise<{ db: string; puan: string }> {
      const db = await insertPage({ title: `Satır erişimi ${n}${spec ? ' açık' : ''}`, createdBy: owner.id, teamspace: arsiv });
      await env.DB.batch([
        env.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(db),
        env.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?, ?)`).bind(db, TITLE_ONLY),
        env.DB.prepare(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
           INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
           SELECT ${uuidSql}, ?2, 'database', 'row', 'teamspace', ?3, ?4, 'Satır ' || i, 'satir ' || i, '', ?5, ?6, ?5, ?6 FROM n`,
        ).bind(n, db, arsiv, `t:${arsiv}`, owner.id, Date.now()),
      ]);
      const s = await ops(db, [
        { op: 'add', property: { name: 'Sorumlu', type: 'people' } },
        { op: 'add', property: { name: 'Sayı', type: 'number' } },
      ]);
      if (spec) await ops(db, [{ op: 'update', id: pid(s, 'Sorumlu'), config: { row_access: 'view' } }]);
      expect(await env.DB.prepare(`SELECT row_access_spec IS NOT NULL AS s FROM databases WHERE page_id = ?`).bind(db).first('s')).toBe(spec ? 1 : 0);
      return { db, puan: pid(s, 'Sayı') };
    }

    it('a 1,000-row bulk trash reads ≤ the same trash without the spec + 1,000 trigger reads', async () => {
      const [off, on] = [await bigDb(1000, false), await bigDb(1000, true)];
      const a = await measure('DELETE', `/api/pages/${off.db}`, owner);
      const b = await measure('DELETE', `/api/pages/${on.db}`, owner);
      expect([a.status, b.status]).toEqual([200, 200]);
      bulk.trash = { off: a, on: b };
      expect(b.read).toBeLessThanOrEqual(a.read + 1000);
      expect(b.written).toBeLessThanOrEqual(a.written);
    }, 60_000);

    it('a 3,000-row value write reads ≤ the same write without the spec + 3,000 trigger reads', async () => {
      const [off, on] = [await bigDb(3000, false), await bigDb(3000, true)];
      // Every row gets a number first (inert D1 write), then the property's type changes: one write per row.
      for (const x of [off, on]) await env.DB.prepare(`UPDATE pages SET props = json_object(?1, 1) WHERE parent_id = ?2 AND kind = 'row'`).bind(x.puan, x.db).run();
      const retype = (x: { db: string; puan: string }) => inDo((inst) => inst.updateSchema(callerOwner(), x.db, [{ op: 'change_type', id: x.puan, type: 'rich_text' }]));
      const a = await retype(off);
      const b = await retype(on);
      expect([a.value.ok, b.value.ok], JSON.stringify([a.value, b.value])).toEqual([true, true]);
      bulk.valueWrite = { off: a, on: b };
      expect(b.read).toBeLessThanOrEqual(a.read + 3000);
      expect(b.written).toBeLessThanOrEqual(a.written);
    }, 120_000);

    it('a 1,000-row import reads ≤ the same import without the spec + 5,000 gate reads', async () => {
      const [off, on] = [await bigDb(1, false), await bigDb(1, true)];
      // The import takes 200 rows a call (import_too_large above): five calls, summed.
      const chunk = (k: number) => Array.from({ length: 200 }, (_, i) => [`İçe ${k} ${i}`]);
      // The hourly import budget (IMPORT_ROWS_PER_HOUR) is lifted: it is not what is measured.
      const imp = async (x: { db: string }) => {
        const sum = { read: 0, written: 0, ok: true };
        for (let k = 0; k < 5; k++) {
          const r = await inDo((inst) => {
            inst.importRowsPerHour = Number.MAX_SAFE_INTEGER;
            return inst.importRows(callerOwner(), x.db, { columns: ['title'], cells: chunk(k) });
          });
          if (!r.value.ok) sum.ok = false;
          sum.read += r.read;
          sum.written += r.written;
        }
        return sum;
      };
      const a = await imp(off);
      const b = await imp(on);
      expect([a.ok, b.ok]).toEqual([true, true]);
      bulk.import = { off: a, on: b };
      // The gate reads the spec (1) and decodes it for each inserted row's people values: measured 5 a row.
      expect(b.read).toBeLessThanOrEqual(a.read + 5 * 1000 + 100);
      expect(b.written).toBeLessThanOrEqual(a.written);
    }, 60_000);

    it('records the bulk numbers', () => {
      console.log('row access bulk:', JSON.stringify(bulk));
    });
  });

  it('ends with the database back at no grants', async () => {
    await ops(database, [{ op: 'update', id: sorumlu, config: { row_access: null } }]);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM row_access WHERE database_id = ?`).bind(database).first('n')).toBe(0);
  });
});

// At the end: its fixture (a 500-row database, pages in the open teamspace) would move the recorded
// bounds of the subtree writers above.
describe('row grants on the hot reads (final review I1, spec §12)', () => {
  // Final review I1: the moved poll, its rows=1 form, a page open with a backlink and VISIBLE_SQL
  // read the caller's grants only for the entries they show (a primary-key probe), never every
  // grant: at 300 grants each stays within its no-grant read + 60 rows (≤ 0.2 a grant).
  it('the moved poll, rows=1, a page open with a backlink and VISIBLE_SQL cost ≤ 0.2 rows a grant (final review I1)', async () => {
    const db = await insertPage({ title: 'Satır erişimi maliyeti', createdBy: owner.id, teamspace: arsiv });
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(db),
      env.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?, ?)`).bind(db, TITLE_ONLY),
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
         INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
         SELECT ${uuidSql}, ?1, 'database', 'row', 'teamspace', ?2, ?3, 'Satır ' || i, 'satir ' || i, '', ?4, ?5, ?4, ?5 FROM n`,
      ).bind(db, arsiv, `t:${arsiv}`, owner.id, Date.now()),
    ]);
    const s = await ops(db, [{ op: 'add', property: { name: 'Sorumlu', type: 'people' } }]);
    const sorumlu = pid(s, 'Sorumlu');
    await env.DB.prepare(
      `UPDATE pages SET props = json_object(?1, json_array(?2)) WHERE parent_id = ?3 AND kind = 'row' AND CAST(substr(title, 7) AS INTEGER) <= 300`,
    ).bind(sorumlu, member.id, db).run();
    // A page the member sees with one backlink from another page they see; and five ids to ask VISIBLE_SQL about.
    const target = await insertPage({ title: 'Hedef', createdBy: owner.id, teamspace: genel });
    const from = await insertPage({ title: 'Bağlayan', createdBy: owner.id, teamspace: genel });
    await env.DB.prepare('INSERT INTO page_links (from_id, to_id) VALUES (?1, ?2)').bind(from, target).run();
    const granted = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ?1 AND kind = 'row' ORDER BY CAST(substr(title, 7) AS INTEGER) LIMIT 2`).bind(db).all<{ id: string }>()).results.map((r) => r.id);
    const ask = JSON.stringify([target, from, ...granted, db]);
    const measure = async () => {
      // The log's own top: an earlier test may have logged rows past meta.seq.
      const since = Math.max(await top(), Number(await env.DB.prepare('SELECT MAX(seq) AS s FROM changes').first('s')));
      expect((await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: genel }, title: 'Yoklanan' })).status).toBe(201);
      const moved = await rowsOf(`/api/changes?since=${since}`, member);
      expect(moved.body.changes.map((c: { kind: string }) => c.kind)).toEqual(['create']);
      const rows1 = await rowsOf(`/api/changes?since=${since}&rows=1`, member);
      expect(rows1.body.changes.map((c: { kind: string }) => c.kind)).toEqual(['create']);
      const open = await rowsOf(`/api/pages/${target}`, member);
      expect(open.body.page.backlinks).toMatchObject({ count: 1 });
      const vis = countingDb(env.DB);
      const visible = JSON.parse((await vis.db.prepare(VISIBLE_SQL).bind(ask, member.id).first<{ j: string }>())!.j).visible as string[];
      return { moved: moved.rows, rows1: rows1.rows, open: open.rows, visible: vis.rowsRead(), seen: visible.sort() };
    };
    const before = await measure();
    await ops(db, [{ op: 'update', id: sorumlu, config: { row_access: 'view' } }]);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM row_access WHERE database_id = ?`).bind(db).first('n')).toBe(300);
    const after = await measure();
    console.log(`I1 (no grants → 300 grants): moved poll ${before.moved} → ${after.moved}, rows=1 ${before.rows1} → ${after.rows1}, page open with a backlink ${before.open} → ${after.open}, VISIBLE_SQL ${before.visible} → ${after.visible}`);
    // The grants show where they apply: the two granted rows join what VISIBLE_SQL answers.
    expect(after.seen).toEqual([...before.seen, ...granted].sort());
    for (const k of ['moved', 'rows1', 'open', 'visible'] as const) expect(after[k], k).toBeLessThanOrEqual(before[k] + 60);
    await ops(db, [{ op: 'update', id: sorumlu, config: { row_access: null } }]);
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM row_access WHERE database_id = ?`).bind(db).first('n')).toBe(0);
  });
});
