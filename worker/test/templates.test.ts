import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { readBlocks, TEMPLATE_ME, TEMPLATE_TODAY, writeBlocks, type Block, type Level } from '@ernation/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { dbHelpers, json, ops as dbOps, pid, query, refusal, rows as dbRows } from './db-helpers';
import { ok as mcpOk, refused as mcpRefused } from './mcp-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, aclInvariantViolations, type Who } from './helpers';
import type { PageRoom } from '../src/rooms/page-room';
import { connectRoom, roomRequest, until, type RoomClient } from './room-client';

// Database templates (Plan 6 Task 8, parity §2.15): a template is a row page of its database with
// `template = 1`. "Yeni" makes a row from the view's default (else the database's); every row
// consumer leaves templates out (F10); copies keep or clear the flag (F11); a use that copies
// sub-pages or files counts as a duplicate (F12); templates follow the database's sharing (F43);
// template writes need the web session (F26).

const e = env as unknown as Env;
const TZ = 'Europe/Istanbul';
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@sablon.test');
  ali = await newUser(owner, 'ali@sablon.test', 'member');
  bea = await newUser(owner, 'bea@sablon.test', 'member');
  can = await newUser(owner, 'can@sablon.test', 'member');
  ts = await createTeamspace(owner, 'Şablonlar', 'closed');
});
const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
// Every test starts with no duplicates made this hour (F12's counting is per person).
beforeEach(() => runInDurableObject(ws(), (_inst: Workspace, state) => void state.storage.sql.exec('DELETE FROM duplicate_log')));

const fixtures = dbHelpers(() => ({ owner, teamspace: ts, parentTitle: 'Üst' }));
const newDb = (title: string, properties: unknown[] = [], others: [Who, Level][] = [], parent?: string) =>
  fixtures.newDb(ali, title, properties, others, parent ? { parent, subpageBlock: false } : {});
const ops = (db: string, list: unknown[], who: Who = ali) => dbOps(who, db, list);
const rows = (db: string, list: unknown[], who: Who = ali) => dbRows<{ id: string; title: string; unique_id: string | null; values: Record<string, any> }>(who, db, list);
const pageRow = (id: string) => e.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first<any>();
const propsOf = async (id: string) => JSON.parse((await pageRow(id)).props ?? '{}') as Record<string, any>;

async function newTemplate(db: string, body: Record<string, unknown> = {}, who: Who = ali): Promise<string> {
  const res = await send('POST', `/api/databases/${db}/templates`, who, body);
  expect(res.status, await res.clone().text()).toBe(201);
  return (await json(res)).template.id as string;
}
async function setValues(tpl: string, values: Record<string, unknown>, who: Who = ali) {
  const res = await send('PATCH', `/api/pages/${tpl}/properties`, who, { values });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json(res)).row as { values: Record<string, any> };
}
const use = (db: string, body: Record<string, unknown> = {}, who: Who = ali) => send('POST', `/api/databases/${db}/rows/from-template`, who, { tz: TZ, ...body });
async function made(db: string, body: Record<string, unknown> = {}, who: Who = ali) {
  const res = await use(db, body, who);
  expect(res.status, await res.clone().text()).toBe(201);
  return (await json(res)).rows[0] as { id: string; title: string; unique_id: string | null; values: Record<string, any> };
}
async function setDefault(db: string, body: Record<string, unknown>, who: Who = ali) {
  const res = await send('PUT', `/api/databases/${db}/default-template`, who, body);
  expect(res.status, await res.clone().text()).toBe(200);
  return json(res);
}
async function body(page: string, markdown: string, who: Who = ali) {
  const res = await send('PUT', `/api/pages/${page}/content`, who, { mode: 'replace', markdown });
  expect(res.status, await res.clone().text()).toBe(200);
}
async function subPage(parent: string, title: string, who: Who = ali): Promise<string> {
  const res = await send('POST', '/api/pages', who, { parent: { kind: 'page', id: parent }, title, subpage_block: false });
  expect(res.status, await res.clone().text()).toBe(201);
  return (await json(res)).page.id as string;
}
const childrenOf = async (id: string) =>
  (await e.DB.prepare('SELECT id, title, kind, template FROM pages WHERE parent_id = ? AND trashed_at IS NULL ORDER BY position').bind(id).all<any>()).results;
const viewsOf = async (db: string) => (await json(await send('GET', `/api/databases/${db}`, ali))).database.views as { id: string; type: string }[];
const snapshotNow = () =>
  runInDurableObject(ws(), async (inst: Workspace, state) => {
    state.storage.sql.exec('UPDATE snapshot_due SET first_at = 0, last_at = 0');
    await inst.alarm();
  });
const SELECT = { name: 'Etiket', type: 'select', config: { options: [{ name: 'Kırmızı', color: 'red' }, { name: 'Mavi', color: 'blue' }] } };

