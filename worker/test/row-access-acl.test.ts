import { env, SELF } from 'cloudflare:test';
import { ALL_CAPABILITIES } from '@ernation/shared';
import type { AuthUser } from '../src/auth/session';
import { runTool } from '../src/mcp/tools';
import type { GrantLevel, Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  aclRankSql,
  hasFullSql,
  myAclsSql,
  pageAccess,
  pageRankInSql,
  pageSeenProbeSql,
  pageSeenSql,
  rankOnPageSql,
  rankSql,
  myPrincipalsSql,
  rowGrantRankSql,
  type Caller,
} from '../src/acl/acl';
import type { Env } from '../src/env';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';

// The permission engine learns row grants (Plan 5b Task 2): a person listed in a people property
// whose config has `row_access` gets that level on the row's page (`row_access`, Task 1). The
// level is the higher of the ACL level and the grant, then the Plan 8 import cap (R8/F3). Only
// the row page itself; never sharing, moving, trashing or purging (`hasFullSql` stays ACL-only,
// R10/F5); never under a `p:` ACL, a template, under a template, an archived teamspace or for a
// disabled account (P5b-R1, R22/F17).

const e = env as unknown as Env;
let owner: Who;
/** A member with `view` on the databases' parent page. */
let m: Who;
/** A guest with no ACL access at all. */
let g: Who;
/** A member who owns a private section. */
let n: Who;
/** A member that only a private share names. */
let x: Who;
let ts = '';
let ts2 = '';
/** A private teamspace: not listed for a member outside it. */
let tsHidden = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@satiracl.test');
  m = await newUser(owner, 'uye@satiracl.test', 'member');
  g = await newUser(owner, 'misafir@satiracl.test', 'guest');
  n = await newUser(owner, 'ozel@satiracl.test', 'member');
  x = await newUser(owner, 'diger@satiracl.test', 'member');
  ts = await createTeamspace(owner, 'Satır ACL', 'closed');
  ts2 = await createTeamspace(owner, 'Arşivlenecek', 'closed');
  tsHidden = await createTeamspace(owner, 'Gizli alan', 'private');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));
const archivable = dbHelpers(() => ({ owner, teamspace: ts2 }));
const hidden = dbHelpers(() => ({ owner, teamspace: tsHidden }));

const caller = (who: Who): Caller => ({ id: who.id, role: who.role });
const PROPS = [
  { name: 'Sorumlu', type: 'people' },
  { name: 'İzleyen', type: 'people' },
  { name: 'Durum', type: 'status' },
];

/** A database "Görevler" (Sorumlu, İzleyen, Durum) under a page where the owner has `full` and `others` the given levels. */
async function gorevler(levels: { sorumlu?: GrantLevel; izleyen?: GrantLevel }, others: [Who, Level][] = [[m, 'view']], helpers = { newDb }) {
  const { id: db, schema, parent } = await helpers.newDb(owner, 'Görevler', PROPS, others);
  const sorumlu = pid(schema, 'Sorumlu');
  const izleyen = pid(schema, 'İzleyen');
  const list = [];
  if (levels.sorumlu) list.push({ op: 'update', id: sorumlu, config: { row_access: levels.sorumlu } });
  if (levels.izleyen) list.push({ op: 'update', id: izleyen, config: { row_access: levels.izleyen } });
  if (list.length) await ops(owner, db, list);
  return { db, parent, sorumlu, izleyen, durum: pid(schema, 'Durum') };
}

/** Writes people values straight into D1 (the triggers derive the grants), for people the routes would not list. */
async function listIn(row: string, prop: string, people: Who[]) {
  await e.DB.prepare(`UPDATE pages SET props = json_set(COALESCE(props, '{}'), '$."' || ?2 || '"', json(?3)) WHERE id = ?1`)
    .bind(row, prop, JSON.stringify(people.map((p) => p.id))).run();
}

const rankOn = async (who: Who, page: string, sql = rankOnPageSql('p', '?2')) =>
  (await e.DB.prepare(`SELECT ${sql} AS r FROM pages p WHERE p.id = ?1`).bind(page, who.id).first<number>('r'))!;
