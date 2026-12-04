import { env, SELF } from 'cloudflare:test';
import type { GrantLevel, Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { moveGuardSql } from '../src/databases/moves';
import { workspace } from '../src/databases/stub';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { call } from './mcp-helpers';

// Round 1 fixes of Plan 5b Task 2: a row grant never adds children, never shares / trashes /
// restores / moves, and each ACL-only SQL guard is pinned on its own (the TypeScript answer in
// front of it is not what these tests reach where they call the SQL or the Workspace DO directly).

const e = env as unknown as Env;
let owner: Who;
let m: Who; // member, view on the databases' parent page
let g: Who; // guest, no ACL access
let p: Who; // member with full on the parent page of one fixture
let ts = '';
let mToken = '';
let gToken = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@satirkoruma.test');
  m = await newUser(owner, 'uye@satirkoruma.test', 'member');
  g = await newUser(owner, 'misafir@satirkoruma.test', 'guest');
  p = await newUser(owner, 'tam@satirkoruma.test', 'member');
  ts = await createTeamspace(owner, 'Satır koruma', 'closed');
  mToken = await mintToken(m);
  gToken = await mintToken(g);
});

const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));
const PROPS = [{ name: 'Sorumlu', type: 'people' }];

/** A database whose Sorumlu grants `level`, one row A listing `who` (written to D1: the triggers derive the grant). */
async function granted(who: Who[], level: GrantLevel, others: [Who, Level][] = [[m, 'view']]) {
  const t = await newDb(owner, 'Görevler', PROPS, others);
  const sorumlu = pid(t.schema, 'Sorumlu');
  await ops(owner, t.id, [{ op: 'update', id: sorumlu, config: { row_access: level } }]);
  const [a] = await rows(owner, t.id, [{ title: 'A' }]);
  await e.DB.prepare(`UPDATE pages SET props = json_set(COALESCE(props, '{}'), '$."' || ?2 || '"', json(?3)) WHERE id = ?1`)
    .bind(a.id, sorumlu, JSON.stringify(who.map((w) => w.id))).run();
  return { ...t, sorumlu, a: a.id as string };
}

