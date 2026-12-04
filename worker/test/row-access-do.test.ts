import { env, runInDurableObject } from 'cloudflare:test';
import type { Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import { knownRanks } from '../src/databases/rows';
import type { Env } from '../src/env';
import { dbHelpers, json, ops, pid, query, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, mintToken, newUser, send, type Who } from './helpers';
import { call } from './mcp-helpers';

// The Workspace DO keys visibility by page (Plan 5b Task 4): a row grant raises that row alone, never
// its siblings that share the database's ACL. Fixture: M has `view` on the database D and `edit` on
// row A through Sorumlu; G (a guest with no ACL) holds `edit` on A only; B is listed for X alone.
// Each database has its own unique-id prefix.

const e = env as unknown as Env;
let owner: Who;
let m: Who;
let g: Who;
let x: Who;
let ts = '';

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));
let made = 0;
const props = () => [
  { name: 'Kod', type: 'unique_id', config: { prefix: `DOGREV${String.fromCharCode(65 + made++)}` } },
  { name: 'Sorumlu', type: 'people' },
  { name: 'Not', type: 'number' },
];

type Fx = { db: string; schema: Schema; sorumlu: string; not: string; ilgili: string; say: string; a: string; b: string };

/** D with a self relation `İlgili` (A → B) and a count rollup over it. */
async function fixture(): Promise<Fx> {
  const { id: db, schema: s0 } = await newDb(owner, 'Görevler', props(), [[m, 'view']]);
  const sorumlu = pid(s0, 'Sorumlu');
  await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'edit' } }]);
  const s1 = await ops(owner, db, [{ op: 'add', property: { name: 'İlgili', type: 'relation', config: { target: db } } }]);
  const ilgili = pid(s1, 'İlgili');
  const s2 = await ops(owner, db, [{ op: 'add', property: { name: 'Say', type: 'rollup', config: { relation: ilgili, target: 'title', function: 'count' } } }]);
  const [a, b] = await rows(owner, db, [{ title: 'A satırı', values: { [sorumlu]: [m.id, g.id] } }, { title: 'B satırı', values: { [sorumlu]: [x.id] } }]);
  const set = await send('PATCH', `/api/pages/${a.id}/properties`, owner, { values: { [ilgili]: [b.id] } });
  expect(set.status, await set.clone().text()).toBe(200);
  return { db, schema: s2, sorumlu, not: pid(s2, 'Not'), ilgili, say: pid(s2, 'Say'), a: a.id, b: b.id };
}

let fx: Fx;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@satirdo.test');
  m = await newUser(owner, 'uye@satirdo.test', 'member');
  g = await newUser(owner, 'misafir@satirdo.test', 'guest');
  x = await newUser(owner, 'diger@satirdo.test', 'member');
  ts = await createTeamspace(owner, 'Satır DO', 'closed');
  fx = await fixture();
});

