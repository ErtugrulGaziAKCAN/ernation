import { env, runInDurableObject } from 'cloudflare:test';
import type { FullView, Level, Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { connectLive, dbHelpers, json, ops, pid, query, refusal, rows } from './db-helpers';
import worker from '../src/index';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { bootstrapOwner, countingDb, createTeamspace, newUser, ORIGIN, send, type Who } from './helpers';
import { until } from './room-client';

// Database views (Plan 5 Task 1): PATCH /api/databases/:id/views changes a database's view set in
// the Workspace DO (`edit` on the database, unlocked), moving only `views_version`; GET
// /api/databases/:id returns the full views with page ids the reader cannot see masked.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let dan: Who;
let misafir: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@gorunum.test');
  ali = await newUser(owner, 'ali@gorunum.test', 'member');
  bea = await newUser(owner, 'bea@gorunum.test', 'member');
  can = await newUser(owner, 'can@gorunum.test', 'member');
  dan = await newUser(owner, 'dan@gorunum.test', 'member');
  misafir = await newUser(owner, 'misafir@gorunum.test', 'guest');
  ts = await createTeamspace(owner, 'Görünüm alanı', 'closed');
});

/** The database fixtures (db-helpers.ts) bound to this file's owner and teamspace. */
const { pageFor, newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

type ViewsOut = { views: FullView[]; views_version: number };
type DbBody = { id: string; views: FullView[]; version: number; schema_version: number; views_version: number; inline: boolean; layout: unknown; schema: Schema };

const patchViews = (who: Who, db: string, list: unknown[]) => send('PATCH', `/api/databases/${db}/views`, who, { ops: list });
async function viewOps(who: Who, db: string, list: unknown[]): Promise<ViewsOut> {
  const res = await patchViews(who, db, list);
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
  return (await json(res)) as ViewsOut;
}
async function getDb(who: Who, db: string): Promise<DbBody> {
  const res = await send('GET', `/api/databases/${db}`, who);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json(res)).database as DbBody;
}
const dbRow = (id: string) =>
  e.DB.prepare('SELECT views, version, schema_version, views_version, inline, layout FROM databases WHERE page_id = ?').bind(id)
    .first<{ views: string; version: number; schema_version: number; views_version: number; inline: number; layout: string }>();
const seq = async () => Number(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first<string>('value'));
const workspaceStub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));

/** Gives page `id` its own ACL with exactly these grants. */
async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

describe('view writes', () => {
  it('PATCH views adds a board, renames it, duplicates it, moves it first and deletes the copy', async () => {
    const { id: db, schema } = await newDb(ali, 'Görünümler', [{ name: 'Durum', type: 'status' }]);
    const [table] = (await getDb(ali, db)).views;
    const added = await viewOps(ali, db, [{ op: 'add', view: { type: 'board', name: 'Pano' } }]);
    expect(added.views_version).toBe(1);
    const board = added.views[1]!;
    expect(board).toMatchObject({ type: 'board', name: 'Pano', group_by: { property: pid(schema, 'Durum') } });
    expect((await viewOps(ali, db, [{ op: 'update', id: board.id, patch: { name: 'Panom' } }])).views[1]!.name).toBe('Panom');
    const dup = await viewOps(ali, db, [{ op: 'duplicate', id: board.id, name: 'Panom kopya' }]);
    const copy = dup.views[2]!;
    expect(dup.views.map((v) => v.name)).toEqual(['', 'Panom', 'Panom kopya']);
    expect(copy.id).not.toBe(board.id);
    expect((await viewOps(ali, db, [{ op: 'move', id: board.id, after: null }])).views.map((v) => v.id)).toEqual([board.id, table!.id, copy.id]);
    const out = await viewOps(ali, db, [{ op: 'delete', id: copy.id }]);
    expect(out.views.map((v) => v.id)).toEqual([board.id, table!.id]);
    expect(out.views_version).toBe(5);
    expect(JSON.parse((await dbRow(db))!.views)).toEqual(out.views);
    expect((await getDb(ali, db)).views).toEqual(out.views);
    // Refusals: an unknown view, the last view, a bad op list.
    expect(await refusal(await patchViews(ali, db, [{ op: 'delete', id: crypto.randomUUID() }]))).toEqual({ status: 404, code: 'view_not_found' });
    expect(await refusal(await patchViews(ali, db, [{ op: 'delete', id: board.id }, { op: 'delete', id: table!.id }]))).toEqual({ status: 400, code: 'last_view' });
    expect(await refusal(await patchViews(ali, db, [{ op: 'rename', id: board.id }]))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await patchViews(ali, db, [{ op: 'update', id: board.id, patch: { calendar: { date_property: 'title' } } }]))).toEqual({ status: 400, code: 'invalid_view', params: { field: 'calendar' } });
    expect((await dbRow(db))!.views_version).toBe(5);
  });

  it('edit_content and view cannot change views; a locked database refuses with page_locked', async () => {
    const { id: db } = await newDb(ali, 'Kilitli görünüm', [], [[bea, 'edit_content'], [can, 'view']]);
    const add = [{ op: 'add', view: { type: 'list', name: 'Liste' } }];
    expect(await refusal(await patchViews(bea, db, add))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await patchViews(can, db, add))).toEqual({ status: 403, code: 'forbidden' });
    // Someone who cannot see it: 404, as a database that does not exist.
    expect(await refusal(await patchViews(dan, db, add))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await patchViews(dan, crypto.randomUUID(), add))).toEqual({ status: 404, code: 'page_not_found' });
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: true })).status).toBe(200);
    expect(await refusal(await patchViews(ali, db, add))).toEqual({ status: 409, code: 'page_locked' });
    expect(await dbRow(db)).toMatchObject({ views_version: 0 });
    expect(JSON.parse((await dbRow(db))!.views)).toHaveLength(1);
  });

  it('concurrent updates of two fields of one view keep both', async () => {
    const { id: db, schema } = await newDb(ali, 'Aynı anda', [{ name: 'Puan', type: 'number' }]);
    const [view] = (await getDb(ali, db)).views;
    const sort = { property: pid(schema, 'Puan'), direction: 'descending' };
    await Promise.all([
      viewOps(ali, db, [{ op: 'update', id: view!.id, patch: { name: 'Yeni ad' } }]),
      viewOps(ali, db, [{ op: 'update', id: view!.id, patch: { sorts: [sort] } }]),
    ]);
    const [after] = (await getDb(ali, db)).views;
    expect(after).toMatchObject({ id: view!.id, name: 'Yeni ad', sorts: [sort] });
  });

  it('two concurrent adds keep both views', async () => {
    const { id: db } = await newDb(ali, 'İki ekleme');
    await Promise.all([
      viewOps(ali, db, [{ op: 'add', view: { type: 'board', name: 'Bir' } }]),
      viewOps(ali, db, [{ op: 'add', view: { type: 'list', name: 'İki' } }]),
    ]);
    const body = await getDb(ali, db);
    expect(body.views.map((v) => v.name).sort()).toEqual(['', 'Bir', 'İki']);
    expect(body.views_version).toBe(2);
  });

  it("a view write moves views_version, not version, schema_version or meta.seq, and logs one 'schema' change", async () => {
    const { id: db } = await newDb(ali, 'Sayaçlar');
    await rows(ali, db, [{ title: 'Bir' }]);
    const before = (await dbRow(db))!;
    const seqBefore = await seq();
    const top = (await e.DB.prepare('SELECT MAX(seq) AS s FROM changes').first<number>('s')) ?? 0;
    await viewOps(ali, db, [{ op: 'add', view: { type: 'gallery', name: 'Galeri' } }]);
    const after = (await dbRow(db))!;
    expect([after.version, after.schema_version, after.views_version]).toEqual([before.version, before.schema_version, before.views_version + 1]);
    expect(await seq()).toBe(seqBefore);
    const logged = await e.DB.prepare('SELECT page_id, kind, actor_id FROM changes WHERE seq > ?').bind(top).all();
    expect(logged.results).toEqual([{ page_id: db, kind: 'schema', actor_id: ali.id }]);
  });

  it('a view write sends {"t":"views","db","v"} with exactly those keys to a subscribed socket', async () => {
    const { id: db } = await newDb(ali, 'Canlı görünüm', [], [[bea, 'view']]);
    const live = await connectLive(db, bea);
    try {
      const out = await viewOps(ali, db, [{ op: 'add', view: { type: 'list', name: 'Liste' } }]);
      await until(() => live.messages.length > 0, 3000, 'a views notice');
      expect(live.messages).toEqual([{ t: 'views', db, v: out.views_version }]);
    } finally {
      live.close();
    }
  });
});

