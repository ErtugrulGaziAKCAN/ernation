import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import type { FullView, Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { purgeTrash } from '../src/pages/write';
import { connectLive, dbHelpers, json, ops, pid, refusal, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, type Who } from './helpers';
import { until } from './room-client';

// Linked views (Plan 5 Task 1): a database block on another page shows the database through its
// own view set, a `linked_views` row keyed by the host page and the block. Creating one needs
// `edit` on the host and `view` on the database; reading one needs `view` on both.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@bagli.test');
  ali = await newUser(owner, 'ali@bagli.test', 'member');
  bea = await newUser(owner, 'bea@bagli.test', 'member');
  can = await newUser(owner, 'can@bagli.test', 'member');
  ts = await createTeamspace(owner, 'Bağlı alan', 'closed');
});

/** The database fixtures (db-helpers.ts) bound to this file's owner and teamspace. */
const { pageFor, newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

type Link = { id: string; host: string; block: string; database: string; views: FullView[] };

const create = (who: Who, body: Record<string, unknown>) => send('POST', '/api/linked-views', who, body);
async function link(who: Who, host: string, database: string, extra: Record<string, unknown> = {}): Promise<Link> {
  const res = await create(who, { host, block: crypto.randomUUID(), database, ...extra });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await json(res)).link as Link;
}
const getLink = (who: Who, id: string, database: string) => send('GET', `/api/linked-views/${id}?database=${database}`, who);
const patchLink = (who: Who, id: string, list: unknown[]) => send('PATCH', `/api/linked-views/${id}`, who, { ops: list });
const dbViews = async (db: string) => JSON.parse((await e.DB.prepare('SELECT views FROM databases WHERE page_id = ?').bind(db).first<string>('views'))!) as FullView[];
/** Gives page `id` its own ACL with exactly these grants. */
async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

