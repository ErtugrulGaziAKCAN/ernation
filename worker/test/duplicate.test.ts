import { env, runInDurableObject, SELF } from 'cloudflare:test';
import type { Schema } from '@ernation/shared';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { Files } from '../src/files/files-do';
import { dbHelpers, json, ops as dbOps, pid, rows as dbRows } from './db-helpers';
import { bootstrapOwner, createTeamspace, newUser, ORIGIN, send, aclInvariantViolations, type Who } from './helpers';

// Database and row duplicate, and sub-item operations (Plan 4 Task 9; parity "Alt öğe
// işlemleri"): POST /api/databases/:id/duplicate, POST /api/databases/:id/rows/:rowId/duplicate,
// and DELETE / restore of a parent item taking its sub-items along (P4-R14).

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@vtcogalt.test');
  ali = await newUser(owner, 'ali@vtcogalt.test', 'member');
  bea = await newUser(owner, 'bea@vtcogalt.test', 'member');
  can = await newUser(owner, 'can@vtcogalt.test', 'member');
  ts = await createTeamspace(owner, 'VT çoğaltma', 'closed');
});
const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
// The hourly duplicate limit (P4-R73 I4) is page-duplicate.test.ts's: every test here starts with none made.
beforeEach(() => runInDurableObject(ws(), (_inst: Workspace, state) => void state.storage.sql.exec('DELETE FROM duplicate_log')));

/** The database fixtures (db-helpers.ts) bound to this file's owner and teamspace; ali makes the databases. */
const fixtures = dbHelpers(() => ({ owner, teamspace: ts, parentTitle: 'Üst' }));
const pageFor = fixtures.pageFor;
async function refusal(res: Response) {
  const body = (await res.json()) as { code: string };
  return { status: res.status, code: body.code };
}
const newDb = (parent: string, title: string, properties: unknown[] = []) => fixtures.newDb(ali, title, properties, [], { parent, subpageBlock: false });
const ops = (db: string, list: unknown[]) => dbOps(ali, db, list);
const rows = (db: string, list: unknown[]) => dbRows<{ id: string; title: string; unique_id: string | null; position: string }>(ali, db, list);
async function write(row: string, values: Record<string, unknown>) {
  const res = await send('PATCH', `/api/pages/${row}/properties`, ali, { values });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
}
const pageRow = (id: string) => e.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first<any>();
const propsOf = async (id: string) => JSON.parse((await pageRow(id)).props ?? '{}') as Record<string, any>;
const rowsOf = async (db: string) =>
  (await e.DB.prepare(`SELECT id, title, props, unique_num, trashed_at, position FROM pages WHERE parent_id = ? AND kind = 'row' ORDER BY position`).bind(db).all<any>()).results;
const schemaOf = async (db: string) => (await json(await send('GET', `/api/databases/${db}`, ali))).database as { schema: Schema; views: { id: string; name: string }[] };
async function upload(page: string, data: Uint8Array): Promise<{ id: string; url: string }> {
  const res = await SELF.fetch(`${ORIGIN}/api/files?page=${page}&name=r.png`, { method: 'POST', headers: { cookie: ali.cookie, 'content-type': 'image/png' }, body: data });
  expect(res.status).toBe(201);
  return ((await res.json()) as { file: { id: string; url: string } }).file;
}
const dupDb = (db: string, who: Who = ali, body: Record<string, unknown> = {}) => send('POST', `/api/databases/${db}/duplicate`, who, body);