const grantRank = (who: Who, page: string) => rankOn(who, page, rowGrantRankSql('p', '?2'));
const access = async (who: Who, page: string) => (await pageAccess(e.DB, caller(who), page)).access!;
const hasFull = async (who: Who, page: string) => (await e.DB.prepare(`SELECT ${hasFullSql('?1', '?2')} AS f`).bind(page, who.id).first<number>('f'))!;
const status = async (who: Who, path: string) => (await send('GET', path, who)).status;

/**
 * `myAclsSql` exactly as it was before Plan 5b (e1aa419): the snapshot `'none'` must match.
 */
function legacyMyAclsSql(uid: string): string {
  return `SELECT acl_id, MAX(r) AS r FROM (
    SELECT 'p:' || ${uid} AS acl_id, 5 AS r
    UNION ALL
    SELECT op.acl_id, 5 FROM pages op
    WHERE op.space_kind = 'private' AND op.perm_custom = 1 AND op.space_id = ${uid} AND op.acl_id = 'c:' || op.id
    UNION ALL
    SELECT g.acl_id, ${rankSql('g.level')} FROM acl_grants g
    WHERE g.principal IN (${myPrincipalsSql(uid)}) AND g.level <> 'none' AND CASE substr(g.acl_id, 1, 2)
      WHEN 't:' THEN EXISTS (SELECT 1 FROM teamspaces t WHERE t.id = substr(g.acl_id, 3) AND t.archived_at IS NULL)
      WHEN 'c:' THEN EXISTS (
        SELECT 1 FROM pages cp LEFT JOIN teamspaces ct ON cp.space_kind = 'teamspace' AND ct.id = cp.space_id
        WHERE cp.id = substr(g.acl_id, 3)
          AND ((cp.space_kind = 'teamspace' AND ct.id IS NOT NULL AND ct.archived_at IS NULL)
            OR (cp.space_kind = 'private' AND g.principal = 'u:' || ${uid})))
      ELSE 0 END
  ) GROUP BY acl_id`;
}

type AclRow = { acl_id: string; r: number };
const aclSet = async (sql: string, ...binds: unknown[]) =>
  (await e.DB.prepare(`SELECT acl_id, r FROM (${sql}) ORDER BY acl_id`).bind(...binds).all<AclRow>()).results;