describe('creating linked views', () => {
  it("POST linked-views copies the database's first view", async () => {
    const { id: db } = await newDb(ali, 'Kaynak', [{ name: 'Puan', type: 'number' }]);
    const host = await pageFor([[ali, 'full']], 'Ev sahibi');
    const [first] = await dbViews(db);
    const made = await link(ali, host, db);
    expect(made).toMatchObject({ host, database: db });
    expect(made.views).toHaveLength(1);
    expect(made.views[0]!.id).not.toBe(first!.id);
    // A block loads 25 rows of a view the database left at "Tümü" (P5-R83, review I1).
    expect(first!.load_limit).toBeNull();
    expect({ ...made.views[0]!, id: first!.id }).toEqual({ ...first, load_limit: 25 });
    const row = await e.DB.prepare('SELECT host_id, block_id, database_id, version, created_by FROM linked_views WHERE id = ?').bind(made.id).first();
    expect(row).toEqual({ host_id: host, block_id: made.block, database_id: db, version: 0, created_by: ali.id });
  });

  it('POST linked-views twice with the same host and block returns one link', async () => {
    const { id: db } = await newDb(ali, 'Tek bağ');
    const host = await pageFor([[ali, 'full']], 'Ev');
    const block = crypto.randomUUID();
    const [a, b] = await Promise.all([create(ali, { host, block, database: db }), create(ali, { host, block, database: db })]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const [la, lb] = [(await json(a)).link as Link, (await json(b)).link as Link];
    expect(la).toEqual(lb);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM linked_views WHERE host_id = ?').bind(host).first<number>('n')).toBe(1);
  });

  it("a linked copy keeps a load limit the database's first view chose", async () => {
    const { id: db } = await newDb(ali, 'Elli satır');
    const [first] = await dbViews(db);
    const res = await send('PATCH', `/api/databases/${db}/views`, ali, { ops: [{ op: 'update', id: first!.id, patch: { load_limit: 50 } }] });
    expect(res.status, await res.clone().text()).toBe(200);
    const made = await link(ali, await pageFor([[ali, 'full']], 'Ev'), db);
    expect(made.views[0]!.load_limit).toBe(50);
  });

  it("copy_from copies another link's set as it is (its 'Tümü' stays)", async () => {
    const { id: db } = await newDb(ali, 'Tümü kaynağı');
    const host = await pageFor([[ali, 'full']], 'Ev');
    const source = await link(ali, host, db);
    await patchLink(ali, source.id, [{ op: 'update', id: source.views[0]!.id, patch: { load_limit: null } }]);
    const copy = await link(ali, host, db, { copy_from: source.id });
    expect(copy.views[0]!.load_limit).toBeNull();
  });

  it("copy_from copies another link's set", async () => {
    const { id: db } = await newDb(ali, 'Kopya kaynağı');
    const host = await pageFor([[ali, 'full']], 'Ev');
    const source = await link(ali, host, db);
    await patchLink(ali, source.id, [{ op: 'add', view: { type: 'list', name: 'Liste' } }]);
    const copy = await link(ali, host, db, { copy_from: source.id });
    expect(copy.views.map((v) => [v.type, v.name])).toEqual([['table', ''], ['list', 'Liste']]);
    expect(copy.views.map((v) => v.id)).not.toContain(source.views[0]!.id);
  });

  it("copy_from of a link on a host the caller cannot see copies the database's first view instead", async () => {
    const { id: db } = await newDb(ali, 'Paylaşılan kaynak', [], [[bea, 'view']]);
    const secretHost = await pageFor([[ali, 'full']], 'Gizli ev');
    const source = await link(ali, secretHost, db);
    await patchLink(ali, source.id, [{ op: 'add', view: { type: 'list', name: 'Gizli liste' } }]);
    const beaHost = await pageFor([[bea, 'full']], 'Bea evi');
    const copy = await link(bea, beaHost, db, { copy_from: source.id });
    expect(copy.views.map((v) => v.name)).toEqual(['']);
    expect(JSON.stringify(copy)).not.toContain('Gizli liste');
  });

  it('the 51st linked view on a host → linked_view_limit {max: 50}', async () => {
    const { id: db } = await newDb(ali, 'Çok bağ');
    const host = await pageFor([[ali, 'full']], 'Kalabalık ev');
    const now = Date.now();
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50)
       INSERT INTO linked_views (id, host_id, block_id, database_id, views, version, created_by, created_at, edited_at)
       SELECT lower(hex(randomblob(16))), ?1, 'b' || i, ?2, '[]', 0, ?3, ?4, ?4 FROM n`,
    ).bind(host, db, ali.id, now).run();
    expect(await refusal(await create(ali, { host, block: crypto.randomUUID(), database: db }))).toEqual({ status: 400, code: 'linked_view_limit', params: { max: 50 } });
    // An existing block still answers its link.
    expect((await create(ali, { host, block: 'b7', database: db })).status).toBe(201);
  });
});

describe('changing and reading linked views', () => {
  it("PATCH a linked view changes it and leaves the database's views untouched", async () => {
    const { id: db } = await newDb(ali, 'Dokunulmaz');
    const host = await pageFor([[ali, 'full']], 'Ev');
    const before = await dbViews(db);
    const l = await link(ali, host, db);
    const res = await patchLink(ali, l.id, [{ op: 'add', view: { type: 'board', name: 'Pano' } }, { op: 'update', id: l.views[0]!.id, patch: { name: 'Benim tablom' } }]);
    expect(res.status, await res.clone().text()).toBe(200);
    const out = (await json(res)) as { views: FullView[]; version: number };
    expect(out.version).toBe(1);
    expect(out.views.map((v) => v.name)).toEqual(['Benim tablom', 'Pano']);
    expect(await dbViews(db)).toEqual(before);
    expect(await e.DB.prepare('SELECT views_version FROM databases WHERE page_id = ?').bind(db).first<number>('views_version')).toBe(0);
    const read = await getLink(ali, l.id, db);
    expect(read.status).toBe(200);
    const body = (await json(read)) as { link: Link; database: { id: string; views: FullView[] } };
    expect(body.link.views.map((v) => v.name)).toEqual(['Benim tablom', 'Pano']);
    expect(body.database).toMatchObject({ id: db, views: before });
  });

  it('edit on the host and view on the database is enough; view on the host → 403', async () => {
    const { id: db } = await newDb(ali, 'Görülen', [], [[bea, 'view']]);
    const host = await pageFor([[ali, 'full'], [bea, 'edit'], [can, 'view']], 'Ortak ev');
    const made = await link(bea, host, db);
    expect((await patchLink(bea, made.id, [{ op: 'add', view: { type: 'list', name: 'Bea' } }])).status).toBe(200);
    // can views the host and the database: creating and changing are refused.
    await ownAcl(db, [[ali, 'full'], [bea, 'view'], [can, 'view']]);
    expect(await refusal(await create(can, { host, block: crypto.randomUUID(), database: db }))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await patchLink(can, made.id, [{ op: 'add', view: { type: 'list', name: 'Can' } }]))).toEqual({ status: 403, code: 'forbidden' });
    expect((await getLink(can, made.id, db)).status).toBe(200);
    // A locked host refuses view changes.
    expect((await send('PATCH', `/api/pages/${host}`, ali, { locked: true })).status).toBe(200);
    expect(await refusal(await patchLink(bea, made.id, [{ op: 'add', view: { type: 'list', name: 'Kilit' } }]))).toEqual({ status: 409, code: 'page_locked' });
  });

  it('a linked view of an invisible database answers page_not_found and the response names neither', async () => {
    const { id: db } = await newDb(ali, 'Görünmez veritabanı');
    const host = await pageFor([[ali, 'full'], [bea, 'edit']], 'Açık ev');
    const made = await link(ali, host, db);
    const answers = [
      await create(bea, { host, block: crypto.randomUUID(), database: db }),
      await getLink(bea, made.id, db),
      await patchLink(bea, made.id, [{ op: 'add', view: { type: 'list', name: 'X' } }]),
    ];
    for (const res of answers) {
      const text = await res.text();
      expect(res.status, text).toBe(404);
      expect(JSON.parse(text)).toMatchObject({ code: 'page_not_found' });
      expect(text).not.toContain(db);
      expect(text).not.toContain(host);
    }
    // A database that does not exist answers the same.
    expect(await refusal(await create(bea, { host, block: crypto.randomUUID(), database: crypto.randomUUID() }))).toEqual({ status: 404, code: 'page_not_found' });
    // An invisible host, too.
    const hidden = await pageFor([[ali, 'full']], 'Gizli ev');
    const onHidden = await link(ali, hidden, db);
    await ownAcl(db, [[ali, 'full'], [bea, 'view']]);
    expect(await refusal(await getLink(bea, onHidden.id, db))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await create(bea, { host: hidden, block: crypto.randomUUID(), database: db }))).toEqual({ status: 404, code: 'page_not_found' });
  });

  it('GET a link with ?database= of another database → 404 page_not_found', async () => {
    const { id: db } = await newDb(ali, 'Birinci');
    const { id: other } = await newDb(ali, 'İkinci');
    const host = await pageFor([[ali, 'full']], 'Ev');
    const l = await link(ali, host, db);
    expect(await refusal(await getLink(ali, l.id, other))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await getLink(ali, crypto.randomUUID(), db))).toEqual({ status: 404, code: 'page_not_found' });
    expect((await getLink(ali, l.id, db)).status).toBe(200);
  });

  it('GET linked-views is one D1 call', async () => {
    const { id: db } = await newDb(ali, 'Tek çağrı');
    const host = await pageFor([[ali, 'full']], 'Ev');
    const l = await link(ali, host, db);
    const counting = countingDb(e.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`${ORIGIN}/api/linked-views/${l.id}?database=${db}`, { headers: { cookie: ali.cookie } }), { ...e, DB: counting.db } as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    // Session check (1) + the access batch with the database and the link (1). Measured (spec §12):
    // 29 rows read; the hidden-id statements read 2 rows each (the set's own row, once for the
    // condition values and once for the group keys) while no view names an id; 30 with the
    // database's own row read once more for formulas over a relation (Plan 5 Task 13, none here).
    expect({ calls: counting.calls(), read: counting.rowsRead() }).toEqual({ calls: 2, read: 30 });
  });

  it('a saved filter in a linked set naming a hidden page comes back as "hidden"', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'view']]);
    const { id: target } = await newDb(ali, 'Hedefler', [], [], { parent });
    const [secret] = await rows(ali, target, [{ title: 'Gizli hedef' }]);
    await ownAcl(secret!.id, [[ali, 'full']]);
    const { id: db } = await newDb(ali, 'Bağlı görevler', [], [], { parent });
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Hedef', type: 'relation', config: { target } } }]);
    const host = await pageFor([[ali, 'full'], [bea, 'view']], 'Ev');
    const l = await link(ali, host, db);
    const filter = { property: pid(s, 'Hedef'), condition: 'contains', value: secret!.id };
    expect((await patchLink(ali, l.id, [{ op: 'update', id: l.views[0]!.id, patch: { filter } }])).status).toBe(200);
    const res = await getLink(bea, l.id, db);
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain(secret!.id);
    expect((JSON.parse(text).link as Link).views[0]!.filter).toEqual({ ...filter, value: { $hidden: 0 } });
    expect(((await json(await getLink(ali, l.id, db))).link as Link).views[0]!.filter).toEqual(filter);
  });

  it('purging the host deletes its linked views', async () => {
    const { id: db } = await newDb(ali, 'Temizlenen');
    const host = await insertPage({ title: 'Silinecek ev', createdBy: owner.id, teamspace: ts });
    await ownAcl(host, [[ali, 'full']]);
    const l = await link(ali, host, db);
    const keep = await link(ali, await pageFor([[ali, 'full']], 'Kalan ev'), db);
    expect((await send('DELETE', `/api/pages/${host}`, ali)).status).toBe(200);
    await purgeTrash(e.DB, Date.now() + 31 * 86_400_000);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM linked_views WHERE id = ?').bind(l.id).first<number>('n')).toBe(0);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM linked_views WHERE id = ?').bind(keep.id).first<number>('n')).toBe(1);
    // Purging the database takes the links that show it.
    expect((await send('DELETE', `/api/pages/${db}`, ali)).status).toBe(200);
    await purgeTrash(e.DB, Date.now() + 31 * 86_400_000);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM linked_views WHERE id = ?').bind(keep.id).first<number>('n')).toBe(0);
  });

  it('a linked view write sends {"t":"views","db","v"} and no link id', async () => {
    const { id: db } = await newDb(ali, 'Canlı bağ', [], [[bea, 'view']]);
    const host = await pageFor([[ali, 'full']], 'Ev');
    const l = await link(ali, host, db);
    await send('PATCH', `/api/databases/${db}/views`, ali, { ops: [{ op: 'add', view: { type: 'list', name: 'L' } }] });
    const vv = await e.DB.prepare('SELECT views_version FROM databases WHERE page_id = ?').bind(db).first<number>('views_version');
    const live = await connectLive(db, bea);
    try {
      expect((await patchLink(ali, l.id, [{ op: 'add', view: { type: 'list', name: 'Bağlı' } }])).status).toBe(200);
      await until(() => live.messages.length > 0, 3000, 'a views notice');
      expect(live.messages).toEqual([{ t: 'views', db, v: vv }]);
      expect(JSON.stringify(live.messages)).not.toContain(l.id);
    } finally {
      live.close();
    }
  });
});

describe('fix round 1 (review I4, M1, M5)', () => {
  it('a linked set is pruned on its next write after a schema change (no stale cache)', async () => {
    const { id: db, schema } = await newDb(ali, 'Şeması değişen', [{ name: 'Puan', type: 'number' }]);
    const puan = pid(schema, 'Puan');
    // The Workspace DO holds the database (a row written through it), as on a busy day.
    await rows(ali, db, [{ title: 'Bir', values: { [puan]: 5 } }]);
    const host = await pageFor([[ali, 'full']], 'Ev');
    const l = await link(ali, host, db);
    const filter = { and: [{ property: puan, condition: 'greater_than', value: 3 }, { property: 'title', condition: 'is_not_empty' }] };
    expect((await patchLink(ali, l.id, [{ op: 'update', id: l.views[0]!.id, patch: { filter, hidden: [puan] } }])).status).toBe(200);
    expect((await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: [{ op: 'delete', id: puan }] })).status).toBe(200);
    const res = await patchLink(ali, l.id, [{ op: 'update', id: l.views[0]!.id, patch: { name: 'Yeni ad' } }]);
    expect(res.status, await res.clone().text()).toBe(200);
    const [v] = ((await json(res)) as { views: FullView[] }).views;
    expect(v).toMatchObject({ name: 'Yeni ad', filter: { and: [{ property: 'title', condition: 'is_not_empty' }] }, hidden: [] });
  });

  it('a copied calendar view keeps a date formula as its date property', async () => {
    const { id: db } = await newDb(ali, 'Tarihli', [{ name: 'Tarih', type: 'date' }]);
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Gün', type: 'formula', config: { expression: 'prop("Tarih")' } } }]);
    const gun = pid(s, 'Gün');
    const [first] = await dbViews(db);
    expect((await send('PATCH', `/api/databases/${db}/views`, ali, { ops: [{ op: 'update', id: first!.id, patch: { calendar: { date_property: gun } } }] })).status).toBe(200);
    const made = await link(ali, await pageFor([[ali, 'full']], 'Ev'), db);
    expect(made.views[0]!.calendar.date_property).toBe(gun);
  });

  it('repeating POST linked-views on a host locked since answers the existing link', async () => {
    const { id: db } = await newDb(ali, 'Kilitlenen ev');
    const host = await pageFor([[ali, 'full']], 'Ev');
    const block = crypto.randomUUID();
    const made = await link(ali, host, db, { block });
    expect((await send('PATCH', `/api/pages/${host}`, ali, { locked: true })).status).toBe(200);
    const again = await create(ali, { host, block, database: db });
    expect(again.status).toBe(201);
    expect((await json(again)).link).toEqual(made);
    expect(await refusal(await create(ali, { host, block: crypto.randomUUID(), database: db }))).toEqual({ status: 409, code: 'page_locked' });
  });
});

describe('deleting linked views (Plan 5 Task 10, F15, P5-R77)', () => {
  const del = (who: Who, l: Link, at: { block?: string; host?: string } = {}) =>
    send('DELETE', `/api/linked-views/${l.id}?block=${encodeURIComponent(at.block ?? l.block)}&host=${at.host ?? l.host}`, who);
  const row = (id: string) => e.DB.prepare('SELECT deleted_at, views FROM linked_views WHERE id = ?').bind(id).first<{ deleted_at: number | null; views: string }>();
  const rename = (who: Who, l: Link, name: string) => patchLink(who, l.id, [{ op: 'update', id: l.views[0]!.id, patch: { name } }]);

  it('DELETE a linked view needs edit on the host; view → 403; the row is soft-deleted and hidden', async () => {
    const { id: db } = await newDb(ali, 'Silinecek', [], [[bea, 'view']]);
    const host = await pageFor([[ali, 'full'], [bea, 'view']], 'Ev');
    const made = await link(ali, host, db);
    expect(await refusal(await del(bea, made))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await del(can, made))).toEqual({ status: 404, code: 'page_not_found' });
    expect((await row(made.id))?.deleted_at).toBeNull();
    const res = await del(ali, made);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ ok: true });
    expect((await row(made.id))?.deleted_at).toBeGreaterThan(0);
    // Soft-deleted: not read, not changed, not queried, not deleted twice.
    expect(await refusal(await getLink(ali, made.id, db))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await rename(ali, made, 'X'))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await send('POST', `/api/databases/${db}/query`, ali, { link: made.id }))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await del(ali, made))).toEqual({ status: 404, code: 'page_not_found' });
  });

  it("DELETE with another block id or another host → 404 and the row is kept (a pasted copy never deletes the source's link)", async () => {
    const { id: db } = await newDb(ali, 'Kaynaklı');
    const source = await pageFor([[ali, 'full']], 'Kaynak');
    const other = await pageFor([[ali, 'full']], 'Kopya sayfası');
    const made = await link(ali, source, db);
    expect((await rename(ali, made, 'Kaynağın görünümü')).status).toBe(200);
    // The copy's block on the other page still names the source's link.
    expect(await refusal(await del(ali, made, { block: crypto.randomUUID(), host: other }))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await del(ali, made, { host: other }))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await del(ali, made, { block: crypto.randomUUID() }))).toEqual({ status: 404, code: 'page_not_found' });
    expect((await row(made.id))?.deleted_at).toBeNull();
    expect(((await json(await getLink(ali, made.id, db))).link as Link).views[0]!.name).toBe('Kaynağın görünümü');
  });

  it("the block coming back (undo, a cut pasted with its id) revives its own row with its settings", async () => {
    const { id: db } = await newDb(ali, 'Geri gelen');
    const host = await pageFor([[ali, 'full']], 'Ev');
    const made = await link(ali, host, db);
    expect((await rename(ali, made, 'Benim görünümüm')).status).toBe(200);
    expect((await del(ali, made)).status).toBe(200);
    const back = await create(ali, { host, block: made.block, database: db, copy_from: made.id });
    expect(back.status).toBe(201);
    const revived = (await json(back)).link as Link;
    expect(revived.id).toBe(made.id);
    expect(revived.views[0]!.name).toBe('Benim görünümüm');
    expect((await row(made.id))?.deleted_at).toBeNull();
    expect((await getLink(ali, made.id, db)).status).toBe(200);
  });

  it("a cut pasted under a new block id copies the soft-deleted link's settings", async () => {
    const { id: db } = await newDb(ali, 'Kesilen');
    const host = await pageFor([[ali, 'full']], 'Ev');
    const made = await link(ali, host, db);
    expect((await rename(ali, made, 'Kesilen görünüm')).status).toBe(200);
    expect((await del(ali, made)).status).toBe(200);
    const pasted = await link(ali, host, db, { copy_from: made.id });
    expect(pasted.id).not.toBe(made.id);
    expect(pasted.views[0]!.name).toBe('Kesilen görünüm');
  });

  it("DELETE logs one 'schema' change on the host", async () => {
    const { id: db } = await newDb(ali, 'Günlük');
    const host = await pageFor([[ali, 'full']], 'Ev');
    const made = await link(ali, host, db);
    const count = () => e.DB.prepare(`SELECT COUNT(*) AS n FROM changes WHERE page_id = ? AND kind = 'schema'`).bind(host).first<number>('n');
    const before = (await count()) ?? 0;
    expect((await del(ali, made)).status).toBe(200);
    expect(await count()).toBe(before + 1);
  });

  it('a locked host → 409 page_locked', async () => {
    const { id: db } = await newDb(ali, 'Kilit');
    const host = await pageFor([[ali, 'full']], 'Ev');
    const made = await link(ali, host, db);
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(host).run();
    expect(await refusal(await del(ali, made))).toEqual({ status: 409, code: 'page_locked' });
  });
});