describe('using a template', () => {
  it('"Yeni" with a default template creates a row with its values, its body blocks and its sub-page', async () => {
    const { id: db, schema } = await newDb('Görevler', [{ name: 'Puan', type: 'number' }, SELECT]);
    const tpl = await newTemplate(db, { title: 'Toplantı' });
    await setValues(tpl, { [pid(schema, 'Puan')]: 3, [pid(schema, 'Etiket')]: { name: 'Mavi' } });
    await body(tpl, '- [ ] Gündem\n- [ ] Kararlar');
    await subPage(tpl, 'Notlar');
    await setDefault(db, { template: tpl });
    const listed = await json(await send('GET', `/api/databases/${db}/templates`, ali));
    expect(listed).toEqual({ templates: [{ id: tpl, title: 'Toplantı', icon: null, position: expect.any(String) }], default_template: tpl });

    const row = await made(db);
    expect(row.title).toBe('Toplantı');
    expect(row.values[pid(schema, 'Puan')]).toBe(3);
    const stored = await pageRow(row.id);
    expect(stored.template).toBe(0);
    expect(stored.content_md).toContain('Gündem');
    expect((await childrenOf(row.id)).map((p) => [p.title, p.template])).toEqual([['Notlar', 0]]);
    // The template is as it was: one sub-page, its own body.
    expect((await childrenOf(tpl)).map((p) => p.title)).toEqual(['Notlar']);
    expect((await pageRow(tpl)).template).toBe(1);
  });

  it('a view default overrides the database default', async () => {
    const { id: db } = await newDb('Varsayılanlar');
    const a = await newTemplate(db, { title: 'Birinci' });
    const b = await newTemplate(db, { title: 'İkinci' });
    const [view] = await viewsOf(db);
    await setDefault(db, { template: a });
    const out = await setDefault(db, { template: b, view: view!.id });
    expect(out.views.find((v: { id: string }) => v.id === view!.id).default_template).toBe(b);
    expect((await made(db, { view: view!.id })).title).toBe('İkinci');
    expect((await made(db)).title).toBe('Birinci');
    // A named template wins over both.
    expect((await made(db, { view: view!.id, template: a })).title).toBe('Birinci');
  });

  it("template 'none' creates an empty row", async () => {
    const { id: db, schema } = await newDb('Boş', [{ name: 'Puan', type: 'number' }]);
    const tpl = await newTemplate(db, { title: 'Dolu' });
    await setValues(tpl, { [pid(schema, 'Puan')]: 9 });
    await setDefault(db, { template: tpl });
    const row = await made(db, { template: 'none' });
    expect(row.title).toBe('');
    expect(row.values).toEqual({});
    expect((await pageRow(row.id)).content_json).toBeNull();
  });

  it('trashing the default template makes "Yeni" create an empty row', async () => {
    const { id: db } = await newDb('Çöpe giden');
    const tpl = await newTemplate(db, { title: 'Eski şablon' });
    await setDefault(db, { template: tpl });
    expect((await made(db)).title).toBe('Eski şablon');
    expect((await send('DELETE', `/api/pages/${tpl}`, ali)).status).toBe(200);
    expect((await made(db)).title).toBe('');
    expect(await refusal(await use(db, { template: tpl }))).toEqual({ status: 404, code: 'template_not_found' });
    // Restored, it is the default again.
    expect((await send('POST', `/api/pages/${tpl}/restore`, ali, {})).status).toBe(200);
    expect((await made(db)).title).toBe('Eski şablon');
  });

  it('rows from templates take unique ids in order; the template takes none', async () => {
    const { id: db } = await newDb('Numaralı', [{ name: 'Kod', type: 'unique_id', config: { prefix: 'SBL' } }]);
    const [first] = await rows(db, [{ title: 'Önce' }]);
    const tpl = await newTemplate(db, { title: 'Şablon' });
    expect((await pageRow(tpl)).unique_num).toBeNull();
    const a = await made(db, { template: tpl });
    const b = await made(db, { template: tpl });
    expect([first!.unique_id, a.unique_id, b.unique_id]).toEqual(['SBL-1', 'SBL-2', 'SBL-3']);
  });

  it('writeTemplateValues keeps @me', async () => {
    const { id: db, schema } = await newDb('Sorumlular', [{ name: 'Sorumlu', type: 'people' }, { name: 'Tarih', type: 'date' }], [[bea, 'edit_content']]);
    const sorumlu = pid(schema, 'Sorumlu');
    const tarih = pid(schema, 'Tarih');
    const tpl = await newTemplate(db, { title: 'Bana' });
    const out = await setValues(tpl, { [sorumlu]: [TEMPLATE_ME], [tarih]: { start: TEMPLATE_TODAY, end: null, tz: null } });
    expect(out.values[sorumlu]).toEqual([TEMPLATE_ME]);
    expect((await propsOf(tpl))[sorumlu]).toEqual([TEMPLATE_ME]);
    // A token in a row's cell is refused.
    const [row] = await rows(db, [{ title: 'Satır' }]);
    expect(await refusal(await send('PATCH', `/api/pages/${row!.id}/properties`, ali, { values: { [sorumlu]: [TEMPLATE_ME] } }))).toMatchObject({ status: 400, code: 'invalid_property_value' });
    const mine = await made(db, { template: tpl }, bea);
    expect(mine.values[sorumlu]).toEqual([bea.id]);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    expect(mine.values[tarih]).toEqual({ start: today, end: null, tz: null });
  });

  it('the 101st template → template_limit', async () => {
    const { id: db } = await newDb('Çok şablon');
    // 100 templates written straight to D1 (the 0018 trigger stamps them, so the DO reads them in).
    const list = Array.from({ length: 100 }, (_, i) => ({ id: crypto.randomUUID(), pos: `a${String(i).padStart(3, '0')}` }));
    await e.DB.prepare(
      `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, template)
       SELECT j.value ->> '$.id', d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Ş', 's', '', j.value ->> '$.pos', ?2, 1, ?2, 1, 1
       FROM json_each(?1) j JOIN pages d ON d.id = ?3`,
    ).bind(JSON.stringify(list), ali.id, db).run();
    expect(await refusal(await send('POST', `/api/databases/${db}/templates`, ali, { title: 'Fazla' }))).toEqual({ status: 400, code: 'template_limit', params: { max: 100 } });
  });

  it('apply-template fills empty values and the body; a row with text → row_not_empty', async () => {
    const { id: db, schema } = await newDb('Uygulanan', [{ name: 'Puan', type: 'number' }, SELECT]);
    const [puan, etiket] = [pid(schema, 'Puan'), pid(schema, 'Etiket')];
    const tpl = await newTemplate(db, { title: 'Hazır' });
    await setValues(tpl, { [puan]: 4, [etiket]: { name: 'Mavi' } });
    await body(tpl, 'Şablonun gövdesi');
    const [empty, full] = await rows(db, [{ title: '', values: { [etiket]: { name: 'Kırmızı' } } }, { title: 'Dolu' }]);
    const red = (await propsOf(empty!.id))[etiket];
    const res = await send('POST', `/api/pages/${empty!.id}/apply-template`, ali, { template: tpl, tz: TZ });
    expect(res.status, await res.clone().text()).toBe(200);
    const after = await pageRow(empty!.id);
    expect(JSON.parse(after.props)).toEqual({ [puan]: 4, [etiket]: red });
    expect(after.title).toBe('Hazır');
    expect(after.content_md).toContain('Şablonun gövdesi');
    await body(full!.id, 'Zaten yazılmış');
    expect(await refusal(await send('POST', `/api/pages/${full!.id}/apply-template`, ali, { template: tpl, tz: TZ }))).toEqual({ status: 409, code: 'row_not_empty' });
  });

  it('a template image is copied and the new row\'s URL points under the new row', async () => {
    const { id: db } = await newDb('Görselli');
    const tpl = await newTemplate(db, { title: 'Resimli' });
    const up = await SELF.fetch(`${ORIGIN}/api/files?page=${tpl}&name=r.png`, { method: 'POST', headers: { cookie: ali.cookie, 'content-type': 'image/png' }, body: new Uint8Array([137, 80, 78, 71, 1, 2, 3]) });
    expect(up.status).toBe(201);
    const file = ((await up.json()) as { file: { id: string; url: string } }).file;
    const blocks = [{ id: 'b1', type: 'image', props: { url: file.url, caption: '', name: 'r.png', previewWidth: 512, showPreview: true, textAlignment: 'left', backgroundColor: 'default' }, content: undefined, children: [] }];
    expect((await send('PUT', `/api/pages/${tpl}/content`, ali, { mode: 'replace', blocks })).status).toBe(200);
    const row = await made(db, { template: tpl });
    const json_ = (await pageRow(row.id)).content_json as string;
    const m = /\/api\/files\/([0-9a-f-]{36})\/([0-9a-f-]{36})/.exec(json_);
    expect(m?.[1]).toBe(row.id);
    expect(m?.[2]).not.toBe(file.id);
    const copy = await e.DB.prepare('SELECT page_id FROM files WHERE id = ?').bind(m![2]).first<{ page_id: string }>();
    expect(copy?.page_id).toBe(row.id);
    const got = await SELF.fetch(`${ORIGIN}${m![0]}`, { headers: { cookie: ali.cookie } });
    expect(got.status).toBe(200);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71, 1, 2, 3]));
  });
});