describe('row grants in the permission engine (Plan 5b Task 2)', () => {
  it('the level is the higher of ACL and grant', async () => {
    const t = await gorevler({ sorumlu: 'edit', izleyen: 'view' });
    const [a, b] = await rows(owner, t.db, [
      { title: 'A', values: { [t.sorumlu]: [m.id], [t.izleyen]: [owner.id] } },
      { title: 'B', values: { [t.sorumlu]: [owner.id] } },
    ]);
    const onA = await access(m, a.id);
    const onB = await access(m, b.id);
    expect([onA.level, onA.readLevel, onA.aclLevel, onA.rowGrant]).toEqual(['edit', 'edit', 'view', 'edit']);
    expect([onB.level, onB.readLevel, onB.aclLevel, onB.rowGrant]).toEqual(['view', 'view', 'view', null]);
    expect([await rankOn(m, a.id), await rankOn(m, b.id)]).toEqual([4, 1]);
    expect([await grantRank(m, a.id), await grantRank(m, b.id)]).toEqual([4, 0]);
    // A grant never lowers: the owner, full on D, listed at view on A.
    const own = await access(owner, a.id);
    expect([own.level, own.aclLevel, own.rowGrant]).toEqual(['full', 'full', 'view']);
    expect(await rankOn(owner, a.id)).toBe(5);
    // The database is untouched: view.
    expect((await access(m, t.db)).level).toBe('view');
  });

  it('grant-only guest sees the row and nothing around it', async () => {
    const t = await gorevler({ sorumlu: 'view' });
    const [a, b, c] = await rows(owner, t.db, [{ title: 'A' }, { title: 'B' }, { title: 'C' }]);
    const treeBefore = await json(await send('GET', '/api/tree', g));
    // C is shared with G on its own (c:C): the masking a grant-only reader must match.
    expect((await send('PUT', `/api/pages/${c.id}/share`, owner, { principal: `u:${g.id}`, level: 'view' })).status).toBe(200);
    const treeShared = await json(await send('GET', '/api/tree', g));
    await listIn(a.id, t.sorumlu, [g]);

    const res = await send('GET', `/api/pages/${a.id}`, g);
    expect(res.status).toBe(200);
    const page = (await json(res)).page;
    expect(page.level).toBe('view');
    const shared = (await json(await send('GET', `/api/pages/${c.id}`, g))).page;
    const around = (p: Record<string, unknown>) => ({ parent_id: p.parent_id, parent_kind: p.parent_kind, space_kind: p.space_kind, space_id: p.space_id });
    expect(around(page)).toEqual(around(shared));
    expect(page.parent_id ?? null).toBeNull();
    expect(page.space_id ?? null).toBeNull();

    for (const path of [`/api/pages/${t.db}`, `/api/databases/${t.db}`, `/api/pages/${b.id}`, `/api/pages/${t.parent}`]) expect(await status(g, path), path).toBe(404);
    // The tree is what it was with C shared: nothing new (rows are no tree pages).
    expect(await json(await send('GET', '/api/tree', g))).toEqual(treeShared);
    expect(treeShared.pages).toEqual(treeBefore.pages);
  });

  it('a member reaching a row only through a grant gets the masking of a hidden teamspace (hidden == missing)', async () => {
    const t = await gorevler({ sorumlu: 'view' }, [], hidden);
    const [a, c] = await rows(owner, t.db, [{ title: 'A' }, { title: 'C' }]);
    await listIn(a.id, t.sorumlu, [x]);
    // C is shared with x on its own: the answer for a page whose teamspace x cannot see.
    expect((await send('PUT', `/api/pages/${c.id}/share`, owner, { principal: `u:${x.id}`, level: 'view' })).status).toBe(200);
    const page = (await json(await send('GET', `/api/pages/${a.id}`, x))).page;
    const shared = (await json(await send('GET', `/api/pages/${c.id}`, x))).page;
    expect(page.level).toBe('view');
    const around = (p: Record<string, unknown>) => ({ parent_id: p.parent_id ?? null, parent_kind: p.parent_kind ?? null, space_kind: p.space_kind, space_id: p.space_id ?? null });
    expect(around(page)).toEqual(around(shared));
    expect(page.space_id ?? null).toBeNull();
    expect(JSON.stringify(page)).not.toContain(tsHidden);
    // The MCP fetch of the same row names no teamspace either.
    const me = { id: x.id, email: 'diger@satiracl.test', name: 'X', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: 't:x', label: 'Satır' } } as AuthUser;
    const out = await runTool({ db: e.DB, me, origin: 'http://localhost', env: e, waitUntil: () => {} }, 'fetch', { id: a.id });
    expect(out.isError, JSON.stringify(out)).toBe(false);
    expect(out.content[0]!.text).not.toContain(tsHidden);
    expect(JSON.parse(out.content[0]!.text).space).toBeNull();
  });

  it('sub-pages of a granted row are not granted', async () => {
    const t = await gorevler({ sorumlu: 'edit' });
    const [a] = await rows(owner, t.db, [{ title: 'A' }]);
    await listIn(a.id, t.sorumlu, [g]);
    const sub = await insertPage({ title: 'Alt sayfa', createdBy: owner.id, parent: a.id });
    expect(await status(g, `/api/pages/${a.id}`)).toBe(200);
    expect(await status(g, `/api/pages/${sub}`)).toBe(404);
    expect(await rankOn(g, sub)).toBe(0);
    expect((await access(g, sub)).level).toBe('none');
  });

  it('rowGrantRankSql is 0 where a grant does not apply', async () => {
    const t = await gorevler({ sorumlu: 'edit' });
    const [live, tpl, under] = await rows(owner, t.db, [{ title: 'Canlı' }, { title: 'Şablon' }, { title: 'Şablon altında' }]);
    for (const r of [live, tpl, under]) await listIn(r.id, t.sorumlu, [g]);
    expect(await grantRank(g, live.id)).toBe(4);

    // A template row, and a row of an inline database under a template page (R22/F17). The triggers
    // derive nothing for them: the grant is written by hand to test the engine's own filter.
    await e.DB.prepare(`UPDATE pages SET template = 1 WHERE id = ?1`).bind(tpl.id).run();
    await e.DB.prepare(`UPDATE pages SET under_template = 1 WHERE id = ?1`).bind(under.id).run();
    for (const r of [tpl, under]) {
      await e.DB.prepare(`INSERT OR REPLACE INTO row_access (page_id, user_id, database_id, level) VALUES (?1, ?2, ?3, 'edit')`).bind(r.id, g.id, t.db).run();
      expect(await grantRank(g, r.id)).toBe(0);
      expect(await rankOn(g, r.id)).toBe(0);
      const got = await access(g, r.id);
      expect([got.level, got.rowGrant]).toEqual(['none', null]);
    }

    // An unshared private database (p:, P5b-R1): nobody, a member listed in it neither.
    const section = await insertPage({ title: 'Özel', createdBy: n.id, privateOf: n.id });
    const priv = await newDb(n, 'Özel görevler', PROPS, [], { parent: section });
    const psorumlu = pid(priv.schema, 'Sorumlu');
    await ops(n, priv.id, [{ op: 'update', id: psorumlu, config: { row_access: 'edit' } }]);
    const [pr] = await rows(n, priv.id, [{ title: 'Özel satır' }]);
    await listIn(pr.id, psorumlu, [g, m]);
    expect((await e.DB.prepare(`SELECT COUNT(*) AS c FROM row_access WHERE page_id = ?1`).bind(pr.id).first<number>('c'))).toBe(2);
    for (const who of [g, m]) {
      expect(await grantRank(who, pr.id)).toBe(0);
      expect((await access(who, pr.id)).level).toBe('none');
    }
    // Shared with someone else (u:, now c:<db>): the grants count.
    expect((await send('PUT', `/api/pages/${priv.id}/share`, n, { principal: `u:${x.id}`, level: 'view' })).status).toBe(200);
    expect(await grantRank(g, pr.id)).toBe(4);
    expect(await rankOn(g, pr.id)).toBe(4);
    expect((await access(g, pr.id)).level).toBe('edit');
    expect(await rankOn(g, priv.id)).toBe(0);

    // The database's teamspace archived.
    const arch = await gorevler({ sorumlu: 'edit' }, [], archivable);
    const [ar] = await rows(owner, arch.db, [{ title: 'Arşivde' }]);
    await listIn(ar.id, arch.sorumlu, [g]);
    expect(await grantRank(g, ar.id)).toBe(4);
    await e.DB.prepare('UPDATE teamspaces SET archived_at = ?1 WHERE id = ?2').bind(Date.now(), ts2).run();
    try {
      expect(await grantRank(g, ar.id)).toBe(0);
      expect(await rankOn(g, ar.id)).toBe(0);
      expect((await access(g, ar.id)).level).toBe('none');
    } finally {
      await e.DB.prepare('UPDATE teamspaces SET archived_at = NULL WHERE id = ?1').bind(ts2).run();
    }

    // G disabled.
    await e.DB.prepare('UPDATE users SET disabled_at = ?1 WHERE id = ?2').bind(Date.now(), g.id).run();
    try {
      expect(await grantRank(g, live.id)).toBe(0);
      expect(await rankOn(g, live.id)).toBe(0);
    } finally {
      await e.DB.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?1').bind(g.id).run();
    }
    expect(await grantRank(g, live.id)).toBe(4);
  });

  it('a row shared alone in a never-shared private database grants nobody through the database (P5b-R1, final review H2)', async () => {
    const y = await newUser(owner, 'adlanan@satiracl.test', 'member');
    const section = await insertPage({ title: 'Özel H2', createdBy: n.id, privateOf: n.id });
    const priv = await newDb(n, 'Özel H2 görevler', PROPS, [], { parent: section });
    const psorumlu = pid(priv.schema, 'Sorumlu');
    await ops(n, priv.id, [{ op: 'update', id: psorumlu, config: { row_access: 'edit' } }]);
    const [pr] = await rows(n, priv.id, [{ title: 'Yalnız paylaşılan satır' }]);
    await listIn(pr.id, psorumlu, [y]);
    expect(await status(y, `/api/pages/${pr.id}`)).toBe(404);

    // The owner shares the row alone with X: the row is c:<row>, the database stays p:.
    expect((await send('PUT', `/api/pages/${pr.id}/share`, n, { principal: `u:${x.id}`, level: 'view' })).status).toBe(200);
    expect((await e.DB.prepare('SELECT acl_id FROM pages WHERE id = ?1').bind(priv.id).first<string>('acl_id'))).toBe(`p:${n.id}`);
    expect(await status(x, `/api/pages/${pr.id}`)).toBe(200);

    // Y, named only in the granting property, still finds nothing, on every surface of the rule.
    expect(await status(y, `/api/pages/${pr.id}`)).toBe(404);
    expect(await status(y, `/api/pages/${pr.id}/properties`)).toBe(404);
    expect(await grantRank(y, pr.id)).toBe(0);
    expect(await rankOn(y, pr.id)).toBe(0);
    const got = await access(y, pr.id);
    expect([got.level, got.rowGrant]).toEqual(['none', null]);
    expect((await aclSet(myAclsSql('?1'), y.id)).filter((r) => r.acl_id === `r:${pr.id}`)).toEqual([]);
    const row = await e.DB.prepare(`WITH s AS MATERIALIZED (${myAclsSql('?1')}) SELECT ${pageSeenSql('p', 's')} AS seen, ${pageRankInSql('p', 's')} AS rin FROM pages p WHERE p.id = ?2`)
      .bind(y.id, pr.id).first<{ seen: number; rin: number }>();
    expect([row!.seen ? 1 : 0, row!.rin]).toEqual([0, 0]);
    // The /v1 block reads rank in TypeScript (levelFrom): the same answer.
    const token = await mintToken(y);
    const v1Read = () => SELF.fetch(`${ORIGIN}/v1/blocks/${pr.id}/children`, { headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03' } });
    expect((await v1Read()).status).toBe(404);

    // Once the owner shares the database itself (c:<db> on the database; the row keeps its own c:), the grant counts.
    expect((await send('PUT', `/api/pages/${priv.id}/share`, n, { principal: `u:${x.id}`, level: 'view' })).status).toBe(200);
    expect(await grantRank(y, pr.id)).toBe(4);
    expect(await rankOn(y, pr.id)).toBe(4);
    expect((await access(y, pr.id)).level).toBe('edit');
    expect(await status(y, `/api/pages/${pr.id}`)).toBe(200);
    expect((await v1Read()).status).toBe(200);
  });

  it('a grant on a row stamped with import_run gives at most view (409 import_locked on write)', async () => {
    const t = await gorevler({ sorumlu: 'edit' });
    const [a] = await rows(owner, t.db, [{ title: 'A' }]);
    await listIn(a.id, t.sorumlu, [g]);
    await e.DB.prepare(`UPDATE pages SET import_run = ?2 WHERE id = ?1`).bind(a.id, crypto.randomUUID()).run();
    try {
      const got = await access(g, a.id);
      expect([got.level, got.readLevel, got.aclLevel, got.rowGrant]).toEqual(['view', 'edit', 'none', 'edit']);
      const res = await send('PATCH', `/api/pages/${a.id}`, g, { title: 'Yeni' });
      expect(res.status).toBe(409);
      expect((await json(res)).code).toBe('import_locked');
      expect(await rankOn(g, a.id)).toBe(1);
    } finally {
      await e.DB.prepare(`UPDATE pages SET import_run = NULL WHERE id = ?1`).bind(a.id).run();
    }
    expect(await rankOn(g, a.id)).toBe(4);
  });

  it('hasFullSql is false on A for a full-grant-only guest', async () => {
    const t = await gorevler({ sorumlu: 'full' });
    const [a] = await rows(owner, t.db, [{ title: 'A' }]);
    await listIn(a.id, t.sorumlu, [g]);
    expect(await rankOn(g, a.id)).toBe(5);
    const got = await access(g, a.id);
    expect([got.level, got.aclLevel, got.rowGrant]).toEqual(['full', 'none', 'full']);
    expect(await hasFull(g, a.id)).toBe(0);
    expect(await hasFull(g, t.db)).toBe(0);
    // The owner, full through the ACL: true.
    expect(await hasFull(owner, a.id)).toBe(1);
  });

  it('myAclsSql scopes', async () => {
    const t = await gorevler({ sorumlu: 'edit', izleyen: 'view' });
    const other = await gorevler({ sorumlu: 'comment' });
    const [a, b] = await rows(owner, t.db, [{ title: 'A' }, { title: 'B' }]);
    const [o] = await rows(owner, other.db, [{ title: 'O' }]);
    await listIn(a.id, t.sorumlu, [g, m]);
    await listIn(b.id, t.izleyen, [g]);
    await listIn(o.id, other.sorumlu, [g]);

    for (const who of [owner, m, g, n, x]) {
      // 'none' is exactly the pre-0036 set.
      expect(await aclSet(myAclsSql('?1', 'none'), who.id)).toEqual(await aclSet(legacyMyAclsSql('?1'), who.id));
      // 'all' adds one r:<row> entry per applicable grant, at its rank.
      const all = await aclSet(myAclsSql('?1'), who.id);
      expect(all.filter((r) => !r.acl_id.startsWith('r:'))).toEqual(await aclSet(legacyMyAclsSql('?1'), who.id));
    }
    const all = await aclSet(myAclsSql('?1'), g.id);
    const rowsOf = (list: AclRow[]) => list.filter((r) => r.acl_id.startsWith('r:'));
    // (Earlier tests in this file gave G grants too: only this test's rows are compared.)
    const mine = new Set([a.id, b.id, o.id].map((id) => `r:${id}`));
    expect(rowsOf(all).filter((r) => mine.has(r.acl_id))).toEqual([{ acl_id: `r:${a.id}`, r: 4 }, { acl_id: `r:${b.id}`, r: 1 }, { acl_id: `r:${o.id}`, r: 2 }].sort((p, q) => (p.acl_id < q.acl_id ? -1 : 1)));
    // { databases }: only that database's r: entries (the ACL part unchanged).
    const scoped = await aclSet(myAclsSql('?1', { databases: '?2' }), g.id, JSON.stringify([t.db]));
    expect(rowsOf(scoped)).toEqual([{ acl_id: `r:${a.id}`, r: 4 }, { acl_id: `r:${b.id}`, r: 1 }].sort((p, q) => (p.acl_id < q.acl_id ? -1 : 1)));
    expect(scoped.filter((r) => !r.acl_id.startsWith('r:'))).toEqual(await aclSet(legacyMyAclsSql('?1'), g.id));
    expect(rowsOf(await aclSet(myAclsSql('?1', { databases: '?2' }), g.id, '[]'))).toEqual([]);
  });

  it('pageSeenSql and pageRankInSql agree with rankOnPageSql > 0 for every page', async () => {
    const t = await gorevler({ sorumlu: 'edit', izleyen: 'view' });
    const [a, b, c, tpl] = await rows(owner, t.db, [{ title: 'A' }, { title: 'B' }, { title: 'C' }, { title: 'Şablon' }]);
    await listIn(a.id, t.sorumlu, [g, m]);
    await listIn(b.id, t.izleyen, [g]);
    await listIn(tpl.id, t.sorumlu, [g]);
    await e.DB.prepare(`UPDATE pages SET template = 1 WHERE id = ?1`).bind(tpl.id).run();
    await e.DB.prepare(`INSERT OR REPLACE INTO row_access (page_id, user_id, database_id, level) VALUES (?1, ?2, ?3, 'edit')`).bind(tpl.id, g.id, t.db).run();
    expect((await send('PUT', `/api/pages/${c.id}/share`, owner, { principal: `u:${g.id}`, level: 'comment' })).status).toBe(200);
    await insertPage({ title: 'Alt', createdBy: owner.id, parent: a.id });

    const pages = (await e.DB.prepare('SELECT COUNT(*) AS c FROM pages').first<number>('c'))!;
    expect(pages).toBeGreaterThan(10);
    for (const who of [owner, m, g, n, x]) {
      const list = (await e.DB.prepare(
        `WITH s AS MATERIALIZED (${myAclsSql('?1')}), n AS MATERIALIZED (${myAclsSql('?1', 'none')})
         SELECT p.id, p.kind, ${rankOnPageSql('p', '?1')} AS rank, ${pageSeenSql('p', 's')} AS seen, ${pageRankInSql('p', 's')} AS rin,
                ${pageSeenProbeSql('p', 'n', '?1')} AS probed, MAX(${aclRankSql('p', '?1')}, ${rowGrantRankSql('p', '?1')}) AS uncapped
         FROM pages p`,
      ).bind(who.id).all<{ id: string; kind: string; rank: number; seen: number; rin: number; probed: number; uncapped: number }>()).results;
      expect(list).toHaveLength(pages);
      for (const p of list) {
        expect([p.id, p.seen ? 1 : 0], who.id).toEqual([p.id, p.rank > 0 ? 1 : 0]);
        // The probe form (final review I1) agrees with the set form.
        expect([p.id, p.probed ? 1 : 0], who.id).toEqual([p.id, p.seen ? 1 : 0]);
        expect([p.id, p.rin], who.id).toEqual([p.id, p.uncapped]);
        expect([p.id, p.rank], who.id).toEqual([p.id, p.uncapped]);
      }
    }
    // The fixture covers what it must: a granted row, a c: row and the template row for G.
    const forG = new Map((await e.DB.prepare(`WITH s AS MATERIALIZED (${myAclsSql('?1')}) SELECT p.id, ${pageRankInSql('p', 's')} AS rin FROM pages p WHERE p.parent_id = ?2`)
      .bind(g.id, t.db).all<{ id: string; rin: number }>()).results.map((r) => [r.id, r.rin]));
    expect([forG.get(a.id), forG.get(b.id), forG.get(c.id), forG.get(tpl.id)]).toEqual([4, 1, 2, 0]);
  });

  it('a stored grant whose row is no longer in its database grants nothing there (finding 5)', async () => {
    const t = await gorevler({ sorumlu: 'edit' });
    const other = await gorevler({ sorumlu: 'edit' });
    const [a] = await rows(owner, t.db, [{ title: 'A' }]);
    await listIn(a.id, t.sorumlu, [g]);
    expect(await grantRank(g, a.id)).toBe(4);
    // The grant now names another database (a row that moved without the triggers revoking it).
    await e.DB.prepare('UPDATE row_access SET database_id = ?3 WHERE page_id = ?1 AND user_id = ?2').bind(a.id, g.id, other.db).run();
    expect(await grantRank(g, a.id)).toBe(0);
    expect(await rankOn(g, a.id)).toBe(0);
    const got = await access(g, a.id);
    expect([got.level, got.rowGrant]).toEqual(['none', null]);
    expect((await aclSet(myAclsSql('?1'), g.id)).filter((r) => r.acl_id === `r:${a.id}`)).toEqual([]);
    expect(await status(g, `/api/pages/${a.id}`)).toBe(404);
  });

  it('myAclsSql gives a disabled account no r: entry, as rankOnPageSql gives it 0 (finding 6)', async () => {
    const z = await newUser(owner, 'kapali@satiracl.test', 'member');
    const t = await gorevler({ sorumlu: 'edit' });
    const [a] = await rows(owner, t.db, [{ title: 'A' }]);
    await listIn(a.id, t.sorumlu, [z]);
    expect((await aclSet(myAclsSql('?1'), z.id)).filter((r) => r.acl_id === `r:${a.id}`)).toEqual([{ acl_id: `r:${a.id}`, r: 4 }]);
    await e.DB.prepare('UPDATE users SET disabled_at = ?1 WHERE id = ?2').bind(Date.now(), z.id).run();
    // Parity for the disabled caller: no entry, seen = false, rank 0 (an enabled-caller assumption no longer papers over it).
    expect((await aclSet(myAclsSql('?1'), z.id)).filter((r) => r.acl_id.startsWith('r:'))).toEqual([]);
    const row = await e.DB.prepare(`WITH s AS MATERIALIZED (${myAclsSql('?1')}) SELECT ${pageSeenSql('p', 's')} AS seen, ${rankOnPageSql('p', '?1')} AS rank, ${pageRankInSql('p', 's')} AS rin FROM pages p WHERE p.id = ?2`)
      .bind(z.id, a.id).first<{ seen: number; rank: number; rin: number }>();
    expect([row!.seen ? 1 : 0, row!.rank, row!.rin]).toEqual([0, 0, 0]);
  });
});