const caller = (w: Who) => ({ id: w.id, role: w.role });
const input = { page_size: 100, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' };

/** The Workspace DO's D1 work while `fn` runs (its env's DB swapped for a counting one). */
async function inDo<T>(fn: (inst: Workspace) => Promise<T>) {
  return runInDurableObject(env.WORKSPACE.get(env.WORKSPACE.idFromName('workspace')), async (inst: Workspace) => {
    const holder = inst as unknown as { env: Env };
    const real = holder.env;
    const counted = countingDb(real.DB);
    holder.env = { ...real, DB: counted.db };
    try {
      const value = await fn(inst);
      return { value, read: counted.rowsRead() };
    } finally {
      holder.env = real;
    }
  });
}

describe('visibility by page (Plan 5b Task 4)', () => {
  it('a view-level member sees edit only on their own rows', async () => {
    const t = fx;
    const answer = await query(m, t.db);
    const level = (id: string) => answer.rows.find((r: { id: string }) => r.id === id).level;
    expect(level(t.a)).toBe('edit');
    expect(level(t.b)).toBe('view');
  });

  it('a grant never raises the sibling rows in a write\'s answer', async () => {
    const t = fx;
    // M writes A: A is edit, and B (a relation target on A) stays a visible view-level row.
    const asM = await send('PATCH', `/api/pages/${t.a}/properties`, m, { values: { [t.not]: 1 } });
    expect(asM.status, await asM.clone().text()).toBe(200);
    const mine = (await json(asM)).row;
    expect(mine.level).toBe('edit');
    expect(mine.values[t.ilgili]).toEqual([t.b]);
    // G writes A: the relation to B is hidden and the rollup over it restricted.
    const asG = await send('PATCH', `/api/pages/${t.a}/properties`, g, { values: { [t.not]: 2 } });
    expect(asG.status, await asG.clone().text()).toBe(200);
    const row = (await json(asG)).row;
    expect(row.level).toBe('edit');
    expect(row.values[t.ilgili]).toEqual([{ hidden: 1 }]);
    expect(row.values[t.say]).toMatchObject({ t: 'error', code: 'restricted' });
    expect(JSON.stringify(row)).not.toContain(t.b);
  });

  it('the same holds for an agent\'s row write through MCP', async () => {
    const t = fx;
    const token = await mintToken(g);
    const r = await call(token, 'update-page', { id: t.a, properties: { Not: 3 } });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).not.toContain(t.b);
    const props = r.data.properties as Record<string, unknown>;
    expect(props['İlgili']).toEqual([]);
    expect(props['Say']).toMatchObject({ error: 'restricted' });
  });

  it('applying a template to a granted row keeps the grant on that row (R11/F6)', async () => {
    const t = fx;
    const made = await send('POST', `/api/databases/${t.db}/templates`, owner, { title: 'Şablon' });
    expect(made.status, await made.clone().text()).toBe(201);
    const tpl = (await json(made)).template.id as string;
    const [fresh] = await rows(owner, t.db, [{ title: 'Boş satır', values: { [t.sorumlu]: [m.id] } }]);
    const res = await send('POST', `/api/pages/${fresh.id}/apply-template`, m, { template: tpl, tz: 'Europe/Istanbul' });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await json(res)).row.level).toBe('edit');
  });

  it('knownRanks keeps ACL and page ranks apart', () => {
    const ref = (id: string, r: number, ar: number) => [id, { id, acl_id: 'c:db', r, ar, kind: 'row', parent_id: 'db', trashed_at: null }] as const;
    const refs = { pages: new Map([ref('A', 4, 2), ref('B', 2, 2)]), users: new Set<string>(), accounts: [] } as never;
    const known = knownRanks({ acls: new Map([['t:other', 3]]), grants: new Map([['G', 5]]), dbs: new Set(['db']) }, refs);
    expect(known.acls.get('c:db')).toBe(2);
    expect(known.acls.get('t:other')).toBe(3);
    expect(known.pages.get('A')).toBe(4);
    expect(known.pages.get('B')).toBe(2);
    expect(known.pages.get('G')).toBe(5);
    expect(known.dbs.has('db')).toBe(true);
  });

  it('relations and rollups count only the granted row', async () => {
    const t = fx;
    const { id: ed, schema: es } = await newDb(owner, 'Etiketler', [{ name: 'Kod', type: 'unique_id', config: { prefix: `DOGREV${String.fromCharCode(65 + made++)}` } }], [[g, 'view']]);
    const rel = await ops(owner, ed, [{ op: 'add', property: { name: 'Hedef', type: 'relation', config: { target: t.db } } }]);
    const hedef = pid(rel, 'Hedef');
    const withRollup = await ops(owner, ed, [{ op: 'add', property: { name: 'Adet', type: 'rollup', config: { relation: hedef, target: 'title', function: 'count' } } }]);
    void es;
    await rows(owner, ed, [{ title: 'Karışık', values: { [hedef]: [t.a, t.b] } }, { title: 'Verilen', values: { [hedef]: [t.a] } }, { title: 'Verilmeyen', values: { [hedef]: [t.b] } }]);
    const answer = await query(g, ed);
    const by = (title: string) => answer.rows.find((r: { title: string }) => r.title === title);
    const adet = pid(withRollup, 'Adet');
    // The granted row is a visible relation target and counts; the other is hidden (a rollup that read it is `restricted`, as a hidden row's always was).
    expect(by('Karışık').values[hedef]).toEqual([t.a, { hidden: 1 }]);
    expect(by('Karışık').values[adet]).toEqual({ t: 'error', code: 'restricted' });
    expect(by('Verilen').values[hedef]).toEqual([t.a]);
    expect(by('Verilen').values[adet]).toEqual({ t: 'number', v: 1 });
    expect(by('Verilmeyen').values[hedef]).toEqual([{ hidden: 1 }]);
  });

  it('a grant-only guest reads the row through the DO', async () => {
    const t = fx;
    const res = await send('GET', `/api/pages/${t.a}/properties`, g);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await json(res);
    expect(body.row.id).toBe(t.a);
    expect(body.row.level).toBe('edit');
    expect(body.database).toMatchObject({ id: t.db, title: null });
    expect(body.database.schema.properties.find((p: { id: string }) => p.id === t.ilgili).config.target).toBeNull();
    expect(body.database.layout).toBeTruthy();
    const patched = await send('PATCH', `/api/pages/${t.a}/properties`, g, { values: { [t.not]: 4 } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    expect((await send('GET', `/api/pages/${t.b}/properties`, g)).status).toBe(404);
  });

  it('the SQL mode table key changes when the reader\'s grant changes', async () => {
    // M has `view` on the database and `edit` on one row; the grant changes in D1 with no database version change.
    const { id: dbId, schema } = await newDb(owner, 'SQL görevleri', props(), [[m, 'view']]);
    const sorumlu = pid(schema, 'Sorumlu');
    await ops(owner, dbId, [{ op: 'update', id: sorumlu, config: { row_access: 'edit' } }]);
    await rows(owner, dbId, [{ title: 'Verilen', values: { [sorumlu]: [m.id] } }]);
    const builds = { n: 0 };
    const count = async () => {
      const out = await inDo(async (inst) => {
        inst.onSqlBuild = () => builds.n++;
        return inst.sql(caller(m), [dbId], `SELECT count(*) AS n FROM "collection://${dbId}"`, [], { levels: ['view'], origin: 'https://ernation.test' });
      });
      expect(out.value.ok, JSON.stringify(out.value)).toBe(true);
      return JSON.parse((out.value as { value: string }).value).rows[0][0] as number;
    };
    expect(await count()).toBe(1);
    expect(await count()).toBe(1);
    expect(builds.n).toBe(1);
    await e.DB.prepare(`UPDATE row_access SET level = 'view' WHERE database_id = ?`).bind(dbId).run();
    expect(await count()).toBe(1);
    expect(builds.n).toBe(2);
  });

  it('the DO reads only the reader\'s grants', async () => {
    // A 3,000-row database; N sees it through the ACL alone, M also holds two grants (both read the same values).
    const n = await newUser(owner, 'sade@satirdo.test', 'member');
    const { id: db, schema } = await newDb(owner, 'Büyük görevler', props(), [[m, 'view'], [n, 'view']]);
    const sorumlu = pid(schema, 'Sorumlu');
    await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'edit' } }]);
    const parent = (await e.DB.prepare('SELECT space_id, acl_id FROM pages WHERE id = ?').bind(db).first<{ space_id: string; acl_id: string }>())!;
    const uuid = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;
    const now = Date.now();
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
       SELECT ${uuid}, ?1, 'database', 'row', 'teamspace', ?2, ?3, 'Satır ' || i, 'satir ' || i, '', ?4, ?5, ?4, ?5 FROM n`,
    ).bind(db, parent.space_id, parent.acl_id, owner.id, now).run();
    const ids = (await e.DB.prepare('SELECT id FROM pages WHERE parent_id = ? LIMIT 2').bind(db).all<{ id: string }>()).results.map((r) => r.id);
    for (const id of ids) expect((await send('PATCH', `/api/pages/${id}/properties`, owner, { values: { [sorumlu]: [m.id] } })).status).toBe(200);
    const cold = async (who: Who) => {
      const r = await inDo(async (inst) => {
        inst.cache.evict(db);
        return inst.query(caller(who), db, input, { level: 'view' });
      });
      expect(r.value.ok).toBe(true);
      return r.read;
    };
    const base = await cold(n);
    const mine = await cold(m);
    // Per grant its `row_access_user` entry, the row page and its teamspace (3 × 2), plus the account's
    // enabled check and the database list the grants are scoped by, once each (measured: +8 for 2 grants).
    expect(mine).toBeLessThanOrEqual(base + 3 * 2 + 2);
  });
});