describe('duplicating a database', () => {
  it('duplicating copies schema, views, rows, values and bodies right after the original', async () => {
    const top = await pageFor([[ali, 'full']]);
    const { id: db, schema } = await newDb(top, 'Görevler', [{ name: 'Adet', type: 'number' }, { name: 'Kod', type: 'unique_id', config: { prefix: 'CGT' } }]);
    const next = (await json(await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: top }, title: 'Sonraki', subpage_block: false }))).page.id;
    const adet = pid(schema, 'Adet');
    const [a, b] = await rows(db, [{ title: 'Bir', icon: '🧪', values: { [adet]: 1 } }, { title: 'İki', values: { [adet]: 2 } }]);
    expect((await send('PUT', `/api/pages/${a!.id}/content`, ali, { mode: 'replace', markdown: 'satır gövdesi' })).status).toBe(200);
    const res = await dupDb(db);
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    const copy = (await json(res)).page as { id: string; title: string; kind: string };
    expect(copy).toMatchObject({ title: 'Görevler', kind: 'database' });
    const order = (await e.DB.prepare('SELECT id FROM pages WHERE parent_id = ? ORDER BY position').bind(top).all<{ id: string }>()).results.map((r) => r.id);
    expect(order).toEqual([db, copy.id, next]);
    const [orig, dup] = [await schemaOf(db), await schemaOf(copy.id)];
    expect(dup.schema.properties.map((p) => [p.id, p.name, p.type])).toEqual(orig.schema.properties.map((p) => [p.id, p.name, p.type]));
    expect(dup.views.map((v) => v.id)).toEqual(orig.views.map((v) => v.id));
    // Unique ids keep their numbers; the prefix stays the original's (prefixes are workspace-unique).
    const kod = dup.schema.properties.find((p) => p.name === 'Kod')!;
    expect((kod.config as { prefix: string | null }).prefix).toBeNull();
    const copied = await rowsOf(copy.id);
    expect(copied.map((r) => [r.title, JSON.parse(r.props), r.unique_num])).toEqual([['Bir', { [adet]: 1 }, 1], ['İki', { [adet]: 2 }, 2]]);
    expect((await pageRow(copied[0].id)).icon).toBe('🧪');
    expect((await pageRow(copied[0].id)).content_md).toContain('satır gövdesi');
    expect(copied.every((r: { id: string }) => r.id !== a!.id && r.id !== b!.id)).toBe(true);
    // A new row in the copy continues the numbers.
    const [c] = await rows(copy.id, [{ title: 'Üç' }]);
    expect(c!.unique_id).toBe('3');
  });

  it('two-way relations to another database become one-way in the copy and the other database is unchanged', async () => {
    const top = await pageFor([[ali, 'full']]);
    const { id: proj } = await newDb(top, 'Projeler');
    const { id: db } = await newDb(top, 'İşler');
    const s = await ops(db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: proj }, two_way: true, partner_name: 'İşler' } }]);
    const proje = pid(s, 'Proje');
    const [p] = await rows(proj, [{ title: 'P' }]);
    await rows(db, [{ title: 'İş', values: { [proje]: [p!.id] } }]);
    const projBefore = await schemaOf(proj);
    const partnerProp = pid(projBefore.schema, 'İşler');
    const pBefore = await propsOf(p!.id);
    const copy = (await json(await dupDb(db))).page.id as string;
    const rel = (await schemaOf(copy)).schema.properties.find((x) => x.id === proje)!;
    expect(rel.config).toMatchObject({ target: proj, partner: null });
    const [row] = await rowsOf(copy);
    expect(JSON.parse(row.props)[proje]).toEqual([p!.id]);
    expect(await schemaOf(proj)).toEqual(projBefore);
    expect(await propsOf(p!.id)).toEqual(pBefore);
    expect(pBefore[partnerProp]).toHaveLength(1);
  });

  it('self relations point at the copied rows', async () => {
    const top = await pageFor([[ali, 'full']]);
    const { id: db } = await newDb(top, 'Kendine');
    const s = await ops(db, [{ op: 'add', property: { name: 'Bağlı', type: 'relation', config: { target: db } } }]);
    const bagli = pid(s, 'Bağlı');
    const [a, b] = await rows(db, [{ title: 'A' }, { title: 'B' }]);
    await write(a!.id, { [bagli]: [b!.id] });
    const copy = (await json(await dupDb(db))).page.id as string;
    const rel = (await schemaOf(copy)).schema.properties.find((x) => x.id === bagli)!;
    expect((rel.config as { target: string }).target).toBe(copy);
    const [na, nb] = await rowsOf(copy);
    expect(JSON.parse(na.props)[bagli]).toEqual([nb.id]);
  });

  it('file values and body images are copied under the new rows (one copyMany call per used shard)', async () => {
    const top = await pageFor([[ali, 'full']]);
    const { id: db, schema } = await newDb(top, 'Dosyalar', [{ name: 'Ek', type: 'files' }]);
    const ek = pid(schema, 'Ek');
    const [a] = await rows(db, [{ title: 'A' }]);
    const f1 = await upload(a!.id, new Uint8Array([1, 1]));
    const f2 = await upload(a!.id, new Uint8Array([2, 2, 2]));
    await write(a!.id, { [ek]: [{ name: 'ek.bin', url: f1.url }] });
    expect((await send('PUT', `/api/pages/${a!.id}/content`, ali, { mode: 'replace', blocks: [{ type: 'image', props: { url: f2.url } }] })).status).toBe(200);
    const spy = vi.spyOn(Files.prototype, 'copyMany');
    const copy = (await json(await dupDb(db))).page.id as string;
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    const [na] = await rowsOf(copy);
    const url = JSON.parse(na.props)[ek][0].url as string;
    expect(url).toMatch(new RegExp(`^/api/files/${na.id}/`));
    const img = (JSON.parse((await pageRow(na.id)).content_json) as { props: { url: string } }[])[0]!.props.url;
    expect(img).toMatch(new RegExp(`^/api/files/${na.id}/`));
    for (const [u, want] of [[url, [1, 1]], [img, [2, 2, 2]]] as const) {
      const got = await SELF.fetch(ORIGIN + u, { headers: { cookie: ali.cookie } });
      expect(new Uint8Array(await got.arrayBuffer())).toEqual(new Uint8Array(want));
    }
  });

  it('a formula recompute that fails after the copy is written answers 201 and is retried (P4-R73 I2)', async () => {
    const top = await pageFor([[ali, 'full']]);
    const { id: db, schema } = await newDb(top, 'Formüllü', [{ name: 'N', type: 'number' }]);
    await ops(db, [{ op: 'add', property: { name: 'Kat', type: 'formula', config: { expression: 'prop("N") * 2' } } }]);
    await rows(db, [{ title: 'A', values: { [pid(schema, 'N')]: 2 } }]);
    const out = await runInDurableObject(ws(), async (inst: Workspace, state) => {
      type Patched = { recompute: (...x: unknown[]) => unknown; real?: (...x: unknown[]) => unknown };
      const c = inst.computer as unknown as Patched;
      c.real = c.recompute;
      c.recompute = () => {
        throw new Error('recompute down');
      };
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const r = await inst.duplicatePages({ id: ali.id, role: ali.role }, db, { database: true });
        return { r, pending: await state.storage.get<string[]>('pending_recompute') };
      } finally {
        c.recompute = c.real!;
        spy.mockRestore();
        await state.storage.delete(['pending_recompute', 'pending_recompute_tries', 'pending_recompute_at']);
      }
    });
    expect(out.r.ok).toBe(true);
    const copy = JSON.parse((out.r as { value: string }).value).page.id as string;
    expect(out.pending).toEqual([copy]);
    expect(await rowsOf(copy)).toHaveLength(1);
  });

  it('duplicating a database that has a data_source_id gives the copy NULL; the copy resolves by its own id only (P7-R17/F10)', async () => {
    const top = await pageFor([[ali, 'full']]);
    const { id: db } = await newDb(top, 'Kaynaklı');
    const ds = crypto.randomUUID();
    await e.DB.prepare('UPDATE databases SET data_source_id = ? WHERE page_id = ?').bind(ds, db).run();
    const res = await dupDb(db);
    expect(res.status).toBe(201);
    const copy = (await json(res)).page.id as string;
    expect(await e.DB.prepare('SELECT data_source_id FROM databases WHERE page_id = ?').bind(copy).first('data_source_id')).toBeNull();
    const token = ((await json(await send('POST', '/api/tokens', ali, { label: 'Atlas' }))) as { token: string }).token;
    const get = async (id: string) => {
      const r = await SELF.fetch(`${ORIGIN}/v1/data_sources/${id}`, { headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03' } });
      expect(r.status).toBe(200);
      return (await r.json()) as { id: string; parent: { database_id: string } };
    };
    expect(await get(ds)).toMatchObject({ id: ds, parent: { database_id: db } });
    expect(await get(copy)).toMatchObject({ id: copy, parent: { database_id: copy } });
  });

  it('a viewer of the parent cannot duplicate (403)', async () => {
    const top = await pageFor([[ali, 'full'], [can, 'view']]);
    const { id: db } = await newDb(top, 'Salt okunur');
    expect(await refusal(await dupDb(db, can))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await dupDb(db, bea))).toEqual({ status: 404, code: 'page_not_found' });
  });
});