const page = (id: string) => e.DB.prepare('SELECT icon, locked, trashed_at, parent_id, acl_id FROM pages WHERE id = ?').bind(id).first<{ icon: string | null; locked: number; trashed_at: number | null; parent_id: string; acl_id: string }>();
const children = async (id: string) => (await e.DB.prepare('SELECT COUNT(*) AS c FROM pages WHERE parent_id = ?').bind(id).first<number>('c'))!;
const code = async (res: Response) => [res.status, ((await res.json()) as { code?: string }).code];
function v1(method: string, path: string, token: string, body?: unknown) {
  return SELF.fetch(ORIGIN + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
const rich = (content: string) => [{ type: 'text', text: { content } }];

describe('/v1 PATCH decides a grantee\'s trash and restore before it writes (finding 1)', () => {
  it('refuses with nothing written', async () => {
    const t = await granted([m], 'edit');
    const before = await page(t.a);
    const trashing = await v1('PATCH', `/v1/pages/${t.a}`, mToken, { icon: { type: 'emoji', emoji: '🔥' }, is_locked: true, in_trash: true });
    expect(trashing.status).toBe(403);
    expect(await page(t.a)).toEqual(before);

    expect((await send('DELETE', `/api/pages/${t.a}`, owner)).status).toBe(200);
    const trashed = await page(t.a);
    const restoring = await v1('PATCH', `/v1/pages/${t.a}`, mToken, { icon: { type: 'emoji', emoji: '🔥' }, in_trash: false });
    expect(restoring.status).toBe(403);
    expect(await page(t.a)).toEqual(trashed);
  });
});

describe('a row grant never adds children (finding 2: creating needs the database-level right)', () => {
  it('app, /v1 and MCP create under the row are 403, with nothing written', async () => {
    const t = await granted([m, g], 'edit');
    const before = await children(t.a);
    for (const who of [m, g]) {
      expect(await code(await send('POST', '/api/pages', who, { parent: { kind: 'page', id: t.a }, title: 'Eklenmez' }))).toEqual([403, 'forbidden']);
    }
    for (const token of [mToken, gToken]) {
      expect((await v1('POST', '/v1/pages', token, { parent: { page_id: t.a }, properties: { title: { title: rich('Eklenmez') } } })).status).toBe(403);
      const r = await call(token, 'create-pages', { parent: { type: 'page', id: t.a }, pages: [{ title: 'Eklenmez' }] });
      expect(r.isError, r.text).toBe(true);
      expect(r.data?.error?.code).toBe('forbidden');
    }
    expect(await children(t.a)).toBe(before);
  });

  it('a database-level edit still creates under the row', async () => {
    const t = await granted([g], 'edit', [[p, 'edit']]);
    const res = await send('POST', '/api/pages', p, { parent: { kind: 'page', id: t.a }, title: 'Eklenir' });
    expect(res.status).toBe(201);
  });

  it('moving a page under the row and duplicating next to a sub-page of it are refused', async () => {
    const t = await granted([m], 'edit');
    const own = (await json(await send('POST', '/api/pages', m, { parent: { kind: 'private', id: m.id }, title: 'Özel sayfa' }))).page.id as string;
    expect(await code(await send('POST', `/api/pages/${own}/move`, m, { parent: { kind: 'page', id: t.a } }))).toEqual([403, 'forbidden']);
    expect((await page(own))!.parent_id).toBe(m.id);

    const sub = await insertPage({ title: 'Alt', createdBy: owner.id, parent: t.a });
    expect((await send('PUT', `/api/pages/${sub}/share`, owner, { principal: `u:${m.id}`, level: 'edit' })).status).toBe(200);
    const before = await children(t.a);
    expect((await send('POST', `/api/pages/${sub}/duplicate`, m, {})).status).toBe(403);
    expect(await children(t.a)).toBe(before);
  });
});

describe('the ACL-only SQL guards each hold on their own (finding 4)', () => {
  it('BELOW_NOT_FULL: a full grant on a row below a page does not let its mover take the row', async () => {
    // p has full on P; row R (below P) has its own ACL where p only views, and a full grant on R.
    const t = await granted([p], 'full', [[p, 'full']]);
    expect((await send('PUT', `/api/pages/${t.a}/share`, owner, { principal: `u:${p.id}`, level: 'view' })).status).toBe(200);
    const grants = async () => (await e.DB.prepare(`SELECT acl_id, principal, level FROM acl_grants WHERE acl_id LIKE 'c:%' ORDER BY acl_id, principal`).all()).results;
    const before = await grants();
    const parentBefore = await page(t.parent);
    expect(await code(await send('POST', `/api/pages/${t.parent}/move`, p, { parent: { kind: 'private', id: p.id } }))).toEqual([403, 'forbidden']);
    expect(await grants()).toEqual(before);
    expect(await page(t.parent)).toEqual(parentBefore);
  });

  it('rowRightSql: the Workspace DO refuses a grantee\'s trash and restore itself', async () => {
    const t = await granted([m], 'full');
    const caller = { id: m.id, role: m.role } as Parameters<ReturnType<typeof workspace>['trashRow']>[0];
    const trashed = await workspace(e).trashRow(caller, t.a);
    expect((trashed as { ok: boolean }).ok).toBe(false);
    expect((await page(t.a))!.trashed_at).toBeNull();
    expect((await send('DELETE', `/api/pages/${t.a}`, owner)).status).toBe(200);
    const stamp = (await page(t.a))!.trashed_at;
    const restored = await workspace(e).restoreRow(caller, t.a);
    expect((restored as { ok: boolean }).ok).toBe(false);
    expect((await page(t.a))!.trashed_at).toBe(stamp);
  });

  it('moveGuardSql: false for a row the caller only grants view of, true with the grant on every row', async () => {
    const t = await newDb(owner, 'Taşıma', PROPS, [[m, 'view']]);
    const sorumlu = pid(t.schema, 'Sorumlu');
    await ops(owner, t.id, [{ op: 'update', id: sorumlu, config: { row_access: 'edit' } }]);
    const [a, b] = await rows(owner, t.id, [{ title: 'A' }, { title: 'B' }]);
    await e.DB.prepare(`UPDATE pages SET props = json_set(COALESCE(props, '{}'), '$."' || ?2 || '"', json(?3)) WHERE id = ?1`).bind(a.id, sorumlu, JSON.stringify([m.id])).run();
    const guard = async (ids: string[]) => (await e.DB.prepare(`SELECT ${moveGuardSql()} AS ok`).bind(JSON.stringify(ids), m.id, null, t.id).first<number>('ok'))!;
    expect(await guard([a.id, b.id])).toBe(0);
    expect(await guard([b.id])).toBe(0);
    expect(await guard([a.id])).toBe(1);
  });

  it('a full grantee cannot change sharing, and the share menu does not show the full branch', async () => {
    const t = await granted([g], 'full');
    const state = await json(await send('GET', `/api/pages/${t.a}/share`, g));
    expect(state.pending).toBeUndefined();
    expect(state.teamspace).toBeUndefined();
    expect(await code(await send('PUT', `/api/pages/${t.a}/share`, g, { principal: `u:${m.id}`, level: 'view' }))).toEqual([403, 'forbidden']);
    expect((await e.DB.prepare(`SELECT COUNT(*) AS c FROM acl_grants WHERE acl_id = ?`).bind(`c:${t.a}`).first<number>('c'))).toBe(0);
  });

  it('a locked row with ACL edit_content and a full grant: trash is 409 page_locked', async () => {
    const t = await granted([p], 'full', [[p, 'edit_content']]);
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(t.a).run();
    expect(await code(await send('DELETE', `/api/pages/${t.a}`, p))).toEqual([409, 'page_locked']);
    expect((await page(t.a))!.trashed_at).toBeNull();
  });
});

describe('a share still notifies someone who holds a row grant (finding 8)', () => {
  it('writes the share notice', async () => {
    const t = await granted([g], 'view');
    expect((await send('GET', `/api/pages/${t.a}`, g)).status).toBe(200);
    expect((await send('PUT', `/api/pages/${t.a}/share`, owner, { principal: `u:${g.id}`, level: 'view' })).status).toBe(200);
    const n = await e.DB.prepare(`SELECT COUNT(*) AS c FROM notifications WHERE user_id = ? AND kind = 'share' AND page_id = ?`).bind(g.id, t.a).first<number>('c');
    expect(n).toBe(1);
  });
});
