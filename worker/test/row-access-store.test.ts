import { env, runInDurableObject } from 'cloudflare:test';
import type { GrantLevel, Schema } from '@ernation/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { b64url, bootstrapOwner, cookieOf, countingDb, createTeamspace, newUser, send, type Who } from './helpers';

// Row access through a person property (Plan 5b Task 1, migration 0036): a people property whose
// config has `row_access` grants the people listed in it that level on the row's page. The grants
// live in `row_access`, written only by 0036's triggers from the rows' people values, so every row
// writer stays in step. These tests write through the real routes and read D1 straight.

const e = env as unknown as Env;
let owner: Who;
let u1: Who;
let u2: Who;
let u3: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@satirerisim.test');
  u1 = await newUser(owner, 'u1@satirerisim.test', 'member');
  u2 = await newUser(owner, 'u2@satirerisim.test', 'member');
  u3 = await newUser(owner, 'u3@satirerisim.test', 'member');
  ts = await createTeamspace(owner, 'Satır erişimi', 'closed');
});

const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
// The hourly duplicate limit is page-duplicate.test.ts's: every test here starts with none made.
beforeEach(() => runInDurableObject(ws(), (_inst: Workspace, state) => void state.storage.sql.exec('DELETE FROM duplicate_log')));

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

type Grant = { page_id: string; user_id: string; database_id: string; level: string };
const RANK: Record<GrantLevel, number> = { view: 1, comment: 2, edit_content: 3, edit: 4, full: 5 };

/** A database "Görevler" with people properties Sorumlu and İzleyen and a status Durum. */
async function gorevler(others: [Who, 'view' | 'edit' | 'full'][] = [], opts: { parent?: string } = {}) {
  const { id, schema, parent } = await newDb(owner, 'Görevler', [
    { name: 'Sorumlu', type: 'people' },
    { name: 'İzleyen', type: 'people' },
    { name: 'Durum', type: 'status' },
  ], others, opts);
  return { db: id, parent, schema, sorumlu: pid(schema, 'Sorumlu'), izleyen: pid(schema, 'İzleyen'), durum: pid(schema, 'Durum') };
}
const setAccess = (db: string, prop: string, level: GrantLevel | null) => ops(owner, db, [{ op: 'update', id: prop, config: { row_access: level } }]);
async function write(row: string, values: Record<string, unknown>) {
  const res = await send('PATCH', `/api/pages/${row}/properties`, owner, { values });
  expect(res.status, await res.clone().text()).toBe(200);
}
/** The grants of the given rows, ordered. */
const grantsOn = async (ids: string[]) =>
  (await e.DB.prepare(`SELECT page_id, user_id, database_id, level FROM row_access WHERE page_id IN (SELECT value FROM json_each(?1)) ORDER BY page_id, user_id`)
    .bind(JSON.stringify(ids)).all<Grant>()).results;
const grantsOfDb = async (db: string) =>
  (await e.DB.prepare(`SELECT page_id, user_id, database_id, level FROM row_access WHERE database_id = ?1 ORDER BY page_id, user_id`).bind(db).all<Grant>()).results;
const grantedFlag = async (id: string) => (await e.DB.prepare('SELECT row_granted FROM pages WHERE id = ?').bind(id).first<number>('row_granted'))!;
const specOf = async (db: string) => (await e.DB.prepare('SELECT row_access_spec FROM databases WHERE page_id = ?').bind(db).first<string | null>('row_access_spec'));
const g = (page_id: string, who: Who, database_id: string, level: GrantLevel): Grant => ({ page_id, user_id: who.id, database_id, level });
const sorted = (list: Grant[]) => [...list].sort((a, b) => (a.page_id + a.user_id < b.page_id + b.user_id ? -1 : 1));

/**
 * What the grants of `ids` must be from their stored values: for each listed person, the highest
 * `row_access` among the people properties of the row's database that list them.
 */