describe('templates are no rows (F10)', () => {
  it('templates are not in query results, totals, calculations, groups, charts, calendar, forms, linked views or peek order', async () => {
    const { id: db, schema } = await newDb('Sorgulanan', [{ name: 'Puan', type: 'number' }, SELECT, { name: 'Gün', type: 'date' }]);
    const [puan, etiket, gun] = [pid(schema, 'Puan'), pid(schema, 'Etiket'), pid(schema, 'Gün')];
    const [r1, r2] = await rows(db, [
      { title: 'R1', values: { [puan]: 1, [etiket]: { name: 'Kırmızı' }, [gun]: { start: '2026-12-03', end: null, tz: null } } },
      { title: 'R2', values: { [puan]: 2 } },
    ]);
    const tpl = await newTemplate(db, { title: 'Şablon' });
    await setValues(tpl, { [puan]: 100, [etiket]: { name: 'Mavi' }, [gun]: { start: '2026-12-04', end: null, tz: null } });
    const all = await query(ali, db, { calculations: { [puan]: 'sum', title: 'count' } });
    expect(all.rows.map((r: { id: string }) => r.id)).toEqual([r1!.id, r2!.id]);
    expect(all.total).toBe(2);
    expect((all as any).calculations).toEqual({ [puan]: { t: 'number', v: 3 }, title: { t: 'number', v: 2 } });
    // Groups and their counts (a board, a chart's axis), per group and capped.
    const grouped = await query(ali, db, { group_by: { property: etiket }, per_group: 10 });
    expect(grouped.groups!.map((g) => g.count).reduce((a, b) => a + b, 0)).toBe(2);
    expect(grouped.groups!.some((g) => g.count > 0 && g.key === (schema.properties.find((p) => p.id === etiket)!.config as any).options[1].id)).toBe(false);
    const chart = await query(ali, db, { group_by: { property: etiket }, max_groups: 200 });
    expect(chart.groups!.reduce((n, g) => n + g.count, 0)).toBe(2);
    // A form view (review M8): its query lists no template, and a submission sees none (a relation answer is a row id).
    const form = (await json(await send('PATCH', `/api/databases/${db}/views`, ali, { ops: [{ op: 'add', view: { type: 'form', name: 'Form' } }] }))).views.at(-1).id as string;
    expect((await query(ali, db, { view_id: form })).total).toBe(2);
    expect((await send('POST', `/api/databases/${db}/forms/${form}/responses`, ali, { answers: { title: 'Formdan' } })).status).toBe(201);
    expect((await query(ali, db, { view_id: form })).rows.map((r: { id: string }) => r.id)).not.toContain(tpl);
    // A calendar's window.
    const cal = await query(ali, db, { range: { property: gun, from: '2026-12-01', to: '2026-12-31' } });
    expect(cal.rows.map((r: { id: string }) => r.id)).toEqual([r1!.id]);
    // By id (a peek's neighbours read rows by id) and rows/read: a template reads as unknown.
    expect((await query(ali, db, { ids: [tpl, r2!.id] })).rows.map((r: { id: string }) => r.id)).toEqual([r2!.id]);
    expect((await send('POST', `/api/databases/${db}/rows/read`, ali, { ids: [tpl] })).status).toBe(404);
    // A linked view of the database.
    const host = await insertPage({ title: 'Ev sahibi', createdBy: ali.id, parent: (await pageRow(db)).parent_id });
    const lres = await send('POST', '/api/linked-views', ali, { host, block: crypto.randomUUID(), database: db });
    expect(lres.status, await lres.clone().text()).toBe(201);
    const link = (await json(lres)).link as { id: string; views: { id: string }[] };
    const linked = await query(ali, db, { link: link.id, view_id: link.views[0]!.id });
    expect(linked.total).toBe(3);
    // Moves anchored on a template, and a template moved, are refused like unknown rows.
    expect((await send('POST', `/api/databases/${db}/rows/move`, ali, { moves: [{ id: r1!.id, after: tpl }] })).status).toBe(400);
    expect((await send('POST', `/api/databases/${db}/rows/move`, ali, { moves: [{ id: tpl, after: null }] })).status).toBe(404);
    // A row placed after a template, and a relation to one, are refused too.
    expect(await refusal(await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'x', after: tpl }] }))).toEqual({ status: 400, code: 'invalid_position' });
  });

  it("a template's relation to Projeler does not appear in the Projeler row's partner list; rows made from it do", async () => {
    const top = await fixtures.pageFor([[ali, 'full']]);
    const { id: proj } = await newDb('Projeler', [], [], top);
    const { id: db } = await newDb('İşler', [], [], top);
    const s = await ops(db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: proj }, two_way: true, partner_name: 'İşler' } }]);
    const proje = pid(s, 'Proje');
    const partner = (await json(await send('GET', `/api/databases/${proj}`, ali))).database.schema.properties.find((p: { name: string }) => p.name === 'İşler').id;
    const [p] = await rows(proj, [{ title: 'P' }]);
    const tpl = await newTemplate(db, { title: 'Projeli' });
    await setValues(tpl, { [proje]: [p!.id] });
    expect((await propsOf(tpl))[proje]).toEqual([p!.id]);
    expect((await propsOf(p!.id))[partner]).toBeUndefined();
    const r = await made(db, { template: tpl });
    expect(r.values[proje]).toEqual([p!.id]);
    expect((await propsOf(p!.id))[partner]).toEqual([r.id]);
    // A template is no relation target.
    const [other] = await rows(proj, [{ title: 'Q' }]);
    const back = await send('PATCH', `/api/pages/${other!.id}/properties`, ali, { values: { [partner]: [tpl] } });
    expect(await refusal(back)).toEqual({ status: 404, code: 'relation_target_not_found' });
  });

  it("the two-way switch-on fill skips a template's relation", async () => {
    const top = await fixtures.pageFor([[ali, 'full']]);
    const { id: proj } = await newDb('Projeler 9b', [], [], top);
    const { id: db } = await newDb('İşler 9b', [], [], top);
    const s = await ops(db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: proj } } }]);
    const proje = pid(s, 'Proje');
    const [p] = await rows(proj, [{ title: 'P' }]);
    const [r] = await rows(db, [{ title: 'Satır', values: { [proje]: [p!.id] } }]);
    const tpl = await newTemplate(db, { title: 'Şablon' });
    await setValues(tpl, { [proje]: [p!.id] });
    await ops(db, [{ op: 'update', id: proje, two_way: true, partner_name: 'İşler' }]);
    const partner = (await json(await send('GET', `/api/databases/${proj}`, ali))).database.schema.properties.find((x: { name: string }) => x.name === 'İşler').id;
    expect((await propsOf(p!.id))[partner]).toEqual([r!.id]);
  });

  it('a rollup and unique_id skip templates', async () => {
    const top = await fixtures.pageFor([[ali, 'full']]);
    const { id: proj } = await newDb('Projeler R', [], [], top);
    const { id: db } = await newDb('İşler R', [{ name: 'Puan', type: 'number' }], [], top);
    const s = await ops(db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: proj }, two_way: true, partner_name: 'İşler' } }]);
    const [proje, puan] = [pid(s, 'Proje'), pid(s, 'Puan')];
    const ps = await ops(proj, [{ op: 'add', property: { name: 'Toplam', type: 'rollup', config: { relation: pid((await json(await send('GET', `/api/databases/${proj}`, ali))).database.schema, 'İşler'), target: puan, function: 'sum' } } }]);
    const [p] = await rows(proj, [{ title: 'P' }]);
    await rows(db, [{ title: 'Bir', values: { [proje]: [p!.id], [puan]: 2 } }]);
    const tpl = await newTemplate(db, { title: 'Şablon' });
    await setValues(tpl, { [proje]: [p!.id], [puan]: 50 });
    const total = async () => (await query(ali, proj)).rows[0].values[pid(ps, 'Toplam')];
    expect(await total()).toEqual({ t: 'number', v: 2 });
    await made(db, { template: tpl });
    expect(await total()).toEqual({ t: 'number', v: 52 });
    // A unique id switched on numbers the rows only.
    await ops(db, [{ op: 'add', property: { name: 'No', type: 'unique_id', config: { prefix: null } } }]);
    const nums = (await e.DB.prepare(`SELECT unique_num, template FROM pages WHERE parent_id = ? AND kind = 'row' ORDER BY unique_num`).bind(db).all<{ unique_num: number | null; template: number }>()).results;
    expect(nums).toEqual([{ unique_num: null, template: 1 }, { unique_num: 1, template: 0 }, { unique_num: 2, template: 0 }]);
    expect((await made(db, { template: 'none' })).unique_id).toBe('3');
  });

  it('MCP query and fetch never list a template', async () => {
    const { id: db } = await newDb('MCP şablon');
    await rows(db, [{ title: 'Görünen satır' }]);
    const tpl = await newTemplate(db, { title: 'MCP şablonu' });
    const token = await mintToken(ali);
    const q = await mcpOk(token, 'query', { database: db });
    expect(q.rows.map((r: { title: string }) => r.title)).toEqual(['Görünen satır']);
    expect(q.total).toBe(1);
    expect(await mcpRefused(token, 'fetch', { id: tpl })).toBe('page_not_found');
    const fetched = await mcpOk(token, 'fetch', { id: db });
    expect(JSON.stringify(fetched)).not.toContain(tpl);
  });

  it('search never returns a template', async () => {
    const { id: db } = await newDb('Aranan');
    await rows(db, [{ title: 'Zümrüt satırı' }]);
    await newTemplate(db, { title: 'Zümrüt şablonu' });
    const token = await mintToken(ali);
    const r = await mcpOk(token, 'search', { query: 'zümrüt' });
    expect(r.results.map((x: { title: string }) => x.title)).toEqual(['Zümrüt satırı']);
  });
});