describe('view reads', () => {
  it('GET /api/databases/:id returns full views, inline, layout and views_version', async () => {
    const { id: db, schema } = await newDb(ali, 'Tam görünüm', [{ name: 'Tarih', type: 'date' }]);
    const body = await getDb(ali, db);
    expect(body).toMatchObject({ inline: false, layout: {}, views_version: 0, version: 0 });
    expect(body.views).toHaveLength(1);
    expect(body.views[0]).toMatchObject({
      name: '', type: 'table', sub_items: 'parents_and_children', icon: null, load_limit: null, calculations: {},
      table: { wrap: false, vertical_lines: true, frozen: 1, sub_items: 'nested', wrapped: [] }, calendar: { date_property: pid(schema, 'Tarih'), mode: 'month', show_weekends: true }, chart: null, form: null,
    });
  });

  it('a saved filter naming a page the member cannot see comes back as "hidden"', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'view'], [can, 'edit']]);
    const { id: target } = await newDb(ali, 'Projeler', [], [], { parent });
    const [open_, secret] = await rows(ali, target, [{ title: 'Açık proje' }, { title: 'Gizli proje' }]);
    await ownAcl(secret!.id, [[ali, 'full']]);
    const { id: db } = await newDb(ali, 'Görevler', [], [], { parent });
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target } } }]);
    const proje = pid(s, 'Proje');
    const gone = crypto.randomUUID();
    const filter = { or: [{ property: proje, condition: 'contains', value: secret!.id }, { property: proje, condition: 'contains', value: open_!.id }, { property: proje, condition: 'contains', value: gone }] };
    const group_settings = { hidden: [secret!.id], hide_empty: false, sort: 'manual', manual: [open_!.id, secret!.id], colored: true };
    const [table] = (await getDb(ali, db)).views;
    const saved = await viewOps(ali, db, [{ op: 'add', view: { type: 'board', name: 'Pano', filter, group_by: { property: proje }, group_settings } }]);
    // The owner sees the pages they can see; an id of no page reads "hidden" for everyone, as a hidden one does.
    const forAli = { or: [filter.or[0], filter.or[1], { ...filter.or[2], value: { $hidden: 0 } }] };
    expect(saved.views[1]).toMatchObject({ filter: forAli, group_settings });
    expect((await getDb(ali, db)).views[1]).toMatchObject({ filter: forAli, group_settings });
    // A member who cannot see the page: numbered "hidden" slots (P5-R59), the group key dropped.
    const masked = { or: [{ property: proje, condition: 'contains', value: { $hidden: 0 } }, { property: proje, condition: 'contains', value: open_!.id }, { property: proje, condition: 'contains', value: { $hidden: 1 } }] };
    const res = await send('GET', `/api/databases/${db}`, bea);
    const text = await res.text();
    expect(text).not.toContain(secret!.id);
    expect(text).not.toContain(gone);
    const beaView = (JSON.parse(text).database as DbBody).views[1]!;
    expect(beaView.filter).toEqual(masked);
    expect(beaView.group_settings).toEqual({ ...group_settings, hidden: [], manual: [open_!.id] });
    // An editor's write answer is masked the same way.
    const renamed = await send('PATCH', `/api/databases/${db}/views`, can, { ops: [{ op: 'update', id: table!.id, patch: { name: 'Tablo' } }] });
    const renamedText = await renamed.text();
    expect(renamed.status).toBe(200);
    expect(renamedText).not.toContain(secret!.id);
    expect((JSON.parse(renamedText) as ViewsOut).views[1]!.filter).toEqual(masked);
  });
});