async function expectedGrants(ids: string[]): Promise<Grant[]> {
  const list = (await e.DB.prepare(
    `SELECT r.id, r.parent_id, r.props, d.schema FROM pages r JOIN databases d ON d.page_id = r.parent_id WHERE r.id IN (SELECT value FROM json_each(?1))`,
  ).bind(JSON.stringify(ids)).all<{ id: string; parent_id: string; props: string | null; schema: string }>()).results;
  expect(list).toHaveLength(ids.length);
  const out: Grant[] = [];
  for (const r of list) {
    const props = JSON.parse(r.props ?? '{}') as Record<string, unknown>;
    const best = new Map<string, GrantLevel>();
    for (const p of (JSON.parse(r.schema) as Schema).properties) {
      if (p.type !== 'people' || !p.config.row_access) continue;
      for (const person of (props[p.id] as string[] | undefined) ?? []) {
        const have = best.get(person);
        if (!have || RANK[p.config.row_access] > RANK[have]) best.set(person, p.config.row_access);
      }
    }
    for (const [user_id, level] of best) out.push({ page_id: r.id, user_id, database_id: r.parent_id, level });
  }
  return sorted(out);
}

describe('row_access storage (Plan 5b Task 1, 0036)', () => {
  it('row_access writes with the schema', async () => {
    const t = await gorevler();
    const [a, b] = await rows(owner, t.db, [{ title: 'A', values: { [t.sorumlu]: [u1.id] } }, { title: 'B', values: { [t.sorumlu]: [u2.id] } }]);
    // No property grants yet: nothing is stored.
    expect(await grantsOfDb(t.db)).toEqual([]);
    expect(await specOf(t.db)).toBeNull();
    expect([await grantedFlag(a.id), await grantedFlag(b.id)]).toEqual([0, 0]);

    const schema = await setAccess(t.db, t.sorumlu, 'edit');
    expect(schema.properties.find((p) => p.id === t.sorumlu)!.config).toEqual({ limit: null, notify: 'all', row_access: 'edit' });
    expect(JSON.parse((await specOf(t.db))!)).toEqual([[t.sorumlu, 'edit']]);
    expect(await grantsOfDb(t.db)).toEqual(sorted([g(a.id, u1, t.db, 'edit'), g(b.id, u2, t.db, 'edit')]));
    expect([await grantedFlag(a.id), await grantedFlag(b.id)]).toEqual([1, 1]);
  });

  it('the higher level wins across properties', async () => {
    const t = await gorevler();
    await setAccess(t.db, t.sorumlu, 'edit');
    await setAccess(t.db, t.izleyen, 'view');
    const [a] = await rows(owner, t.db, [{ title: 'A', values: { [t.sorumlu]: [u1.id], [t.izleyen]: [u1.id, u2.id] } }]);
    expect(await grantsOn([a.id])).toEqual(sorted([g(a.id, u1, t.db, 'edit'), g(a.id, u2, t.db, 'view')]));
    // Sorumlu off: u1 keeps İzleyen's view.
    await setAccess(t.db, t.sorumlu, null);
    expect(JSON.parse((await specOf(t.db))!)).toEqual([[t.izleyen, 'view']]);
    expect(await grantsOn([a.id])).toEqual(sorted([g(a.id, u1, t.db, 'view'), g(a.id, u2, t.db, 'view')]));
    // A higher İzleyen raises both.
    await setAccess(t.db, t.izleyen, 'comment');
    expect(await grantsOn([a.id])).toEqual(sorted([g(a.id, u1, t.db, 'comment'), g(a.id, u2, t.db, 'comment')]));
  });

  it('removing a person removes only that grant; a write that leaves granting values as they were writes no grant', async () => {
    const t = await gorevler();
    await setAccess(t.db, t.sorumlu, 'edit');
    const [a, b] = await rows(owner, t.db, [{ title: 'A', values: { [t.sorumlu]: [u1.id, u2.id] } }, { title: 'B', values: { [t.sorumlu]: [u2.id] } }]);
    expect(await grantsOfDb(t.db)).toEqual(sorted([g(a.id, u1, t.db, 'edit'), g(a.id, u2, t.db, 'edit'), g(b.id, u2, t.db, 'edit')]));

    await write(a.id, { [t.sorumlu]: [u2.id] });
    expect(await grantsOfDb(t.db)).toEqual(sorted([g(a.id, u2, t.db, 'edit'), g(b.id, u2, t.db, 'edit')]));
    expect(await grantedFlag(a.id)).toBe(1);

    // The writes a statement costs, measured against the same statement on a row of a database
    // that grants nothing (the same schema without row_access).
    const control = await gorevler();
    const [c] = await rows(owner, control.db, [{ title: 'C', values: { [control.sorumlu]: [u2.id] } }]);
    const written = async (row: string, prop: string, value: unknown) => {
      const counting = countingDb(e.DB);
      await counting.db.prepare(`UPDATE pages SET props = json_set(COALESCE(props, '{}'), '$."' || ?2 || '"', json(?3)) WHERE id = ?1`).bind(row, prop, JSON.stringify(value)).run();
      return counting.rowsWritten();
    };
    const before = await grantsOfDb(t.db);
    // A value that is not a person (Durum): no row_access row, no row_granted.
    const durumA = await written(a.id, t.durum, 'x');
    const durumC = await written(c.id, control.durum, 'x');
    expect(durumA).toBe(durumC);
    expect(await grantsOfDb(t.db)).toEqual(before);
    // The same people written again: nothing changes.
    expect(await written(a.id, t.sorumlu, [u2.id])).toBe(await written(c.id, control.sorumlu, [u2.id]));
    // Adding u3: the new grant only (its row and its index entry), the others untouched.
    const addA = await written(a.id, t.sorumlu, [u2.id, u3.id]);
    const addC = await written(c.id, control.sorumlu, [u2.id, u3.id]);
    expect(addA - addC).toBeGreaterThanOrEqual(1);
    expect(addA - addC).toBeLessThanOrEqual(2);
    expect(await grantsOfDb(t.db)).toEqual(sorted([...before, g(a.id, u3, t.db, 'edit')]));

    // A's last person removed: row_granted goes to 0; B keeps its grant.
    await write(a.id, { [t.sorumlu]: [] });
    expect(await grantsOfDb(t.db)).toEqual([g(b.id, u2, t.db, 'edit')]);
    expect([await grantedFlag(a.id), await grantedFlag(b.id)]).toEqual([0, 1]);
  });

  describe('turning row_access off, deleting or retyping the property removes every grant', () => {
    const cases: [string, (t: Awaited<ReturnType<typeof gorevler>>) => unknown][] = [
      ['update row_access: null', (t) => ({ op: 'update', id: t.sorumlu, config: { row_access: null } })],
      ['delete', (t) => ({ op: 'delete', id: t.sorumlu })],
      ['change_type to rich_text', (t) => ({ op: 'change_type', id: t.sorumlu, type: 'rich_text' })],
    ];
    for (const [name, op] of cases) {
      it(name, async () => {
        const t = await gorevler();
        await setAccess(t.db, t.sorumlu, 'full');
        const made = await rows(owner, t.db, [{ title: 'A', values: { [t.sorumlu]: [u1.id] } }, { title: 'B', values: { [t.sorumlu]: [u1.id, u2.id] } }, { title: 'C' }]);
        expect(await grantsOfDb(t.db)).toHaveLength(3);
        await ops(owner, t.db, [op(t)]);
        expect(await specOf(t.db)).toBeNull();
        expect(await grantsOfDb(t.db)).toEqual([]);
        for (const r of made) expect(await grantedFlag(r.id)).toBe(0);
      });
    }
  });

  it('new rows, copies, forms and imports get grants', async () => {
    const editor = u3;
    const t = await gorevler([[editor, 'edit']]);
    await setAccess(t.db, t.sorumlu, 'edit');
    await setAccess(t.db, t.izleyen, 'view');
    // createRows
    const created = await rows(owner, t.db, [
      { title: 'Yeni 1', values: { [t.sorumlu]: [u1.id], [t.izleyen]: [u1.id, u2.id] } },
      { title: 'Yeni 2', values: { [t.izleyen]: [u2.id] } },
    ]);
    // A form response
    const q = (property: string) => ({ property, label: null, description: null, required: false, show_if: null });
    const viewsRes = await send('PATCH', `/api/databases/${t.db}/views`, owner, {
      ops: [{ op: 'add', view: { type: 'form', name: 'Form', form: { title: 'Form', description: '', submit_label: null, confirmation: null, questions: [q('title'), q(t.sorumlu), q(t.izleyen)] } } }],
    });
    expect(viewsRes.status, await viewsRes.clone().text()).toBe(200);
    const form = ((await json(viewsRes)).views as { id: string; type: string }[]).find((v) => v.type === 'form')!.id;
    const submitted = await send('POST', `/api/databases/${t.db}/forms/${form}/responses`, owner, { answers: { title: 'Form', [t.sorumlu]: [u2.id], [t.izleyen]: [u1.id] } });
    expect(submitted.status, await submitted.clone().text()).toBe(201);
    const formRow = (await json(submitted)).row.id as string;
    // An import
    const imported = await send('POST', `/api/databases/${t.db}/rows/import`, owner, { rows: [{ title: 'İçe', values: { [t.izleyen]: [u1.id, u3.id] } }] });
    expect(imported.status, await imported.clone().text()).toBe(201);
    const importedIds = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND title = 'İçe'`).bind(t.db).all<{ id: string }>()).results.map((r) => r.id);
    expect(importedIds).toHaveLength(1);

    const ids = [...created.map((r) => r.id as string), formRow, ...importedIds];
    const want = await expectedGrants(ids);
    expect(want).toHaveLength(7);
    expect(await grantsOn(ids)).toEqual(want);
    for (const id of ids) expect(await grantedFlag(id)).toBe(1);

    // A duplicate by an edit-level member keeps row_access (P5b-R4): the copies grant as their sources.
    const dup = await send('POST', `/api/databases/${t.db}/duplicate`, editor, {});
    expect(dup.status, await dup.clone().text()).toBe(201);
    const copy = (await json(dup)).page.id as string;
    expect(JSON.parse((await specOf(copy))!)).toEqual(JSON.parse((await specOf(t.db))!));
    const copyIds = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row'`).bind(copy).all<{ id: string }>()).results.map((r) => r.id);
    expect(copyIds).toHaveLength(4);
    const copyWant = await expectedGrants(copyIds);
    expect(copyWant).toHaveLength(7);
    expect(copyWant.every((x) => x.database_id === copy)).toBe(true);
    expect(await grantsOfDb(copy)).toEqual(copyWant);
    // The source keeps its own.
    expect(await grantsOn(ids)).toEqual(want);
  });

  it('a template row grants nothing', async () => {
    const t = await gorevler();
    await setAccess(t.db, t.sorumlu, 'edit');
    // Inserted as a template (0025's column), listing u1.
    const id = crypto.randomUUID();
    const now = Date.now();
    await e.DB.prepare(
      `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, props, template, created_by, created_at, edited_by, edited_at)
       SELECT ?1, d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Şablon', 'sablon', '', ?2, 1, ?3, ?4, ?3, ?4 FROM pages d WHERE d.id = ?5`,
    ).bind(id, JSON.stringify({ [t.sorumlu]: [u1.id] }), owner.id, now, t.db).run();
    expect(await grantsOn([id])).toEqual([]);
    // A template made through the route and given values the same way.
    const res = await send('POST', `/api/databases/${t.db}/templates`, owner, { title: 'Rota şablonu' });
    expect(res.status, await res.clone().text()).toBe(201);
    const tpl = (await json(res)).template.id as string;
    await write(tpl, { [t.sorumlu]: [u1.id, u2.id] });
    expect(await grantsOn([id, tpl])).toEqual([]);
    expect([await grantedFlag(id), await grantedFlag(tpl)]).toEqual([0, 0]);
    // A schema change that re-derives every row of the database still skips them.
    await setAccess(t.db, t.sorumlu, 'full');
    expect(await grantsOfDb(t.db)).toEqual([]);
  });

  it('a row under a template page grants nothing (R22/F17); moved out of the template it grants', async () => {
    const t = await gorevler();
    const res = await send('POST', `/api/databases/${t.db}/templates`, owner, { title: 'Şablon sayfası' });
    expect(res.status, await res.clone().text()).toBe(201);
    const tpl = (await json(res)).template.id as string;
    const inline = await send('POST', '/api/databases', owner, {
      parent: { kind: 'page', id: tpl }, title: 'İç görevler', inline: true, properties: [{ name: 'Sorumlu', type: 'people', config: { row_access: 'edit' } }], subpage_block: false,
    });
    expect(inline.status, await inline.clone().text()).toBe(201);
    const made = await json(inline);
    const inner = made.page.id as string;
    const innerSorumlu = pid(made.database.schema as Schema, 'Sorumlu');
    expect(await e.DB.prepare('SELECT under_template FROM pages WHERE id = ?').bind(inner).first<number>('under_template')).toBe(1);
    const [r] = await rows(owner, inner, [{ title: 'Şablon görevi', values: { [innerSorumlu]: [u1.id] } }]);
    expect(await e.DB.prepare('SELECT under_template FROM pages WHERE id = ?').bind(r.id).first<number>('under_template')).toBe(1);
    expect(await grantsOn([r.id])).toEqual([]);
    expect(await grantedFlag(r.id)).toBe(0);
    // Moved out of the template (under_template → 0), its rows grant.
    const out = await send('POST', `/api/pages/${inner}/move`, owner, { parent: { kind: 'page', id: t.parent } });
    expect(out.status, await out.clone().text()).toBe(200);
    expect(await e.DB.prepare('SELECT under_template FROM pages WHERE id = ?').bind(r.id).first<number>('under_template')).toBe(0);
    expect(await grantsOn([r.id])).toEqual([g(r.id, u1, inner, 'edit')]);
    expect(await grantedFlag(r.id)).toBe(1);
  });

  it('a row moved out of its database loses its grants at once; moved into another database it gets that database’s (R17/F12)', async () => {
    const t = await gorevler();
    await setAccess(t.db, t.sorumlu, 'edit');
    const [a, r, k] = await rows(owner, t.db, [
      { title: 'A', values: { [t.sorumlu]: [u1.id] } },
      { title: 'R', values: { [t.sorumlu]: [u1.id] } },
      { title: 'K', values: { [t.sorumlu]: [u2.id] } },
    ]);
    expect(await grantsOfDb(t.db)).toHaveLength(3);
    // A row moved under a page becomes a page (movePage sets kind = 'page').
    const out = await send('POST', `/api/pages/${a.id}/move`, owner, { parent: { kind: 'page', id: t.parent } });
    expect(out.status, await out.clone().text()).toBe(200);
    expect(await e.DB.prepare('SELECT kind FROM pages WHERE id = ?').bind(a.id).first<string>('kind')).toBe('page');
    expect(await grantsOn([a.id])).toEqual([]);
    expect(await grantedFlag(a.id)).toBe(0);
    // Moved into database E, whose Sorumlu grants view: E's values, E's grants.
    const e2 = await gorevler([], { parent: t.parent });
    await setAccess(e2.db, e2.sorumlu, 'view');
    const into = await send('POST', `/api/pages/${r.id}/move`, owner, { parent: { kind: 'page', id: e2.db } });
    expect(into.status, await into.clone().text()).toBe(200);
    // A row moved in starts with fresh values: no one is listed yet.
    expect(await grantsOn([r.id])).toEqual([]);
    expect(await grantedFlag(r.id)).toBe(0);
    await write(r.id, { [e2.sorumlu]: [u1.id] });
    expect(await grantsOn([r.id])).toEqual([g(r.id, u1, e2.db, 'view')]);
    expect(await grantedFlag(r.id)).toBe(1);
    // The page A moved back into E as a row: E's grants once it lists someone.
    const back = await send('POST', `/api/pages/${a.id}/move`, owner, { parent: { kind: 'page', id: e2.db } });
    expect(back.status, await back.clone().text()).toBe(200);
    await write(a.id, { [e2.sorumlu]: [u2.id] });
    expect(await grantsOn([a.id])).toEqual([g(a.id, u2, e2.db, 'view')]);
    // A parent change that keeps the values (a database with the same property ids and level):
    // the grant follows with the new database id.
    const twin = crypto.randomUUID();
    await e.DB.batch([
      e.DB.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
         SELECT ?1, parent_id, parent_kind, 'database', space_kind, space_id, acl_id, 'İkiz', 'ikiz', '', created_by, created_at, edited_by, edited_at FROM pages WHERE id = ?2`,
      ).bind(twin, t.db),
      e.DB.prepare('INSERT INTO databases (page_id, schema) SELECT ?1, schema FROM databases WHERE page_id = ?2').bind(twin, t.db),
    ]);
    expect(await specOf(twin)).toBe(await specOf(t.db));
    await e.DB.prepare('UPDATE pages SET parent_id = ?2 WHERE id = ?1').bind(k.id, twin).run();
    expect(await grantsOn([k.id])).toEqual([g(k.id, u2, twin, 'edit')]);
  });

  it('deleting a row or an account deletes its grants', async () => {
    const t = await gorevler();
    await setAccess(t.db, t.sorumlu, 'comment');
    const [a, b] = await rows(owner, t.db, [{ title: 'A', values: { [t.sorumlu]: [u1.id] } }, { title: 'B', values: { [t.sorumlu]: [u1.id] } }]);
    // The row purged (trash, then delete for good: purgePage).
    expect((await send('DELETE', `/api/pages/${a.id}`, owner)).status).toBe(200);
    expect(await grantsOn([a.id])).toEqual([g(a.id, u1, t.db, 'comment')]);
    const purged = await send('DELETE', `/api/trash/${a.id}`, owner);
    expect(purged.status, await purged.clone().text()).toBe(200);
    expect(await e.DB.prepare('SELECT 1 AS x FROM pages WHERE id = ?').bind(a.id).first()).toBeNull();
    expect(await grantsOn([a.id])).toEqual([]);
    expect(await grantsOn([b.id])).toEqual([g(b.id, u1, t.db, 'comment')]);

    // A pending sign-up listed on two rows (written straight: the routes list active people only).
    const email = 'bekleyen@satirerisim.test';
    const signup = await send('POST', '/auth/signup', null, {
      email, name: 'Aday', key: b64url(crypto.getRandomValues(new Uint8Array(32))), salt: b64url(crypto.getRandomValues(new Uint8Array(16))),
    }, { 'CF-Connecting-IP': '203.0.113.77' });
    expect(signup.status, await signup.clone().text()).toBe(200);
    expect(cookieOf(signup)).not.toBe('ern_session=');
    const pending = (await e.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<string>('id'))!;
    const [c, d] = await rows(owner, t.db, [{ title: 'C' }, { title: 'D' }]);
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET props = json_set(COALESCE(props, '{}'), '$."' || ?2 || '"', json(?3)) WHERE id = ?1`).bind(c.id, t.sorumlu, JSON.stringify([pending])),
      e.DB.prepare(`UPDATE pages SET props = json_set(COALESCE(props, '{}'), '$."' || ?2 || '"', json(?3)) WHERE id = ?1`).bind(d.id, t.sorumlu, JSON.stringify([pending, u2.id])),
    ]);
    expect(await grantsOn([c.id, d.id])).toEqual(sorted([{ page_id: c.id, user_id: pending, database_id: t.db, level: 'comment' }, { page_id: d.id, user_id: pending, database_id: t.db, level: 'comment' }, g(d.id, u2, t.db, 'comment')]));
    expect([await grantedFlag(c.id), await grantedFlag(d.id)]).toEqual([1, 1]);
    const rejected = await send('POST', `/api/signups/${pending}/reject`, owner);
    expect(rejected.status, await rejected.clone().text()).toBe(200);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM row_access WHERE user_id = ?').bind(pending).first<number>('n')).toBe(0);
    expect(await grantsOn([c.id, d.id])).toEqual([g(d.id, u2, t.db, 'comment')]);
    // C's only grant was the account's; D keeps u2's.
    expect([await grantedFlag(c.id), await grantedFlag(d.id), await grantedFlag(b.id)]).toEqual([0, 1, 1]);
  });

  it('the insert triggers only add: they upsert and turn row_granted on, never delete a grant or turn it off (0036 header)', async () => {
    // Every insert in worker/src leaves row_granted at its default 0 and a fresh page id holds no
    // grant, so row_access_ai and row_access_spec_ai need neither a delete nor the 1 → 0 flip.
    const t = await gorevler();
    await setAccess(t.db, t.sorumlu, 'edit');
    const insertRow = (id: string, db: string, props: Record<string, unknown>, granted: number) =>
      e.DB.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, props, row_granted, created_by, created_at, edited_by, edited_at)
         SELECT ?1, d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Satır', 'satir', '', ?2, ?3, ?4, ?5, ?4, ?5 FROM pages d WHERE d.id = ?6`,
      ).bind(id, JSON.stringify(props), granted, owner.id, Date.now(), db).run();
    // Inserted listing u1: its grant and row_granted 0 → 1.
    const a = crypto.randomUUID();
    await insertRow(a, t.db, { [t.sorumlu]: [u1.id] }, 0);
    expect(await grantsOn([a])).toEqual([g(a, u1, t.db, 'edit')]);
    expect(await grantedFlag(a)).toBe(1);
    // Inserted listing no one but stamped row_granted = 1: the insert trigger leaves the flag as given.
    const b = crypto.randomUUID();
    await insertRow(b, t.db, {}, 1);
    expect(await grantsOn([b])).toEqual([]);
    expect(await grantedFlag(b)).toBe(1);
    // A grant already stored under the new page's id stays: the insert trigger upserts only.
    const c = crypto.randomUUID();
    await e.DB.prepare(`INSERT INTO row_access (page_id, user_id, database_id, level) VALUES (?1, ?2, ?3, 'view')`).bind(c, u2.id, t.db).run();
    await insertRow(c, t.db, { [t.sorumlu]: [u1.id] }, 0);
    expect(await grantsOn([c])).toEqual(sorted([g(c, u1, t.db, 'edit'), g(c, u2, t.db, 'view')]));
    // The same for a new databases row over rows already under it (a copy): it upserts and turns flags on only.
    const copy = crypto.randomUUID();
    await e.DB.prepare(
      `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
       SELECT ?1, parent_id, parent_kind, 'database', space_kind, space_id, acl_id, 'Kopya', 'kopya', '', created_by, created_at, edited_by, edited_at FROM pages WHERE id = ?2`,
    ).bind(copy, t.db).run();
    const [x, y] = [crypto.randomUUID(), crypto.randomUUID()];
    await insertRow(x, copy, { [t.sorumlu]: [u1.id] }, 0);
    await insertRow(y, copy, {}, 1);
    await e.DB.prepare(`INSERT INTO row_access (page_id, user_id, database_id, level) VALUES (?1, ?2, ?3, 'view')`).bind(y, u2.id, copy).run();
    await e.DB.prepare('INSERT INTO databases (page_id, schema) SELECT ?1, schema FROM databases WHERE page_id = ?2').bind(copy, t.db).run();
    expect(await grantsOn([x, y])).toEqual(sorted([g(x, u1, copy, 'edit'), g(y, u2, copy, 'view')]));
    expect([await grantedFlag(x), await grantedFlag(y)]).toEqual([1, 1]);
    // A later write of a row's values runs the full sync (delete, upsert, two-way flip).
    await e.DB.prepare(`UPDATE pages SET props = ?2 WHERE id = ?1`).bind(y, JSON.stringify({ [t.sorumlu]: [] })).run();
    expect(await grantsOn([y])).toEqual([]);
    expect(await grantedFlag(y)).toBe(0);
  });

  it('deleting a databases row clears the grants of the rows left under it (review F4)', async () => {
    const t = await gorevler();
    await setAccess(t.db, t.sorumlu, 'edit');
    const [a, b] = await rows(owner, t.db, [{ title: 'A', values: { [t.sorumlu]: [u1.id] } }, { title: 'B', values: { [t.sorumlu]: [u1.id, u2.id] } }]);
    const other = await gorevler();
    await setAccess(other.db, other.sorumlu, 'view');
    const [k] = await rows(owner, other.db, [{ title: 'K', values: { [other.sorumlu]: [u1.id] } }]);
    expect(await grantsOn([a.id, b.id])).toHaveLength(3);
    // Unreachable through the routes today (purgeStatements deletes the rows in the same batch); a guard.
    await e.DB.prepare('DELETE FROM databases WHERE page_id = ?').bind(t.db).run();
    expect(await grantsOn([a.id, b.id])).toEqual([]);
    expect([await grantedFlag(a.id), await grantedFlag(b.id)]).toEqual([0, 0]);
    // Another database's grants stay.
    expect(await grantsOn([k.id])).toEqual([g(k.id, u1, other.db, 'view')]);
    expect(await grantedFlag(k.id)).toBe(1);
    // A later write on a left row grants nothing (no spec to derive from).
    await e.DB.prepare(`UPDATE pages SET props = ?2 WHERE id = ?1`).bind(a.id, JSON.stringify({ [t.sorumlu]: [u2.id] })).run();
    expect(await grantsOn([a.id])).toEqual([]);
  });

  it('a restore rewrites grants from the restored values', async () => {
    const t = await gorevler();
    await setAccess(t.db, t.sorumlu, 'edit');
    const [a] = await rows(owner, t.db, [{ title: 'A', values: { [t.sorumlu]: [u2.id] } }]);
    // A version where A lists u2.
    await runInDurableObject(ws(), async (inst: Workspace, state) => {
      state.storage.sql.exec('UPDATE snapshot_due SET first_at = 0, last_at = 0');
      await inst.alarm();
    });
    const list = (await json(await send('GET', `/api/pages/${t.db}/history`, owner))).versions as { id: string }[];
    expect(list.length).toBeGreaterThan(0);
    await write(a.id, { [t.sorumlu]: [u1.id] });
    expect(await grantsOn([a.id])).toEqual([g(a.id, u1, t.db, 'edit')]);
    const res = await send('POST', `/api/pages/${t.db}/history/${list[0]!.id}/restore`, owner, {});
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await grantsOn([a.id])).toEqual([g(a.id, u2, t.db, 'edit')]);
    expect(await grantedFlag(a.id)).toBe(1);
  });
});