describe('schema operations reach templates (F10)', () => {
  it('deleting an option strips it from a template', async () => {
    const { id: db, schema } = await newDb('Seçenekler', [SELECT]);
    const etiket = pid(schema, 'Etiket');
    const tpl = await newTemplate(db);
    await setValues(tpl, { [etiket]: { name: 'Mavi' } });
    const options = (schema.properties.find((p) => p.id === etiket)!.config as { options: { id: string; name: string; color: string }[] }).options;
    await ops(db, [{ op: 'update', id: etiket, config: { options: options.filter((o) => o.name !== 'Mavi') } }]);
    expect((await propsOf(tpl))[etiket]).toBeUndefined();
  });

  it("change_type converts a template's value like a row's", async () => {
    const { id: db, schema } = await newDb('Türler', [SELECT]);
    const etiket = pid(schema, 'Etiket');
    const tpl = await newTemplate(db);
    await setValues(tpl, { [etiket]: { name: 'Mavi' } });
    const [row] = await rows(db, [{ title: 'r', values: { [etiket]: { name: 'Mavi' } } }]);
    const out = await ops(db, [{ op: 'change_type', id: etiket, type: 'multi_select' }]);
    const blue = (out.properties.find((p) => p.id === etiket)!.config as { options: { id: string; name: string }[] }).options.find((o) => o.name === 'Mavi')!.id;
    expect((await propsOf(row!.id))[etiket]).toEqual([blue]);
    expect((await propsOf(tpl))[etiket]).toEqual([blue]);
  });

  it('deleting a property removes it from a template', async () => {
    const { id: db, schema } = await newDb('Silinen', [{ name: 'Puan', type: 'number' }]);
    const puan = pid(schema, 'Puan');
    const tpl = await newTemplate(db);
    await setValues(tpl, { [puan]: 7 });
    await ops(db, [{ op: 'delete', id: puan }]);
    // As on a row: the property's value is read nowhere, and a row made from the template does not carry it.
    const read = await json(await send('GET', `/api/pages/${tpl}/properties`, ali));
    expect(read.row.values).toEqual({});
    const row = await made(db, { template: tpl });
    expect(await propsOf(row.id)).toEqual({});
  });

  it("a rename keeps the template's value", async () => {
    const { id: db, schema } = await newDb('Yeniden adlandırılan', [{ name: 'Puan', type: 'number' }]);
    const puan = pid(schema, 'Puan');
    const tpl = await newTemplate(db);
    await setValues(tpl, { [puan]: 7 });
    await ops(db, [{ op: 'update', id: puan, name: 'Skor' }]);
    expect((await propsOf(tpl))[puan]).toBe(7);
  });
});

describe('versions (F10)', () => {
  it('a version snapshot holds no template', async () => {
    const { id: db } = await newDb('Sürümlü');
    await rows(db, [{ title: 'Satır' }]);
    await newTemplate(db, { title: 'Şablon' });
    await snapshotNow();
    const vs = (await json(await send('GET', `/api/pages/${db}/history`, ali))).versions as { id: string }[];
    const preview = await json(await send('GET', `/api/pages/${db}/history/${vs[0]!.id}`, ali));
    expect(preview.rows.map((r: { title: string }) => r.title)).toEqual(['Satır']);
    expect(preview.row_count).toBe(1);
  });

  it('a version restore never touches a template', async () => {
    const { id: db } = await newDb('Geri yüklenen');
    const before = await newTemplate(db, { title: 'Önceki şablon' });
    await rows(db, [{ title: 'Satır' }]);
    await snapshotNow();
    const [v] = (await json(await send('GET', `/api/pages/${db}/history`, ali))).versions as { id: string }[];
    const after = await newTemplate(db, { title: 'Sonraki şablon' });
    await rows(db, [{ title: 'Sonraki satır' }]);
    const res = await send('POST', `/api/pages/${db}/history/${v!.id}/restore`, ali, {});
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await json(res)).trashed).toBe(1);
    for (const t of [before, after]) expect(await pageRow(t)).toMatchObject({ trashed_at: null, template: 1 });
  });
});

describe('copies (F11)', () => {
  it('a database duplicate copies its templates as templates; duplicateRow of a row made from a template writes template = 0; copyPagesSql keeps template for a database duplicate', async () => {
    const { id: db } = await newDb('Çoğaltılan');
    const tpl = await newTemplate(db, { title: 'Şablon' });
    await setDefault(db, { template: tpl });
    const [view] = await viewsOf(db);
    await setDefault(db, { template: tpl, view: view!.id });
    const res = await send('POST', `/api/databases/${db}/duplicate`, ali, {});
    expect(res.status, await res.clone().text()).toBe(201);
    const copy = (await json(res)).page.id as string;
    const copied = (await childrenOf(copy)).filter((p) => p.kind === 'row');
    expect(copied.map((p) => [p.title, p.template])).toEqual([['Şablon', 1]]);
    // Its defaults name the copy's template, not the original's.
    const d = await e.DB.prepare('SELECT default_template, views FROM databases WHERE page_id = ?').bind(copy).first<{ default_template: string; views: string }>();
    expect(d!.default_template).toBe(copied[0].id);
    expect(JSON.parse(d!.views)[0].default_template).toBe(copied[0].id);
    expect((await made(copy)).title).toBe('Şablon');
    // A row made from a template, duplicated, is a row.
    const row = await made(db);
    const dup = await send('POST', `/api/databases/${db}/rows/${row.id}/duplicate`, ali, {});
    expect(dup.status).toBe(201);
    expect((await pageRow((await json(dup)).page.id)).template).toBe(0);
    // A template is not duplicated as a row.
    expect((await send('POST', `/api/databases/${db}/rows/${tpl}/duplicate`, ali, {})).status).toBe(404);
  });

  it('POST templates {from} duplicates a template with its body and sub-page', async () => {
    const { id: db, schema } = await newDb('Kopyalanan şablon', [{ name: 'Puan', type: 'number' }]);
    const tpl = await newTemplate(db, { title: 'Asıl' });
    await setValues(tpl, { [pid(schema, 'Puan')]: 8 });
    await body(tpl, 'Asıl gövde');
    await subPage(tpl, 'Alt');
    const copy = await newTemplate(db, { from: tpl });
    const r = await pageRow(copy);
    expect([r.title, r.template, JSON.parse(r.props)]).toEqual(['Asıl', 1, { [pid(schema, 'Puan')]: 8 }]);
    expect(r.content_md).toContain('Asıl gövde');
    expect((await childrenOf(copy)).map((p) => p.title)).toEqual(['Alt']);
  });
});

describe('budgets (F12)', () => {
  const logged = () => runInDurableObject(ws(), (_i: Workspace, state) => state.storage.sql.exec<{ rows: number }>('SELECT rows FROM duplicate_log').toArray());

  it('a template with body only: 15 uses in an hour never hit duplicate_limited', async () => {
    const { id: db } = await newDb('Hafif');
    const tpl = await newTemplate(db, { title: 'Gövdeli' });
    await body(tpl, 'Yalnız gövde');
    for (let i = 0; i < 15; i++) await made(db, { template: tpl });
    expect(await logged()).toEqual([]);
  });

  it('a template with a sub-page counts one duplicate per use and its rows go to the hourly rows budget', async () => {
    const { id: db } = await newDb('Ağır');
    const tpl = await newTemplate(db, { title: 'Alt sayfalı' });
    await subPage(tpl, 'Alt');
    await made(db, { template: tpl });
    await made(db, { template: tpl });
    const log = await logged();
    expect(log).toHaveLength(2);
    expect(log.every((l) => l.rows > 0)).toBe(true);
    await runInDurableObject(ws(), (_i: Workspace, state) => {
      const now = Date.now();
      for (let i = 0; i < 8; i++) state.storage.sql.exec('INSERT INTO duplicate_log (actor, at, rows) VALUES (?, ?, 1)', ali.id, now);
    });
    expect(await refusal(await use(db, { template: tpl }))).toMatchObject({ status: 429, code: 'duplicate_limited' });
    // A plain use stays open.
    expect((await use(db, { template: 'none' })).status).toBe(201);
  });

  it('the 51st sub-page under a template → template_too_large {max: 50}', async () => {
    const { id: db } = await newDb('Kalabalık');
    const tpl = await newTemplate(db, { title: 'Dolu' });
    for (let i = 0; i < 50; i++) await insertPage({ title: `Alt ${i}`, createdBy: ali.id, parent: tpl });
    expect(await refusal(await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: tpl }, title: 'Fazla', subpage_block: false }))).toEqual({
      status: 413, code: 'template_too_large', params: { max: 50 },
    });
    // Below a sub-page too, and moving a page in.
    const first = (await childrenOf(tpl))[0].id as string;
    expect((await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: first }, title: 'Fazla', subpage_block: false })).status).toBe(413);
    const outside = await insertPage({ title: 'Dışarıdaki', createdBy: ali.id, parent: (await pageRow(db)).parent_id });
    expect(await refusal(await send('POST', `/api/pages/${outside}/move`, ali, { parent: { kind: 'page', id: tpl } }))).toMatchObject({ status: 413, code: 'template_too_large' });
    // A page trashed out of it comes back only while there is room.
    expect((await send('DELETE', `/api/pages/${first}`, ali)).status).toBe(200);
    await insertPage({ title: 'Yerine', createdBy: ali.id, parent: tpl });
    expect(await refusal(await send('POST', `/api/pages/${first}/restore`, ali, {}))).toMatchObject({ status: 413, code: 'template_too_large' });
  });

  it('rows read and written per from-template, with and without a sub-page (spec §12)', async () => {
    const { id: db, schema } = await newDb('Ölçülen', [{ name: 'Puan', type: 'number' }]);
    const light = await newTemplate(db, { title: 'Hafif' });
    await setValues(light, { [pid(schema, 'Puan')]: 1 });
    await body(light, 'Gövde');
    const heavy = await newTemplate(db, { title: 'Ağır' });
    await subPage(heavy, 'Alt');
    await rows(db, Array.from({ length: 20 }, (_, i) => ({ title: `Satır ${i}` })));
    await made(db, { template: light });
    const measure = (template: string) =>
      runInDurableObject(ws(), async (inst: Workspace) => {
        const holder = inst as unknown as { env: Env };
        const real = holder.env;
        const counted = countingDb(real.DB);
        holder.env = { ...real, DB: counted.db };
        try {
          const r = await inst.createFromTemplate({ id: ali.id, role: ali.role }, db, { template, tz: TZ });
          return { ok: r.ok, calls: counted.calls(), read: counted.rowsRead(), written: counted.rowsWritten() };
        } finally {
          holder.env = real;
        }
      });
    const l = await measure(light);
    const h = await measure(heavy);
    // Measured (spec §12): a body-only use is 5 D1 calls (the database's read, the template's flags,
    // the body's read for its new block ids (P7-R93), createRows' read and write, the body in it), 57 rows read and 11 written (the row with its FTS and index
    // entries, the database's version, the change row); one sub-page adds two calls (its read, each
    // page's rank where the walk reaches it; the linked views and inline databases of what is
    // copied, P6-R65 I5), 91 read and 21 written (the sub-page and its change row).
    expect([l.ok, l.calls, h.ok, h.calls]).toEqual([true, 5, true, 6]);
    // Plan 5b Task 1 (0036): the new row's insert gate reads 1 more (measured 69 → 70, 99 → 100).
    expect(l.read).toBeLessThanOrEqual(71);
    expect(l.written).toBeLessThanOrEqual(15);
    expect(h.read).toBeLessThanOrEqual(115);
    expect(h.written).toBeLessThanOrEqual(25);
  });
});