describe('views and the rest of the database', () => {
  it("a property delete prunes it from every view's hidden, order and calculations", async () => {
    const { id: db, schema } = await newDb(ali, 'Budama', [{ name: 'Puan', type: 'number' }, { name: 'Not', type: 'rich_text' }]);
    const [puan, not] = [pid(schema, 'Puan'), pid(schema, 'Not')];
    const [table] = (await getDb(ali, db)).views;
    await viewOps(ali, db, [
      { op: 'update', id: table!.id, patch: { hidden: [puan, not], order: [puan, 'title'], calculations: { [puan]: 'sum', title: 'count' }, widths: { [puan]: 140 } } },
      { op: 'add', view: { type: 'form', name: 'Form' } },
    ]);
    const before = (await dbRow(db))!.views_version;
    const res = await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: [{ op: 'delete', id: puan }] });
    expect(res.status).toBe(200);
    // A pruned set is a view write too: views_version moves; a schema op that leaves the views alone does not move it.
    expect((await dbRow(db))!.views_version).toBe(before + 1);
    await ops(ali, db, [{ op: 'add', property: { name: 'Yeni', type: 'checkbox' } }]);
    expect((await dbRow(db))!.views_version).toBe(before + 1);
    const [t, f] = (await getDb(ali, db)).views;
    expect(t).toMatchObject({ hidden: [not], order: ['title'], calculations: { title: 'count' }, widths: {} });
    expect(f!.form!.questions.map((q) => q.property)).toEqual(['title', not]);
  });

  it("Plan 4's schema-op tests pass unchanged", async () => {
    // A view seeded in Plan 4's shape (fields Plan 5 added are missing) is pruned as Plan 4 did,
    // then reads and writes as a full view.
    const { id: db, schema } = await newDb(ali, 'Eski görünüm', [{ name: 'Etiket', type: 'rich_text' }]);
    const tag = pid(schema, 'Etiket');
    const plan4 = {
      id: crypto.randomUUID(), name: '', type: 'table', sub_items: 'parents_and_children', hidden: [], widths: {}, order: [], open_in: 'side', calculations: {},
      filter: { and: [{ property: tag, condition: 'contains', value: 'Ma' }, { property: 'title', condition: 'is_not_empty' }] }, sorts: [{ property: tag, direction: 'ascending' }], group_by: null, sub_group_by: null,
    };
    await e.DB.prepare('UPDATE databases SET views = ? WHERE page_id = ?').bind(JSON.stringify([plan4]), db).run();
    const res = await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: [{ op: 'change_type', id: tag, type: 'select' }] });
    expect(res.status).toBe(200);
    const pruned = (await json(res)).views[0];
    expect(pruned).toEqual({ ...plan4, filter: { and: [{ property: 'title', condition: 'is_not_empty' }] } });
    const out = await viewOps(ali, db, [{ op: 'update', id: plan4.id, patch: { name: 'Eski' } }]);
    expect(out.views[0]).toMatchObject({ ...pruned, name: 'Eski', table: { wrap: false, vertical_lines: true, frozen: 1 }, chart: null });
  });

  it('a cover change moves databases.version and the next query returns the new cover', async () => {
    const { id: db } = await newDb(ali, 'Kapaklar');
    const [row] = await rows(ali, db, [{ title: 'Kapaklı' }]);
    expect((await query(ali, db)).rows[0].cover).toBeNull();
    const v = (await dbRow(db))!.version;
    expect((await send('PATCH', `/api/pages/${row.id}`, ali, { cover: 'color:blue' })).status).toBe(200);
    expect((await dbRow(db))!.version).toBeGreaterThan(v);
    expect((await query(ali, db)).rows[0].cover).toBe('color:blue');
    // The trigger fires on `cover` itself (0019), not only through edited_at.
    const v2 = (await dbRow(db))!.version;
    await e.DB.prepare(`UPDATE pages SET cover = 'gradient:2' WHERE id = ?`).bind(row.id).run();
    expect((await dbRow(db))!.version).toBe(v2 + 1);
    expect((await query(ali, db)).rows[0].cover).toBe('gradient:2');
  });

  it('a database duplicate keeps inline, layout and views_version', async () => {
    const top = await pageFor([[ali, 'full']]);
    const made = await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: top }, title: 'Alt sayfa' });
    const child = (await json(made)).page.id as string;
    const { id: db } = await newDb(ali, 'Kopyalanan', [], [], { parent: child });
    await viewOps(ali, db, [{ op: 'add', view: { type: 'board', name: 'Pano' } }]);
    await e.DB.prepare(`UPDATE databases SET inline = 1, layout = '{"sections":[]}' WHERE page_id = ?`).bind(db).run();
    const res = await send('POST', `/api/databases/${db}/duplicate`, ali, {});
    expect(res.status, await res.clone().text()).toBe(201);
    const copy = (await json(res)).page.id as string;
    expect(await dbRow(copy)).toMatchObject({ inline: 1, layout: '{"sections":[]}', views_version: 1 });
    // A page duplicate copies its databases the same way.
    const dupPage = await send('POST', `/api/pages/${child}/duplicate`, ali, {});
    expect(dupPage.status, await dupPage.clone().text()).toBe(201);
    const pageCopy = (await json(dupPage)).page.id as string;
    const inner = await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'database' AND title = 'Kopyalanan'`).bind(pageCopy).first<string>('id');
    expect(await dbRow(inner!)).toMatchObject({ inline: 1, layout: '{"sections":[]}', views_version: 1 });
  });

  it('rows read and written per PATCH views (spec §12)', async () => {
    const { id: db } = await newDb(ali, 'Ölçülen', [{ name: 'Puan', type: 'number' }]);
    await rows(ali, db, Array.from({ length: 40 }, (_, i) => ({ title: `Satır ${i}` })));
    const [view] = (await getDb(ali, db)).views;
    // Warm: the DO holds the database.
    await viewOps(ali, db, [{ op: 'update', id: view!.id, patch: { name: 'Isınma' } }]);
    const out = await runInDurableObject(workspaceStub(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const counted = countingDb(real.DB);
      holder.env = { ...real, DB: counted.db };
      try {
        const r = await inst.updateViews({ id: ali.id, role: ali.role }, { db }, [{ op: 'update', id: view!.id, patch: { name: 'Ölçüm' } }]);
        return { ok: r.ok, read: counted.rowsRead(), written: counted.rowsWritten(), calls: counted.calls() };
      } finally {
        holder.env = real;
      }
    });
    expect(out.ok).toBe(true);
    // Measured (spec §12 "Görünümler"), 2 D1 calls: the read batch 8 (the database page, the
    // caller's rank, the databases row; the stored set's hidden ids 2, the set's row once for the
    // condition values and once for the group keys; relation targets' schemas from the cache), the
    // write batch 18 (the guarded UPDATE 6, the change row 11 as every change-log insert,
    // views_version 1). Written: the databases row 1, the change row with its index 3. The plan's
    // target was ≤ 15 read (accepted at 24, P5-R40; +1 for P5-R41's read, +1 for review C1's group-key read).
    expect(out).toEqual({ ok: true, read: 26, written: 4, calls: 2 });
  });
});

describe('fix round 1 (review I1–I3, M2, M3)', () => {
  /** A database "Görevler" related to "Projeler" (an open and a secret project): a relation, a people property, a formula listing the projects, one listing the people and a list rollup. */
  async function fixture() {
    const parent = await pageFor([[ali, 'full'], [bea, 'view'], [can, 'edit'], [misafir, 'view']]);
    const { id: target } = await newDb(ali, 'Projeler', [], [], { parent });
    const [open_, secret] = await rows(ali, target, [{ title: 'Açık proje' }, { title: 'Gizli proje' }]);
    await ownAcl(secret!.id, [[ali, 'full']]);
    const { id: db } = await newDb(ali, 'Görevler', [{ name: 'Sorumlu', type: 'people' }], [], { parent });
    let s = await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target } } }]);
    s = await ops(ali, db, [
      { op: 'add', property: { name: 'Projeleri', type: 'formula', config: { expression: 'prop("Proje")' } } },
      { op: 'add', property: { name: 'Kişileri', type: 'formula', config: { expression: 'prop("Sorumlu")' } } },
      { op: 'add', property: { name: 'Adlar', type: 'rollup', config: { relation: pid(s, 'Proje'), target: 'title', function: 'show_original' } } },
    ]);
    return { db, target, open: open_!.id, secret: secret!.id, schema: s };
  }

  it('formula, rollup and group-key page ids are masked for a member and a guest; listable people stay', async () => {
    const { db, open, secret, schema } = await fixture();
    const gone = crypto.randomUUID();
    const [f, k, r] = [pid(schema, 'Projeleri'), pid(schema, 'Kişileri'), pid(schema, 'Adlar')];
    const filter = { and: [
      { property: f, condition: 'contains', value: secret },
      { property: f, condition: 'contains', value: gone },
      { property: f, condition: 'contains', value: open },
      { property: r, condition: 'contains', rollup: { quantifier: 'any', condition: 'equals', value: secret } },
      { property: k, condition: 'contains', value: dan.id },
    ] };
    const group_settings = { hidden: [secret], hide_empty: false, sort: 'manual', manual: [open, secret], colored: true };
    await viewOps(ali, db, [{ op: 'add', view: { type: 'board', name: 'Formül panosu', filter, group_by: { property: f }, group_settings } }]);
    const viewOf = async (who: Who) => {
      const res = await send('GET', `/api/databases/${db}`, who);
      const text = await res.text();
      expect(res.status, text).toBe(200);
      return { text, view: (JSON.parse(text).database as DbBody).views[1]! };
    };
    // The masked values are numbered in filter order (P5-R59): `n` is the rule's place among those masked.
    const hide = (n: number, c: Record<string, any>) => (c.rollup ? { ...c, rollup: { ...c.rollup, value: { $hidden: n } } } : { ...c, value: { $hidden: n } });
    const masking = (at: number[]) => ({ and: filter.and.map((c, i) => (at.includes(i) ? hide(at.indexOf(i), c) : c)) });
    // The owner sees the pages they see; an id of nothing reads "hidden".
    expect((await viewOf(ali)).view.filter).toEqual(masking([1]));
    // A member: the secret project hidden in the formula, the rollup and the group keys; dan is listable.
    const member = await viewOf(bea);
    expect(member.text).not.toContain(secret);
    expect(member.text).not.toContain(gone);
    expect(member.view.filter).toEqual(masking([0, 1, 3]));
    expect(member.view.group_settings).toMatchObject({ hidden: [], manual: [open] });
    // A guest cannot list dan (not on their pages): dan reads "hidden" too, as an unknown id would.
    const guest = await viewOf(misafir);
    expect(guest.text).not.toContain(secret);
    expect(guest.text).not.toContain(dan.id);
    expect(guest.view.filter).toEqual(masking(filter.and.map((_, i) => i).filter((i) => i !== 2)));
    expect(guest.view.group_settings).toMatchObject({ hidden: [], manual: [open] });
  });

  it('the schema PATCH answer masks the views, written or not (review I2)', async () => {
    const { db, secret, schema } = await fixture();
    const proje = pid(schema, 'Proje');
    await viewOps(ali, db, [{ op: 'add', view: { type: 'table', name: 'Gizli süzgeç', filter: { property: proje, condition: 'contains', value: secret } } }]);
    for (const list of [[{ op: 'update', id: proje, name: 'Proje' }], [{ op: 'update', id: proje, name: 'Projesi' }]]) {
      const res = await send('PATCH', `/api/databases/${db}/schema`, can, { ops: list });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(text).not.toContain(secret);
      expect((JSON.parse(text).views as FullView[])[1]!.filter).toEqual({ property: proje, condition: 'contains', value: { $hidden: 0 } });
    }
    expect((await getDb(ali, db)).views[1]!.filter).toEqual({ property: proje, condition: 'contains', value: secret });
  });

  it("a member's save of masked filters and group settings keeps the owner's hidden ids (P5-R41), database and link", async () => {
    const { db, target, open, secret, schema } = await fixture();
    const proje = pid(schema, 'Proje');
    const other = (await rows(ali, target, [{ title: 'Üçüncü' }]))[0]!.id;
    const filter = { or: [{ property: proje, condition: 'contains', value: secret }, { property: proje, condition: 'contains', value: open }] };
    const group_settings = { hidden: [secret], hide_empty: false, sort: 'manual', manual: [open, secret, other], colored: true };
    const host = await pageFor([[ali, 'full'], [can, 'edit']], 'Ev');
    const linkRes = await send('POST', '/api/linked-views', ali, { host, block: crypto.randomUUID(), database: db });
    const link = (await json(linkRes)).link.id as string;
    const board = { type: 'board', name: 'Pano', filter, group_by: { property: proje }, group_settings };
    const dbView = (await viewOps(ali, db, [{ op: 'add', view: board }])).views[1]!.id;
    const linkView = ((await json(await send('PATCH', `/api/linked-views/${link}`, ali, { ops: [{ op: 'add', view: board }] }))).views as FullView[])[1]!.id;
    for (const [path, read, id] of [
      [`/api/databases/${db}/views`, async () => (await getDb(ali, db)).views[1]!, dbView],
      [`/api/linked-views/${link}`, async () => ((await json(await send('GET', `/api/linked-views/${link}?database=${db}`, ali))).link.views as FullView[])[1]!, linkView],
    ] as const) {
      // can reads the board masked, reorders the columns and adds a condition.
      const masked = path.includes('linked')
        ? ((await json(await send('GET', `/api/linked-views/${link}?database=${db}`, can))).link.views as FullView[])[1]!
        : (await getDb(can, db)).views[1]!;
      expect(JSON.stringify(masked)).not.toContain(secret);
      const patch = {
        filter: { or: [...(masked.filter as { or: unknown[] }).or, { property: 'title', condition: 'contains', value: 'yeni' }] },
        group_settings: { ...masked.group_settings, manual: [other, open] },
      };
      const res = await send('PATCH', path, can, { ops: [{ op: 'update', id, patch }, { op: 'add', view: { type: 'table', name: 'Kopya süzgeç', filter: { property: proje, condition: 'contains', value: 'hidden' } } }] });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(text).not.toContain(secret);
      expect((JSON.parse(text).views as FullView[])[1]!.filter).toEqual({ or: [{ property: proje, condition: 'contains', value: { $hidden: 0 } }, filter.or[1], { property: 'title', condition: 'contains', value: 'yeni' }] });
      const kept = await read();
      expect(kept.filter).toEqual({ or: [...filter.or, { property: 'title', condition: 'contains', value: 'yeni' }] });
      expect(kept.group_settings).toMatchObject({ hidden: [secret], manual: [other, open, secret] });
    }
    // A new view with a literal "hidden" stays "hidden" for the owner too.
    expect((await getDb(ali, db)).views[2]!.filter).toEqual({ property: proje, condition: 'contains', value: 'hidden' });
  });

  it("a member's save gives each masked rule its own id: delete the first of two, then the second; reorder; nest (P5-R59)", async () => {
    const { db, target, open, secret, schema } = await fixture();
    const proje = pid(schema, 'Proje');
    const [second] = await rows(ali, target, [{ title: 'İkinci gizli' }]);
    await ownAcl(second!.id, [[ali, 'full']]);
    const rule = (value: unknown) => ({ property: proje, condition: 'contains', value });
    const id = (await viewOps(ali, db, [{ op: 'add', view: { type: 'table', name: 'İki gizli', filter: { or: [rule(secret), rule(second!.id), rule(open)] } } }])).views[1]!.id;
    const stored = async () => JSON.parse((await dbRow(db))!.views)[1].filter;
    const seen = async () => (await getDb(can, db)).views[1]!.filter as { or: unknown[] };
    const save = async (filter: unknown) => {
      const res = await send('PATCH', `/api/databases/${db}/views`, can, { ops: [{ op: 'update', id, patch: { filter } }] });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(text).not.toMatch(new RegExp(`${secret}|${second!.id}`));
    };

    // Delete the first of the two hidden rules: the second keeps its own id; then delete that one too.
    let masked = await seen();
    expect(masked.or).toEqual([rule({ $hidden: 0 }), rule({ $hidden: 1 }), rule(open)]);
    await save({ or: [masked.or[1], masked.or[2]] });
    expect(await stored()).toEqual({ or: [rule(second!.id), rule(open)] });
    masked = await seen();
    expect(masked.or).toEqual([rule({ $hidden: 0 }), rule(open)]);
    await save({ or: [masked.or[1]] });
    expect(await stored()).toEqual({ or: [rule(open)] });
    expect(JSON.stringify(await getDb(ali, db))).not.toMatch(new RegExp(`${secret}|${second!.id}`));

    // Again with both: reorder, then nest one into a group; each keeps its own id.
    await viewOps(ali, db, [{ op: 'update', id, patch: { filter: { or: [rule(secret), rule(second!.id), rule(open)] } } }]);
    masked = await seen();
    await save({ or: [masked.or[2], masked.or[1], masked.or[0]] });
    expect(await stored()).toEqual({ or: [rule(open), rule(second!.id), rule(secret)] });
    masked = await seen();
    await save({ or: [masked.or[0], { and: [masked.or[1]] }, masked.or[2]] });
    expect(await stored()).toEqual({ or: [rule(open), { and: [rule(second!.id)] }, rule(secret)] });

    // A forged, copied or out-of-range placeholder is refused on update and on add, and changes nothing (P5-R61).
    const before = await stored();
    masked = await seen();
    const hiddenRule = (masked.or[1] as { and: unknown[] }).and[0];
    for (const filter of [{ or: [hiddenRule, hiddenRule] }, { or: [rule({ $hidden: 9 })] }, { or: [{ property: 'title', condition: 'equals', value: { $hidden: 0 } }] }]) {
      const res = await send('PATCH', `/api/databases/${db}/views`, can, { ops: [{ op: 'update', id, patch: { filter } }] });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'invalid_view', params: { field: 'filter' } });
    }
    const add = await send('PATCH', `/api/databases/${db}/views`, can, { ops: [{ op: 'add', view: { type: 'table', name: 'Sahte', filter: { or: [rule({ $hidden: 0 })] } } }] });
    expect(add.status).toBe(400);
    expect(await add.json()).toMatchObject({ code: 'invalid_view', params: { field: 'filter' } });
    expect(await stored()).toEqual(before);
  });

  it('typed text "hidden" and "hidden:0" in a text rule is text: stored, shown and saved as typed (P5-R61)', async () => {
    const { db } = await fixture();
    const filter = { or: [{ property: 'title', condition: 'contains', value: 'hidden' }, { property: 'title', condition: 'equals', value: 'hidden:0' }] };
    const id = (await viewOps(can, db, [{ op: 'add', view: { type: 'table', name: 'Metin', filter } }])).views[1]!.id;
    expect(JSON.parse((await dbRow(db))!.views)[1].filter).toEqual(filter);
    expect((await getDb(bea, db)).views[1]!.filter).toEqual(filter);
    const res = await send('PATCH', `/api/databases/${db}/views`, can, { ops: [{ op: 'update', id, patch: { filter, name: 'Metin 2' } }] });
    expect(res.status).toBe(200);
    expect(JSON.parse((await dbRow(db))!.views)[1].filter).toEqual(filter);
  });

  it('a schema op that prunes a view set sends a views notice (review M2)', async () => {
    const { id: db, schema } = await newDb(ali, 'Budanan canlı', [{ name: 'Puan', type: 'number' }], [[bea, 'view']]);
    const [view] = (await getDb(ali, db)).views;
    const puan = pid(schema, 'Puan');
    await viewOps(ali, db, [{ op: 'update', id: view!.id, patch: { hidden: [puan] } }]);
    const live = await connectLive(db, bea);
    try {
      expect((await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: [{ op: 'delete', id: puan }] })).status).toBe(200);
      await until(() => live.messages.some((m) => m.t === 'views'), 3000, 'a views notice');
      expect(live.messages.find((m) => m.t === 'views')).toEqual({ t: 'views', db, v: (await dbRow(db))!.views_version });
    } finally {
      live.close();
    }
  });

  it('GET /api/databases/:id rows read with a relation board holding 200 group keys (review M3)', async () => {
    const { db, schema } = await fixture();
    const proje = pid(schema, 'Proje');
    const keys = Array.from({ length: 200 }, () => crypto.randomUUID());
    const read = async () => {
      const counting = countingDb(e.DB);
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(`${ORIGIN}/api/databases/${db}`, { headers: { cookie: bea.cookie } }), { ...e, DB: counting.db } as never, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      return counting.rowsRead();
    };
    const plain = await read();
    await viewOps(ali, db, [{ op: 'add', view: { type: 'board', name: 'Kalabalık', group_by: { property: proje }, group_settings: { hidden: [], hide_empty: false, sort: 'manual', manual: keys, colored: true } } }]);
    expect(await refusal(await send('PATCH', `/api/databases/${db}/views`, ali, { ops: [{ op: 'add', view: { type: 'board', name: 'Fazla', group_by: { property: proje }, group_settings: { manual: [...keys, ...Array.from({ length: 401 - keys.length }, () => crypto.randomUUID())] } } }] })))
      .toEqual({ status: 400, code: 'invalid_view', params: { field: 'group_settings' } });
    // Measured (spec §12): with no id in the views the hidden-id statement reads 2 rows (the set's
    // own, once per branch); with the board, the filter walk visits no keys and each group key is
    // read once by its path and looked up as a page and as a person (review C1: 299 before). The
    // formulas over a relation add 9 (Plan 5 Task 13: the schema, its relation target's and the walk
    // of its properties that types them, `formula_types`).
    expect({ plain, board: await read() }).toEqual({ plain: 54, board: 265 });
  });
});

describe('fix round 3 (P5-R43: masking independent of type and grouping; review N2)', () => {
  it('a regroup, an ungroup, a formula re-expressed to text and a relation retyped to text never unmask a hidden id', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'view'], [can, 'edit'], [misafir, 'view']]);
    const { id: target } = await newDb(ali, 'Projeler 3', [], [], { parent });
    const [open_, secret] = await rows(ali, target, [{ title: 'Açık' }, { title: 'Gizli' }]);
    await ownAcl(secret!.id, [[ali, 'full']]);
    const { id: db } = await newDb(ali, 'Görevler 3', [{ name: 'Etiket', type: 'select', config: { options: [{ name: 'Kırmızı', color: 'red' }] } }], [], { parent });
    let s = await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target } } }]);
    s = await ops(ali, db, [{ op: 'add', property: { name: 'Projeleri', type: 'formula', config: { expression: 'prop("Proje")' } } }]);
    const [proje, projeleri, etiket] = [pid(s, 'Proje'), pid(s, 'Projeleri'), pid(s, 'Etiket')];
    const H = secret!.id;
    const filter = { or: [{ property: proje, condition: 'contains', value: H }, { property: projeleri, condition: 'contains', value: H }, { property: proje, condition: 'contains', value: open_!.id }] };
    const board = (name: string) => ({ type: 'board', name, filter, group_by: { property: proje }, group_settings: { hidden: [H], hide_empty: false, sort: 'manual', manual: [open_!.id, H], colored: true } });
    const made = await viewOps(ali, db, [{ op: 'add', view: board('Gruplu A') }, { op: 'add', view: board('Gruplu B') }]);
    const [a, b] = [made.views[1]!.id, made.views[2]!.id];
    const never = async (step: string, answer?: Response) => {
      if (answer) {
        const text = await answer.text();
        expect(answer.status, `${step}: ${text}`).toBe(200);
        expect(text, step).not.toContain(H);
      }
      for (const who of [bea, misafir, can]) {
        const res = await send('GET', `/api/databases/${db}`, who);
        expect(await res.text(), `${step} (GET)`).not.toContain(H);
      }
      // The owner keeps H wherever it is still stored: the filters.
      expect(JSON.stringify((await getDb(ali, db)).views.map((v) => v.filter)), step).toContain(H);
    };
    await never('start');
    await never('ungroup', await send('PATCH', `/api/databases/${db}/views`, can, { ops: [{ op: 'update', id: a, patch: { group_by: null } }] }));
    await never('regroup to a select', await send('PATCH', `/api/databases/${db}/views`, can, { ops: [{ op: 'update', id: b, patch: { group_by: { property: etiket } } }] }));
    // The regrouped and ungrouped views start with fresh group settings: the old keys are gone, for the owner too.
    for (const v of (await getDb(ali, db)).views.slice(1)) expect(v.group_settings).toEqual({ hidden: [], hide_empty: false, sort: 'manual', manual: [], colored: true });
    // A third board, still grouped by the relation, for the type changes (made by can, an editor who cannot see H).
    await viewOps(ali, db, [{ op: 'add', view: board('Gruplu C') }]);
    await never('formula re-expressed to text', await send('PATCH', `/api/databases/${db}/schema`, can, { ops: [{ op: 'update', id: projeleri, config: { expression: 'format(prop("Proje"))' } }] }));
    await never('a rename after it', await send('PATCH', `/api/databases/${db}/views`, can, { ops: [{ op: 'update', id: a, patch: { name: 'Yeni' } }] }));
    await never('relation retyped to text', await send('PATCH', `/api/databases/${db}/schema`, can, { ops: [{ op: 'change_type', id: proje, type: 'rich_text' }] }));
    await never('a rename after it', await send('PATCH', `/api/databases/${db}/views`, can, { ops: [{ op: 'update', id: b, patch: { name: 'Yeni B' } }] }));
  });

  it("a guest's save of a masked person-formula filter keeps the person in D1 and answers \"hidden\" (review N2)", async () => {
    const { id: db } = await newDb(ali, 'Kişi formülü', [{ name: 'Sorumlu', type: 'people' }], [[misafir, 'edit']]);
    // A person result (not a list): the round-1 typed rule did not count it as a candidate.
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Kişileri', type: 'formula', config: { expression: 'prop("Sorumlu").first()' } } }]);
    const kisi = pid(s, 'Kişileri');
    // dan is on none of the guest's pages: the guest may not list them.
    const filter = { and: [{ property: kisi, condition: 'contains', value: dan.id }] };
    const id = (await viewOps(ali, db, [{ op: 'add', view: { type: 'table', name: 'Dan', filter } }])).views[1]!.id;
    const masked = (await getDb(misafir, db)).views[1]!;
    expect(masked.filter).toEqual({ and: [{ property: kisi, condition: 'contains', value: { $hidden: 0 } }] });
    const res = await send('PATCH', `/api/databases/${db}/views`, misafir, { ops: [{ op: 'update', id, patch: { filter: masked.filter, name: 'Dan (misafir)' } }] });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(text).not.toContain(dan.id);
    expect((JSON.parse(text) as ViewsOut).views[1]!.filter).toEqual(masked.filter);
    expect(JSON.stringify(await getDb(misafir, db))).not.toContain(dan.id);
    expect(JSON.parse((await dbRow(db))!.views)[1].filter).toEqual(filter);
  });
});

describe('fix round 4 (review C1: ids only in group keys; M1: caps before the restore)', () => {
  /**
   * A board grouped by a relation (O open, H a page only ali sees) and sub-grouped by a person (dan:
   * the guest may not list them), its hidden ids ONLY in the group keys: no filter names them.
   */
  async function groupOnly() {
    const parent = await pageFor([[ali, 'full'], [bea, 'view'], [can, 'edit'], [misafir, 'view']]);
    const { id: target } = await newDb(ali, 'Projeler 4', [], [], { parent });
    const [open_, secret] = await rows(ali, target, [{ title: 'Açık' }, { title: 'Gizli' }]);
    await ownAcl(secret!.id, [[ali, 'full']]);
    const { id: db } = await newDb(ali, 'Görevler 4', [{ name: 'Sorumlu', type: 'people' }], [], { parent });
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target } } }]);
    const [O, H] = [open_!.id, secret!.id];
    const board = {
      type: 'board', name: 'Sütunlar',
      group_by: { property: pid(s, 'Proje') },
      group_settings: { hidden: [H], hide_empty: false, sort: 'manual', manual: [O, H], colored: true },
      sub_group_by: { property: pid(s, 'Sorumlu') },
      sub_group_settings: { hidden: [dan.id], hide_empty: false, sort: 'manual', manual: [ali.id, dan.id, H], colored: true },
    };
    const dbView = (await viewOps(ali, db, [{ op: 'add', view: board }])).views[1]!.id;
    const block = crypto.randomUUID();
    const made = await send('POST', '/api/linked-views', ali, { host: parent, block, database: db });
    expect(made.status, await made.clone().text()).toBe(201);
    const link = (await json(made)).link.id as string;
    const added = await send('PATCH', `/api/linked-views/${link}`, ali, { ops: [{ op: 'add', view: board }] });
    expect(added.status, await added.clone().text()).toBe(200);
    const linkView = ((await json(added)).views as FullView[])[1]!.id;
    return { parent, db, block, link, dbView, linkView, O, H, board };
  }

  it('GET database, GET link and the existing-link POST never name an id that is only a group key, for a member and a guest', async () => {
    const { parent, db, block, link, O, H, board } = await groupOnly();
    // The owner sees every key.
    expect((await getDb(ali, db)).views[1]).toMatchObject({ group_settings: board.group_settings, sub_group_settings: board.sub_group_settings });
    for (const [label, who, unseen, sub] of [
      ['member', bea, [H], { hidden: [dan.id], manual: [ali.id, dan.id] }],
      ['guest', misafir, [H, dan.id], { hidden: [], manual: [ali.id] }],
    ] as const) {
      for (const [step, path, method, body] of [
        ['GET database', `/api/databases/${db}`, 'GET', undefined],
        ['GET link', `/api/linked-views/${link}?database=${db}`, 'GET', undefined],
        ['existing-link POST', '/api/linked-views', 'POST', { host: parent, block, database: db }],
      ] as const) {
        const res = await send(method, path, who, body);
        const text = await res.text();
        expect(res.status, `${label} ${step}: ${text}`).toBe(method === 'POST' ? 201 : 200);
        for (const id of unseen) expect(text, `${label} ${step}`).not.toContain(id);
        const o = JSON.parse(text);
        const view = ((o.database ?? o.link).views as FullView[])[1]!;
        expect(view.group_settings, `${label} ${step}`).toMatchObject({ hidden: [], manual: [O] });
        expect(view.sub_group_settings, `${label} ${step}`).toMatchObject(sub);
      }
    }
  });

  it("a member's save of masked group settings keeps the owner's hidden keys in manual and hidden, database and link", async () => {
    const { db, link, dbView, linkView, O, H, board } = await groupOnly();
    const readLink = async (who: Who) => ((await json(await send('GET', `/api/linked-views/${link}?database=${db}`, who))).link.views as FullView[])[1]!;
    for (const [path, read, id] of [
      [`/api/databases/${db}/views`, async (who: Who) => (await getDb(who, db)).views[1]!, dbView],
      [`/api/linked-views/${link}`, readLink, linkView],
    ] as const) {
      // can (edit, cannot see H) reads the board masked and saves it back with a change.
      const masked = await read(can);
      expect(masked.group_settings, path).toMatchObject({ hidden: [], manual: [O] });
      const patch = { group_settings: { ...masked.group_settings, colored: false }, sub_group_settings: { ...masked.sub_group_settings, manual: [dan.id, ali.id] } };
      const res = await send('PATCH', path, can, { ops: [{ op: 'update', id, patch }] });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(text, path).not.toContain(H);
      // The owner keeps H in both lists of both settings (P5-R41), after its nearest stored neighbour in manual.
      const kept = await read(ali);
      expect(kept.group_settings, path).toEqual({ ...board.group_settings, colored: false });
      expect(kept.sub_group_settings, path).toEqual({ ...board.sub_group_settings, manual: [dan.id, H, ali.id] });
    }
  });

  it('a member saving 195, 196, 200 or 201 visible group keys gets the same answer with 5 hidden keys stored as with none (review M1)', async () => {
    const parent = await pageFor([[ali, 'full'], [can, 'edit']]);
    const answers: Record<number, number[]> = {};
    for (const n of [0, 5]) {
      const { id: db, schema } = await newDb(ali, `Sınır ${n}`, [{ name: 'Etiket', type: 'select', config: { options: [{ name: 'Kırmızı', color: 'red' }] } }], [], { parent });
      // Ids of nothing: hidden from everyone, the owner too.
      const unseen = Array.from({ length: n }, () => crypto.randomUUID());
      const id = (await viewOps(ali, db, [{ op: 'add', view: { type: 'board', name: 'Pano', group_by: { property: pid(schema, 'Etiket') }, group_settings: { manual: unseen, hidden: unseen } } }])).views[1]!.id;
      answers[n] = [];
      for (const count of [195, 196, 200, 201, 400, 401]) {
        const keys = Array.from({ length: count }, (_, i) => `k${i}`);
        const res = await patchViews(can, db, [{ op: 'update', id, patch: { group_settings: { hidden: keys, hide_empty: false, sort: 'manual', manual: keys, colored: true } } }]);
        answers[n]!.push(res.status);
        if (res.status === 200) {
          // The stored hidden keys come back past the cap; the answer never counts them.
          const stored = JSON.parse((await dbRow(db))!.views)[1].group_settings as { manual: string[]; hidden: string[] };
          expect(stored.manual).toHaveLength(Math.min(count + n, 400));
          expect(stored.hidden).toHaveLength(Math.min(count + n, 400));
          if (count + n <= 400) for (const u of unseen) expect(stored.manual).toContain(u);
          expect(((await json(res)) as ViewsOut).views[1]!.group_settings.manual).toEqual(keys);
        }
      }
    }
    expect(answers[5]).toEqual(answers[0]);
    expect(answers[0]).toEqual([200, 200, 200, 200, 200, 400]);
  });
});