describe('sub-items (parity "Alt öğe işlemleri", P4-R14)', () => {
  /** A database with sub-items on: parent P with children C1, C2, and C1's child G. */
  async function tree(top: string) {
    const { id: db } = await newDb(top, 'Ağaç');
    const s = await ops(db, [{ op: 'sub_items', on: true }]);
    const parent = s.sub_items!.parent;
    const [p, c1, c2, g, other] = await rows(db, [{ title: 'P' }, { title: 'C1' }, { title: 'C2' }, { title: 'G' }, { title: 'Başka' }]);
    await write(c1!.id, { [parent]: [p!.id] });
    await write(c2!.id, { [parent]: [p!.id] });
    await write(g!.id, { [parent]: [c1!.id] });
    return { db, schema: s, parent, children: s.sub_items!.children, p: p!, c1: c1!, c2: c2!, g: g!, other: other! };
  }

  it('duplicating a parent item copies its sub-items', async () => {
    const top = await pageFor([[ali, 'full']]);
    const t = await tree(top);
    const res = await send('POST', `/api/databases/${t.db}/rows/${t.p.id}/duplicate`, ali, {});
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    const copy = (await json(res)).page as { id: string; title: string };
    expect(copy.title).toBe('P');
    const all = await rowsOf(t.db);
    expect(all).toHaveLength(9);
    const byTitle = (title: string) => all.filter((r: { title: string }) => r.title === title);
    const [c1c] = byTitle('C1').filter((r: { id: string }) => r.id !== t.c1.id);
    const [gc] = byTitle('G').filter((r: { id: string }) => r.id !== t.g.id);
    expect(JSON.parse(c1c.props)[t.parent]).toEqual([copy.id]);
    expect(JSON.parse(gc.props)[t.parent]).toEqual([c1c.id]);
    expect((await propsOf(copy.id))[t.children]).toHaveLength(2);
    // The original keeps its own sub-items.
    expect((await propsOf(t.p.id))[t.children].sort()).toEqual([t.c1.id, t.c2.id].sort());
    // Right after the original.
    const pos = all.map((r: { id: string }) => r.id);
    expect(pos.indexOf(copy.id)).toBe(pos.indexOf(t.p.id) + 1);
  });

  it('trashing a parent item trashes its sub-items; restoring it brings them back', async () => {
    const top = await pageFor([[ali, 'full']]);
    const t = await tree(top);
    expect((await send('DELETE', `/api/pages/${t.p.id}`, ali)).status).toBe(200);
    const stamps = await Promise.all([t.p, t.c1, t.c2, t.g, t.other].map(async (r) => (await pageRow(r.id)).trashed_at as number | null));
    expect(stamps.slice(0, 4).every((s) => s !== null && s === stamps[0])).toBe(true);
    expect(stamps[4]).toBeNull();
    // The rows read as gone.
    const q = await json(await send('POST', `/api/databases/${t.db}/query`, ali, {}));
    expect(q.rows.map((r: { title: string }) => r.title)).toEqual(['Başka']);
    expect((await send('POST', `/api/pages/${t.p.id}/restore`, ali, {})).status).toBe(200);
    for (const r of [t.p, t.c1, t.c2, t.g]) expect((await pageRow(r.id)).trashed_at).toBeNull();
    const back = await json(await send('POST', `/api/databases/${t.db}/query`, ali, {}));
    expect(back.rows).toHaveLength(5);
  });

  it('a locked sub-item the caller may not trash keeps its whole subtree out of the trash (P4-R73 M3)', async () => {
    const top = await pageFor([[ali, 'full'], [bea, 'edit_content']]);
    const t = await tree(top);
    expect((await send('PATCH', `/api/pages/${t.c1.id}`, ali, { locked: true })).status).toBe(200);
    expect((await send('DELETE', `/api/pages/${t.p.id}`, bea)).status).toBe(200);
    expect((await pageRow(t.p.id)).trashed_at).not.toBeNull();
    expect((await pageRow(t.c2.id)).trashed_at).not.toBeNull();
    // C1 is locked (bea is below full): it stays, and so does its sub-item G.
    expect((await pageRow(t.c1.id)).trashed_at).toBeNull();
    expect((await pageRow(t.g.id)).trashed_at).toBeNull();
  });

  it('an edit_content member trashes and restores a parent item with its sub-items (P4-R14)', async () => {
    const top = await pageFor([[ali, 'full'], [bea, 'edit_content']]);
    const t = await tree(top);
    expect((await send('DELETE', `/api/pages/${t.p.id}`, bea)).status).toBe(200);
    expect((await pageRow(t.g.id)).trashed_at).not.toBeNull();
    expect((await send('POST', `/api/pages/${t.p.id}/restore`, bea, {})).status).toBe(200);
    expect((await pageRow(t.g.id)).trashed_at).toBeNull();
  });
});

// Last in the file, after every write above: the ACL invariant the search `in` walk relies on (P6-R62).
it('leaves every page under a page or database on its parent’s ACL or its own c:<id>', async () => {
  expect(await aclInvariantViolations()).toEqual([]);
});