describe('sharing, rights and sessions', () => {
  it('setDefaultTemplate for a view sends a partial update op and leaves a filter with a {"$hidden": n} placeholder unchanged', async () => {
    const top = await fixtures.pageFor([[ali, 'full'], [can, 'edit']]);
    const { id: proj } = await newDb('Projeler F43', [], [], top);
    const { id: db } = await newDb('İşler F43', [], [], top);
    const s = await ops(db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: proj } } }]);
    const hidden = await insertPage({ title: 'Ali’nin gizlisi', createdBy: ali.id, privateOf: ali.id });
    const [view] = await viewsOf(db);
    const filter = { property: pid(s, 'Proje'), condition: 'contains', value: hidden };
    expect((await send('PATCH', `/api/databases/${db}/views`, ali, { ops: [{ op: 'update', id: view!.id, patch: { filter } }] })).status).toBe(200);
    const tpl = await newTemplate(db, { title: 'Şablon' });
    // can (edit) sees the filter masked; setting the view's default writes only that field.
    const shown = (await json(await send('GET', `/api/databases/${db}`, can))).database.views[0].filter;
    expect(shown.value).toEqual({ $hidden: expect.any(Number) });
    await setDefault(db, { template: tpl, view: view!.id }, can);
    const stored = JSON.parse((await e.DB.prepare('SELECT views FROM databases WHERE page_id = ?').bind(db).first<string>('views'))!)[0];
    expect(stored.filter).toEqual(filter);
    expect(stored.default_template).toBe(tpl);
  });

  it('sharing a template page → template_not_shareable', async () => {
    const { id: db } = await newDb('Paylaşılan');
    const tpl = await newTemplate(db);
    expect(await refusal(await send('PUT', `/api/pages/${tpl}/share`, ali, { principal: `u:${bea.id}`, level: 'view' }))).toEqual({ status: 409, code: 'template_not_shareable' });
  });

  it("a token caller's template write → account_session_required on the session-only routes; a template named by id is not found (P7-R68)", async () => {
    const { id: db } = await newDb('Anahtarlı');
    const tpl = await newTemplate(db);
    const token = await mintToken(ali);
    const auth = { authorization: `Bearer ${token}` };
    const refused = { status: 403, code: 'account_session_required' };
    expect(await refusal(await send('POST', `/api/databases/${db}/templates`, null, {}, auth))).toEqual(refused);
    expect(await refusal(await send('PUT', `/api/databases/${db}/default-template`, null, { template: tpl }, auth))).toEqual(refused);
    expect(await refusal(await send('POST', `/api/databases/${db}/rows/from-template`, null, { tz: TZ }, auth))).toEqual(refused);
    expect(await refusal(await send('PATCH', `/api/pages/${tpl}/properties`, null, { values: { title: 'Ajan' } }, auth))).toEqual({ status: 404, code: 'page_not_found' });
    const [row] = await rows(db, [{ title: '' }]);
    expect(await refusal(await send('POST', `/api/pages/${row!.id}/apply-template`, null, { template: tpl, tz: TZ }, auth))).toEqual(refused);
    // Reads stay open.
    expect((await send('GET', `/api/databases/${db}/templates`, null, undefined, auth)).status).toBe(200);
  });

  it('edit_content uses templates but cannot create or edit them (403)', async () => {
    const { id: db } = await newDb('Haklar', [], [[bea, 'edit_content']]);
    const tpl = await newTemplate(db, { title: 'Ortak' });
    const forbidden = { status: 403, code: 'forbidden' };
    expect(await refusal(await send('POST', `/api/databases/${db}/templates`, bea, {}))).toEqual(forbidden);
    expect(await refusal(await send('POST', `/api/databases/${db}/templates`, bea, { from: tpl }))).toEqual(forbidden);
    expect(await refusal(await send('PATCH', `/api/pages/${tpl}/properties`, bea, { values: { title: 'Değişti' } }))).toEqual(forbidden);
    expect(await refusal(await send('PUT', `/api/databases/${db}/default-template`, bea, { template: tpl }))).toEqual(forbidden);
    expect((await send('DELETE', `/api/pages/${tpl}`, bea)).status).toBe(403);
    expect((await json(await send('GET', `/api/databases/${db}/templates`, bea))).templates).toHaveLength(1);
    expect((await made(db, { template: tpl }, bea)).title).toBe('Ortak');
  });

  it('createFromTemplate with Sorumlu = the member notifies the member (assigned); Sorumlu = @me notifies nobody (the actor); writeTemplateValues notifies nobody', async () => {
    const { id: db, schema } = await newDb('Atamalı şablon', [{ name: 'Sorumlu', type: 'people' }], [[bea, 'edit_content']]);
    const sorumlu = pid(schema, 'Sorumlu');
    const assigned = async (who: Who) =>
      (await e.DB.prepare(`SELECT page_id, actor_id, property_id, snippet FROM notifications WHERE user_id = ?1 AND kind = 'assigned' ORDER BY created_at`).bind(who.id).all<any>()).results;
    const beaBefore = (await assigned(bea)).length;
    const aliBefore = (await assigned(ali)).length;
    const tpl = await newTemplate(db, { title: 'Bea için' });
    // Writing the template's own values (writeTemplateValues) notifies nobody.
    await setValues(tpl, { [sorumlu]: [bea.id] });
    expect(await assigned(bea)).toHaveLength(beaBefore);
    const row = await made(db, { template: tpl });
    const mine = (await assigned(bea)).slice(beaBefore);
    expect(mine).toEqual([{ page_id: row.id, actor_id: ali.id, property_id: sorumlu, snippet: 'Bea için' }]);
    // "Ben" (@me) resolves to the person who uses the template: the actor, never notified.
    const me = await newTemplate(db, { title: 'Benim' });
    await setValues(me, { [sorumlu]: [TEMPLATE_ME] });
    const own = await made(db, { template: me });
    expect(own.values[sorumlu]).toEqual([ali.id]);
    expect(await assigned(ali)).toHaveLength(aliBefore);
  });
});

describe('applyTemplate notifies like createFromTemplate (P6-R72 I1)', () => {
  it('applying a template to an empty row tells the member it assigns; @me and a notify-none property tell nobody; its body mentions notify nobody', async () => {
    const { id: db, schema } = await newDb('Uygulanan şablon', [{ name: 'Sorumlu', type: 'people' }, { name: 'Gözlemci', type: 'people' }], [[bea, 'edit_content'], [can, 'view']]);
    const sorumlu = pid(schema, 'Sorumlu');
    const gozlemci = pid(schema, 'Gözlemci');
    expect((await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: [{ op: 'update', id: gozlemci, config: { notify: 'none' } }] })).status).toBe(200);
    const tpl = await newTemplate(db, { title: 'Atayan' });
    await setValues(tpl, { [sorumlu]: [bea.id, TEMPLATE_ME], [gozlemci]: [can.id] });
    await body(tpl, `Hazırlayan <mention-user id="${can.id}">Can</mention-user>`);
    const [row] = await rows(db, [{ title: '' }]);
    const notices = (page: string) => e.DB.prepare('SELECT user_id, kind, actor_id, property_id FROM notifications WHERE page_id = ?1 ORDER BY user_id').bind(page).all<any>().then((r) => r.results);
    const res = await send('POST', `/api/pages/${row!.id}/apply-template`, ali, { template: tpl, tz: TZ });
    expect(res.status, await res.clone().text()).toBe(200);
    expect([...(await json(res)).row.values[sorumlu]].sort()).toEqual([bea.id, ali.id].sort());
    // Bea (assigned); not Ali (@me, the actor), not Can (Gözlemci notifies none; the body's mention is template content).
    expect(await notices(row!.id)).toEqual([{ user_id: bea.id, kind: 'assigned', actor_id: ali.id, property_id: sorumlu }]);
  });
});

describe('fix round 1 (P6-R65)', () => {
  const roomText = (pageId: string) =>
    runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(pageId)), (inst: PageRoom) => JSON.stringify(readBlocks(inst.document)));
  const typeIn = (c: RoomClient, text: string) => {
    const p: Block = { id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] };
    writeBlocks(c.doc, [p], 'append');
  };

  it("I1: a template's body needs edit and the web session: an edit_content member's room is read-only, a token is refused", async () => {
    const { id: db } = await newDb('Gövde hakları', [], [[bea, 'edit_content'], [can, 'edit']]);
    const tpl = await newTemplate(db, { title: 'Korunan' });
    // edit_content: the room takes nothing from them; edit does.
    const b = await connectRoom(tpl, { cookie: bea.cookie });
    await b.synced;
    typeIn(b, 'Üyenin satırı');
    await b.roundTrip();
    const c = await connectRoom(tpl, { cookie: can.cookie });
    await c.synced;
    typeIn(c, 'Düzenleyicinin satırı');
    await until(async () => (await roomText(tpl)).includes('Düzenleyicinin satırı'), 3000, 'the edit write');
    expect(await roomText(tpl)).not.toContain('Üyenin satırı');
    b.close();
    c.close();
    // For an access token, even with edit, the template does not exist (P7-R68): no room, no REST content write.
    const token = await mintToken(ali);
    expect((await roomRequest(tpl, { token })).status).toBe(403); // no token opens a room (P7-R113)
    expect(await roomText(tpl)).not.toContain('Anahtarın satırı');
    const auth = { authorization: `Bearer ${token}` };
    expect(await refusal(await send('PUT', `/api/pages/${tpl}/content`, null, { mode: 'replace', markdown: 'ajan' }, auth))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await send('PUT', `/api/pages/${tpl}/content`, bea, { mode: 'replace', markdown: 'üye' }))).toEqual({ status: 403, code: 'forbidden' });
    // Its title, trash and restore follow the same rule (review M4).
    expect(await refusal(await send('PATCH', `/api/pages/${tpl}`, null, { title: 'Ajanın adı' }, auth))).toEqual({ status: 404, code: 'page_not_found' });
    expect((await pageRow(tpl)).title).toBe('Korunan');
    expect(await refusal(await send('DELETE', `/api/pages/${tpl}`, null, undefined, auth))).toEqual({ status: 404, code: 'page_not_found' });
    // An ordinary row of the same database stays edit_content's.
    const [row] = await rows(db, [{ title: 'Sıradan' }]);
    expect((await send('PUT', `/api/pages/${row!.id}/content`, bea, { mode: 'replace', markdown: 'üye yazdı' })).status).toBe(200);
  });

  it("I2: a template a type change left stale never writes its old value into a row", async () => {
    const { id: db, schema } = await newDb('Bayat şablon', [SELECT, { name: 'Puan', type: 'number' }]);
    const [etiket, puan] = [pid(schema, 'Etiket'), pid(schema, 'Puan')];
    const tpl = await newTemplate(db, { title: 'Eski' });
    await setValues(tpl, { [etiket]: { name: 'Mavi' }, [puan]: 5 });
    // A restore can leave the template's value of another type; written straight to D1 here.
    const stale = { [etiket]: 'yok-boyle-secenek', [puan]: 'beş' };
    await e.DB.prepare('UPDATE pages SET props = ?2 WHERE id = ?1').bind(tpl, JSON.stringify(stale)).run();
    await runInDurableObject(ws(), (inst: Workspace) => void inst.cache.evict(db));
    const row = await made(db, { template: tpl });
    expect(await propsOf(row.id)).toEqual({});
    // A change_type too: number → text converts the template like a row, and a row from it gets text.
    await setValues(tpl, { [puan]: 7 });
    await ops(db, [{ op: 'change_type', id: puan, type: 'rich_text' }]);
    const after = await made(db, { template: tpl });
    expect(after.values[puan]).toEqual([{ type: 'text', text: '7', styles: {} }]);
    // apply-template takes only values the schema takes too.
    await e.DB.prepare('UPDATE pages SET props = ?2 WHERE id = ?1').bind(tpl, JSON.stringify({ [etiket]: 'yok-boyle-secenek' })).run();
    await runInDurableObject(ws(), (inst: Workspace) => void inst.cache.evict(db));
    const [empty] = await rows(db, [{ title: '' }]);
    expect((await send('POST', `/api/pages/${empty!.id}/apply-template`, ali, { template: tpl, tz: TZ })).status).toBe(200);
    expect((await propsOf(empty!.id))[etiket]).toBeUndefined();
  });

  it('I3: writeTemplateValues adds no option to a locked database', async () => {
    const { id: db, schema } = await newDb('Kilitli şablonlar', [SELECT]);
    const etiket = pid(schema, 'Etiket');
    const tpl = await newTemplate(db, { title: 'Kilitli' });
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: true })).status).toBe(200);
    expect(await refusal(await send('PATCH', `/api/pages/${tpl}/properties`, ali, { values: { [etiket]: { name: 'Yepyeni' } } }))).toEqual({ status: 409, code: 'page_locked' });
    const s = (await json(await send('GET', `/api/databases/${db}`, ali))).database.schema;
    expect(s.properties.find((p: { id: string }) => p.id === etiket).config.options.map((o: { name: string }) => o.name)).toEqual(['Kırmızı', 'Mavi']);
    // An existing option is still written.
    expect((await send('PATCH', `/api/pages/${tpl}/properties`, ali, { values: { [etiket]: { name: 'Mavi' } } })).status).toBe(200);
    // And a locked database takes no new template (review M4).
    expect(await refusal(await send('POST', `/api/databases/${db}/templates`, ali, {}))).toEqual({ status: 409, code: 'page_locked' });
  });

  it('I4: apply-template needs the template to be visible: a hidden one answers as a missing one', async () => {
    const { id: db } = await newDb('Gizli şablonlar');
    const tpl = await newTemplate(db, { title: 'Gizli' });
    await body(tpl, 'Gizli gövde');
    // bea gets one row of the database on its own, edit_content, and nothing of the database.
    const [row] = await rows(db, [{ title: '' }]);
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(row!.id),
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${row!.id}`, `u:${bea.id}`, 'edit_content'),
    ]);
    await runInDurableObject(ws(), (inst: Workspace) => void inst.cache.evict(db));
    const hidden = await refusal(await send('POST', `/api/pages/${row!.id}/apply-template`, bea, { template: tpl, tz: TZ }));
    const missing = await refusal(await send('POST', `/api/pages/${row!.id}/apply-template`, bea, { template: crypto.randomUUID(), tz: TZ }));
    expect(hidden).toEqual({ status: 404, code: 'template_not_found' });
    expect(missing).toEqual(hidden);
    expect((await pageRow(row!.id)).content_md ?? '').not.toContain('Gizli gövde');
  });

  async function inlineDb(parent: string, title: string) {
    const res = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: parent }, title, inline: true, properties: [{ name: 'Adet', type: 'number' }], subpage_block: false });
    expect(res.status, await res.clone().text()).toBe(201);
    const out = await json(res);
    return { id: out.page.id as string, adet: pid(out.database.schema, 'Adet') };
  }

  it("I5: a template's inline database is copied with its databases row, views and rows", async () => {
    const { id: db } = await newDb('Satır içi şablon');
    const tpl = await newTemplate(db, { title: 'Toplantı notu' });
    const inner = await inlineDb(tpl, 'Aksiyonlar');
    await rows(inner.id, [{ title: 'İlk aksiyon', values: { [inner.adet]: 2 } }]);
    const row = await made(db, { template: tpl });
    const copies = (await childrenOf(row.id)).filter((p) => p.kind === 'database');
    expect(copies).toHaveLength(1);
    const copy = copies[0].id as string;
    expect(copy).not.toBe(inner.id);
    const read = await json(await send('GET', `/api/databases/${copy}`, ali));
    expect(read.database.views.length).toBeGreaterThan(0);
    expect(read.database.inline).toBe(true);
    const q = await query(ali, copy);
    expect(q.rows.map((r: { title: string; values: Record<string, unknown> }) => [r.title, r.values[inner.adet]])).toEqual([['İlk aksiyon', 2]]);
    // The original's rows are untouched, and the copy takes new rows.
    expect((await query(ali, inner.id)).total).toBe(1);
    expect((await rows(copy, [{ title: 'Yeni aksiyon' }])).length).toBe(1);
  });

  it('I5: a row duplicate copies its inline database with its databases row', async () => {
    const { id: db } = await newDb('Satır içi çoğaltma');
    const [row] = await rows(db, [{ title: 'Asıl satır' }]);
    const inner = await inlineDb(row!.id, 'Alt tablo');
    await rows(inner.id, [{ title: 'Alt satır', values: { [inner.adet]: 9 } }]);
    const res = await send('POST', `/api/databases/${db}/rows/${row!.id}/duplicate`, ali, {});
    expect(res.status, await res.clone().text()).toBe(201);
    const dup = (await json(res)).page.id as string;
    const copies = (await childrenOf(dup)).filter((p) => p.kind === 'database');
    expect(copies).toHaveLength(1);
    const q = await query(ali, copies[0].id);
    expect(q.rows.map((r: { title: string; values: Record<string, unknown> }) => [r.title, r.values[inner.adet]])).toEqual([['Alt satır', 9]]);
  });

  it('M1: a type change drops a template\'s tokens instead of turning them into text or options', async () => {
    const { id: db, schema } = await newDb('Belirteç dönüşümü', [{ name: 'Sorumlu', type: 'people' }, { name: 'Tarih', type: 'date' }]);
    const [sorumlu, tarih] = [pid(schema, 'Sorumlu'), pid(schema, 'Tarih')];
    const tpl = await newTemplate(db);
    await setValues(tpl, { [sorumlu]: [TEMPLATE_ME, ali.id], [tarih]: { start: TEMPLATE_TODAY, end: null, tz: null } });
    await ops(db, [{ op: 'change_type', id: tarih, type: 'rich_text' }, { op: 'change_type', id: sorumlu, type: 'rich_text' }]);
    const props = await propsOf(tpl);
    expect(props[tarih]).toBeUndefined();
    expect(JSON.stringify(props[sorumlu] ?? '')).not.toContain('@me');
    // Into options: no option named after a token.
    const tpl2 = await newTemplate(db);
    const s2 = await ops(db, [{ op: 'add', property: { name: 'Gün', type: 'date' } }]);
    await setValues(tpl2, { [pid(s2, 'Gün')]: { start: TEMPLATE_TODAY, end: null, tz: null } });
    const out = await ops(db, [{ op: 'change_type', id: pid(s2, 'Gün'), type: 'select' }]);
    expect((out.properties.find((p) => p.id === pid(s2, 'Gün'))!.config as { options: { name: string }[] }).options.map((o) => o.name)).toEqual([]);
  });

  it('M7: an image-cover template is no duplicate per use', async () => {
    const { id: db } = await newDb('Kapaklı şablon');
    const tpl = await newTemplate(db, { title: 'Kapaklı' });
    const up = await SELF.fetch(`${ORIGIN}/api/files?page=${tpl}&name=k.png`, { method: 'POST', headers: { cookie: ali.cookie, 'content-type': 'image/png' }, body: new Uint8Array([137, 80, 78, 71, 9]) });
    const file = ((await up.json()) as { file: { id: string } }).file;
    expect((await send('PATCH', `/api/pages/${tpl}`, ali, { cover: `file:${tpl}/${file.id}` })).status).toBe(200);
    await runInDurableObject(ws(), (inst: Workspace) => void inst.cache.evict(db));
    const row = await made(db, { template: tpl });
    expect((await pageRow(row.id)).cover).toMatch(new RegExp(`^file:${row.id}/`));
    const logged = await runInDurableObject(ws(), (_i: Workspace, state) => state.storage.sql.exec('SELECT rows FROM duplicate_log').toArray());
    expect(logged).toEqual([]);
  });
});

describe('fix round 2 (P6-R68)', () => {
  const roomText = (pageId: string) =>
    runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(pageId)), (inst: PageRoom) => JSON.stringify(readBlocks(inst.document)));
  const typeIn = (c: RoomClient, text: string) => {
    const p: Block = { id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] };
    writeBlocks(c.doc, [p], 'append');
  };
  const put = (page: string, who: Who | null, markdown: string, headers: Record<string, string> = {}) =>
    send('PUT', `/api/pages/${page}/content`, who, { mode: 'replace', markdown }, headers);

  it("I1-r: a template's sub-page is template content: edit_content and tokens cannot write it; moved out, it is writable again", async () => {
    const { id: db, parent } = await newDb('Alt sayfa hakları', [], [[bea, 'edit_content']]);
    const tpl = await newTemplate(db, { title: 'Şablon' });
    const sub = await subPage(tpl, 'Gündem');
    const deep = await subPage(sub, 'Ayrıntı');
    expect([(await pageRow(sub)).under_template, (await pageRow(deep)).under_template]).toEqual([1, 1]);
    // edit_content: REST refused, the room read-only.
    expect(await refusal(await put(sub, bea, 'üye'))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await put(deep, bea, 'üye'))).toEqual({ status: 403, code: 'forbidden' });
    const b = await connectRoom(sub, { cookie: bea.cookie });
    await b.synced;
    typeIn(b, 'Üyenin alt satırı');
    await b.roundTrip();
    expect(await roomText(sub)).not.toContain('Üyenin alt satırı');
    b.close();
    // A token, even with full: the template's tree does not exist for it (P7-R68): 404 on REST, no room.
    const token = await mintToken(ali);
    const auth = { authorization: `Bearer ${token}` };
    const missing = { status: 404, code: 'page_not_found' };
    expect(await refusal(await put(sub, null, 'ajan', auth))).toEqual(missing);
    expect(await refusal(await send('PATCH', `/api/pages/${sub}`, null, { title: 'Ajan' }, auth))).toEqual(missing);
    expect(await refusal(await send('POST', '/api/pages', null, { parent: { kind: 'page', id: sub }, title: 'Ajanın sayfası', subpage_block: false }, auth))).toEqual(missing);
    expect(await refusal(await send('DELETE', `/api/pages/${deep}`, null, undefined, auth))).toEqual(missing);
    expect((await pageRow(deep)).trashed_at).toBeNull();
    expect((await roomRequest(sub, { token })).status).toBe(403); // no token opens a room (P7-R113)
    expect(await roomText(sub)).not.toContain('Anahtarın alt satırı');
    // The web session with edit writes it.
    expect((await put(sub, ali, 'sahip yazdı')).status).toBe(200);
    // Moved out of the template (by its owner), it and its sub-page are ordinary pages again.
    expect(await refusal(await send('POST', `/api/pages/${sub}/move`, null, { parent: { kind: 'page', id: parent } }, auth))).toEqual(missing);
    const moved = await send('POST', `/api/pages/${sub}/move`, ali, { parent: { kind: 'page', id: parent } });
    expect(moved.status, await moved.clone().text()).toBe(200);
    expect([(await pageRow(sub)).under_template, (await pageRow(deep)).under_template]).toEqual([0, 0]);
    expect((await put(sub, bea, 'üye artık yazar')).status).toBe(200);
    expect((await put(deep, null, 'ajan artık yazar', auth)).status).toBe(200);
    // And moved back in, template content again.
    expect((await send('POST', `/api/pages/${sub}/move`, ali, { parent: { kind: 'page', id: tpl } })).status).toBe(200);
    expect(await refusal(await put(deep, bea, 'yine üye'))).toEqual({ status: 403, code: 'forbidden' });
  });

  it("I1-r: an inline database's rows under a template are template content too, and copies keep the flag", async () => {
    const { id: db } = await newDb('Satır içi haklar', [], [[bea, 'edit_content']]);
    const tpl = await newTemplate(db, { title: 'Şablon' });
    const res = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: tpl }, title: 'Görevler', inline: true, properties: [], subpage_block: false });
    const inner = (await json(res)).page.id as string;
    expect((await pageRow(inner)).under_template).toBe(1);
    const [r] = await rows(inner, [{ title: 'Şablon görevi' }]);
    expect((await pageRow(r!.id)).under_template).toBe(1);
    expect(await refusal(await send('POST', `/api/databases/${inner}/rows`, bea, { rows: [{ title: 'Üye görevi' }] }))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await send('PATCH', `/api/pages/${r!.id}/properties`, bea, { values: { title: 'Değişti' } }))).toEqual({ status: 403, code: 'forbidden' });
    // A copy of the template keeps its tree template content; a row made from it does not.
    const copy = await newTemplate(db, { from: tpl });
    const copiedDb = (await childrenOf(copy)).find((p) => p.kind === 'database')!.id as string;
    expect((await pageRow(copiedDb)).under_template).toBe(1);
    const row = await made(db, { template: tpl });
    const rowDb = (await childrenOf(row.id)).find((p) => p.kind === 'database')!.id as string;
    expect((await pageRow(rowDb)).under_template).toBe(0);
    expect((await send('POST', `/api/databases/${rowDb}/rows`, bea, { rows: [{ title: 'Üye görevi' }] })).status).toBe(201);
  });

  it("m1: a row duplicate with nothing under it reads no subtree", async () => {
    const { id: db } = await newDb('Düz çoğaltma');
    const [row] = await rows(db, [{ title: 'Düz' }]);
    const calls = await runInDurableObject(ws(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const counted = countingDb(real.DB);
      holder.env = { ...real, DB: counted.db };
      try {
        const r = await inst.duplicateRow({ id: ali.id, role: ali.role }, db, row!.id);
        expect(r.ok).toBe(true);
        return counted.calls();
      } finally {
        holder.env = real;
      }
    });
    // The read, the sub-pages and body flags, the write: 3 D1 calls, no linked-view or schema read (4 before this round).
    expect(calls).toBe(3);
  });

  it("m2: a copied inline database keeps its own default template", async () => {
    const { id: db } = await newDb('İç varsayılan');
    const tpl = await newTemplate(db, { title: 'Dış şablon' });
    const res = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: tpl }, title: 'İç tablo', inline: true, properties: [], subpage_block: false });
    const inner = (await json(res)).page.id as string;
    const innerTpl = await newTemplate(inner, { title: 'İç şablon' });
    await setDefault(inner, { template: innerTpl });
    const [view] = await viewsOf(inner);
    await setDefault(inner, { template: innerTpl, view: view!.id });
    const row = await made(db, { template: tpl });
    const copy = (await childrenOf(row.id)).find((p) => p.kind === 'database')!.id as string;
    const copiedTpl = (await childrenOf(copy)).find((p) => p.template === 1)!.id as string;
    expect(copiedTpl).not.toBe(innerTpl);
    const d = await e.DB.prepare('SELECT default_template, views FROM databases WHERE page_id = ?').bind(copy).first<{ default_template: string; views: string }>();
    expect(d!.default_template).toBe(copiedTpl);
    expect(JSON.parse(d!.views)[0].default_template).toBe(copiedTpl);
    expect((await made(copy)).title).toBe('İç şablon');
  });
});

describe('fix round 3 (copies keep template content page by page)', () => {
  const put = (page: string, who: Who | null, markdown: string, headers: Record<string, string> = {}) =>
    send('PUT', `/api/pages/${page}/content`, who, { mode: 'replace', markdown }, headers);
  async function refusesOthers(page: string) {
    expect((await pageRow(page)).under_template).toBe(1);
    expect(await refusal(await put(page, bea, 'üye'))).toEqual({ status: 403, code: 'forbidden' });
    const token = await mintToken(ali);
    expect(await refusal(await put(page, null, 'ajan', { authorization: `Bearer ${token}` }))).toEqual({ status: 404, code: 'page_not_found' });
  }

  it("a database's duplicate keeps its templates' sub-pages template content", async () => {
    const { id: db } = await newDb('Çoğaltılan şablonlu', [], [[bea, 'edit_content']]);
    const tpl = await newTemplate(db, { title: 'Şablon' });
    const sub = await subPage(tpl, 'Alt');
    const deep = await subPage(sub, 'Daha alt');
    const res = await send('POST', `/api/databases/${db}/duplicate`, ali, {});
    expect(res.status, await res.clone().text()).toBe(201);
    const copy = (await json(res)).page.id as string;
    const copiedTpl = (await childrenOf(copy)).find((p) => p.template === 1)!.id as string;
    expect((await pageRow(copiedTpl)).under_template).toBe(0);
    const copiedSub = (await childrenOf(copiedTpl))[0].id as string;
    expect(copiedSub).not.toBe(sub);
    await refusesOthers(copiedSub);
    await refusesOthers((await childrenOf(copiedSub))[0].id as string);
    expect(deep).not.toBe((await childrenOf(copiedSub))[0].id);
    // The copy's ordinary rows stay the member's to write.
    const [row] = await rows(copy, [{ title: 'Sıradan' }]);
    expect((await put(row!.id, bea, 'üye yazar')).status).toBe(200);
  });

  it('a template nested inside a copied inline database keeps its sub-pages template content', async () => {
    const { id: db } = await newDb('İç içe şablon', [], [[bea, 'edit_content']]);
    const [row] = await rows(db, [{ title: 'Ana satır' }]);
    const made_ = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: row!.id }, title: 'İç tablo', inline: true, properties: [], subpage_block: false });
    const inner = (await json(made_)).page.id as string;
    const innerTpl = await newTemplate(inner, { title: 'İç şablon' });
    await subPage(innerTpl, 'İç alt');
    // A row duplicate copies the inline database with its template and the template's sub-page.
    const dup = await send('POST', `/api/databases/${db}/rows/${row!.id}/duplicate`, ali, {});
    expect(dup.status, await dup.clone().text()).toBe(201);
    const rowCopy = (await json(dup)).page.id as string;
    const innerCopy = (await childrenOf(rowCopy)).find((p) => p.kind === 'database')!.id as string;
    expect((await pageRow(innerCopy)).under_template).toBe(0);
    const tplCopy = (await childrenOf(innerCopy)).find((p) => p.template === 1)!.id as string;
    await refusesOthers((await childrenOf(tplCopy))[0].id as string);
    // The same through a template's use: an outer template holding that inline database.
    const outer = await newTemplate(db, { title: 'Dış şablon' });
    const made2 = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: outer }, title: 'Dış iç tablo', inline: true, properties: [], subpage_block: false });
    const outerInner = (await json(made2)).page.id as string;
    const nested = await newTemplate(outerInner, { title: 'Derin şablon' });
    await subPage(nested, 'Derin alt');
    const used = await made(db, { template: outer });
    const usedInner = (await childrenOf(used.id)).find((p) => p.kind === 'database')!.id as string;
    expect((await pageRow(usedInner)).under_template).toBe(0);
    const usedNested = (await childrenOf(usedInner)).find((p) => p.template === 1)!.id as string;
    await refusesOthers((await childrenOf(usedNested))[0].id as string);
  });
});

// Last in the file, after every write above (template copies, rows made from templates): the ACL
// invariant the search `in` walk relies on (P6-R62).
it('leaves every page under a page or database on its parent’s ACL or its own c:<id>', async () => {
  expect(await aclInvariantViolations()).toEqual([]);
});
