import { env, runInDurableObject } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { Workspace } from '../src/databases/workspace-do';
import { dbHelpers, json, ops, pid, query, refusal, rows as dbRows } from './db-helpers';
import { bootstrapOwner, createTeamspace, newUser, send, type Who } from './helpers';

// Row imports (Plan 5 Task 10, F14): a table turned into a database sends its rows to
// POST /api/databases/:id/rows/import in calls of at most 200 rows and 60 KB, one after another.
// Each call is createRows' value path in one insert: the rows at the end, in order, with unique IDs
// in that order; `edit_content` is enough; the rows written count against an hourly budget.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@aktar.test');
  ali = await newUser(owner, 'ali@aktar.test', 'member');
  bea = await newUser(owner, 'bea@aktar.test', 'member');
  can = await newUser(owner, 'can@aktar.test', 'member');
  ts = await createTeamspace(owner, 'Aktarım alanı', 'closed');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));
const importRows = (who: Who, db: string, rows: unknown) => send('POST', `/api/databases/${db}/rows/import`, who, { rows });
const text = (s: string, styles: Record<string, unknown> = {}) => [{ type: 'text', text: s, styles }];
const workspaceDo = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));

describe('POST /api/databases/:id/rows/import', () => {
  it('200 rows import in one DO call with unique ids in order', async () => {
    const { id, schema } = await newDb(ali, 'Tablodan', [
      { name: 'Not', type: 'rich_text' },
      { name: 'No', type: 'unique_id', config: { prefix: null } },
    ]);
    const note = pid(schema, 'Not');
    const list = Array.from({ length: 200 }, (_, i) => ({ title: `Satır ${i + 1}`, values: { [note]: text(`not ${i + 1}`, i === 0 ? { bold: true } : {}) } }));
    const res = await importRows(ali, id, list);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await json(res)).toEqual({ created: 200 });
    // In the order sent, numbered in that order (D1, by position).
    const stored = (await e.DB.prepare(`SELECT title, unique_num, props FROM pages WHERE parent_id = ? AND kind = 'row' ORDER BY position`).bind(id).all<{ title: string; unique_num: number; props: string }>()).results;
    expect(stored.map((r) => r.title)).toEqual(list.map((r) => r.title));
    expect(stored.map((r) => r.unique_num)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    expect(JSON.parse(stored[0]!.props)[note]).toEqual(text('not 1', { bold: true }));
    expect((await query(ali, id)).total).toBe(200);
    // One 'row' change per row (one change insert of the commit batch).
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM changes WHERE kind = 'row' AND page_id IN (SELECT id FROM pages WHERE parent_id = ?)`).bind(id).first<number>('n')).toBe(200);
    // A second call goes after the first one's rows.
    expect((await importRows(ali, id, [{ title: 'Sonraki' }])).status).toBe(201);
    const lastRow = await e.DB.prepare(`SELECT title, unique_num FROM pages WHERE parent_id = ? AND kind = 'row' ORDER BY position DESC LIMIT 1`).bind(id).first();
    expect(lastRow).toEqual({ title: 'Sonraki', unique_num: 201 });
  });

  it('201 rows → import_too_large', async () => {
    const { id } = await newDb(ali, 'Çok satır');
    const res = await importRows(ali, id, Array.from({ length: 201 }, (_, i) => ({ title: `S${i}` })));
    expect(await refusal(res)).toEqual({ status: 413, code: 'import_too_large', params: { max: 200 } });
    expect((await query(ali, id)).total).toBe(0);
  });

  it('a body over 60 KB → import_too_large', async () => {
    const { id, schema } = await newDb(ali, 'Ağır', [{ name: 'Not', type: 'rich_text' }]);
    const note = pid(schema, 'Not');
    // 20 rows of 3.1 KB: 62 KB, under the Worker's 64 KB.
    const res = await importRows(ali, id, Array.from({ length: 20 }, (_, i) => ({ title: `S${i}`, values: { [note]: text('x'.repeat(3100)) } })));
    expect(await refusal(res)).toEqual({ status: 413, code: 'import_too_large', params: { max: 200 } });
    expect((await query(ali, id)).total).toBe(0);
  });

  it('a row without a string title is refused as a whole', async () => {
    const { id } = await newDb(ali, 'Biçim');
    expect(await refusal(await importRows(ali, id, [{ title: 'İyi' }, { values: {} }]))).toEqual({ status: 400, code: 'invalid_title' });
    expect(await refusal(await importRows(ali, id, []))).toEqual({ status: 400, code: 'invalid_request' });
    expect((await query(ali, id)).total).toBe(0);
  });

  it('the hourly budget refuses with import_limited', async () => {
    const { id } = await newDb(can, 'Bütçe');
    await runInDurableObject(workspaceDo(), (inst: Workspace) => {
      inst.importRowsPerHour = 50;
    });
    try {
      // The first import writes well over 50 D1 rows; the next one within the hour is refused.
      expect((await importRows(can, id, Array.from({ length: 30 }, (_, i) => ({ title: `S${i}` })))).status).toBe(201);
      const res = await importRows(can, id, [{ title: 'Bir tane daha' }]);
      expect(await refusal(res)).toEqual({ status: 429, code: 'import_limited' });
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
      // Someone else's budget is their own.
      const { id: other } = await newDb(bea, 'Başkası');
      expect((await importRows(bea, other, [{ title: 'Bea' }])).status).toBe(201);
    } finally {
      await runInDurableObject(workspaceDo(), (inst: Workspace) => {
        inst.importRowsPerHour = 15_000;
      });
    }
  });

  it('edit_content on the database is enough; view → 403; no access → 404', async () => {
    const { id } = await newDb(ali, 'Paylaşılan', [], [[bea, 'edit_content'], [can, 'view']]);
    expect((await importRows(bea, id, [{ title: 'Bea yazdı' }])).status).toBe(201);
    expect(await refusal(await importRows(can, id, [{ title: 'Can' }]))).toEqual({ status: 403, code: 'forbidden' });
    const stranger = await newUser(owner, 'yabanci@aktar.test', 'member');
    expect(await refusal(await importRows(stranger, id, [{ title: 'X' }]))).toEqual({ status: 404, code: 'page_not_found' });
    expect((await query(ali, id)).total).toBe(1);
  });

  it('1,000 rows in 5 calls write at most 9,200 D1 rows (one such table an hour fits the budget)', async () => {
    const { id, schema } = await newDb(ali, 'Bin satır', [{ name: 'Not', type: 'rich_text' }]);
    const note = pid(schema, 'Not');
    let written = 0;
    await runInDurableObject(workspaceDo(), () => undefined);
    for (let c = 0; c < 5; c++) {
      const before = await runInDurableObject(workspaceDo(), (_i: Workspace, state) =>
        state.storage.sql.exec<{ n: number }>('SELECT COALESCE(SUM(rows), 0) AS n FROM import_log WHERE actor = ?', ali.id).one().n);
      const res = await importRows(ali, id, Array.from({ length: 200 }, (_, i) => ({ title: `S${c * 200 + i}`, values: { [note]: text(`hücre ${i}`) } })));
      expect(res.status).toBe(201);
      const after = await runInDurableObject(workspaceDo(), (_i: Workspace, state) =>
        state.storage.sql.exec<{ n: number }>('SELECT COALESCE(SUM(rows), 0) AS n FROM import_log WHERE actor = ?', ali.id).one().n);
      written += after - before;
    }
    expect((await query(ali, id)).total).toBe(1000);
    // About 9 per row: the page row and its index entries, its change row and its index entries.
    expect(written).toBeLessThanOrEqual(9200);
    expect(written).toBeLessThan(15_000);
  });
});

describe('import and the database lock (final review M1)', () => {
  it('an import that adds options to a locked database → 409 page_locked, nothing written; known options import', async () => {
    const { id, schema } = await newDb(ali, 'Kilitli aktarım', [{ name: 'Tür', type: 'select', config: { options: [{ name: 'Kitap' }] } }]);
    const tur = pid(schema, 'Tür');
    expect((await send('PATCH', `/api/pages/${id}`, ali, { locked: true })).status).toBe(200);
    expect(await refusal(await importRows(ali, id, [{ title: 'A', values: { [tur]: { name: 'Kitap' } } }, { title: 'B', values: { [tur]: { name: 'Dergi' } } }]))).toEqual({ status: 409, code: 'page_locked' });
    expect((await query(ali, id)).total).toBe(0);
    const res = await importRows(ali, id, [{ title: 'A', values: { [tur]: { name: 'Kitap' } } }]);
    expect(res.status, await res.clone().text()).toBe(201);
    expect((await query(ali, id)).total).toBe(1);
  });
});

describe('import and two-way relations (final review M2)', () => {
  it('an import call changing more than 200 partner rows is refused and writes nothing; 200 pass with their mirrors', async () => {
    const kayitlar = await newDb(ali, 'Aktarım kayıtları');
    const targets = (await dbRows(ali, kayitlar.id, Array.from({ length: 202 }, (_, i) => ({ title: `Kayıt ${i + 1}` })))).map((r) => r.id as string);
    const { id } = await newDb(ali, 'İlişkili aktarım');
    const bagli = pid(await ops(ali, id, [{ op: 'add', property: { name: 'Bağlı', type: 'relation', config: { target: kayitlar.id }, two_way: true, partner_name: 'Aktarılanlar' } }]), 'Bağlı');
    const partnerRows = async () =>
      (await e.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND props <> '{}' AND props IS NOT NULL`).bind(kayitlar.id).first<number>('n'))!;
    const version = await e.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(kayitlar.id).first<number>('version');
    // 101 rows, two partners each: 202 other rows.
    const over = Array.from({ length: 101 }, (_, i) => ({ title: `S${i}`, values: { [bagli]: [targets[2 * i]!, targets[2 * i + 1]!] } }));
    expect(await refusal(await importRows(ali, id, over))).toEqual({ status: 400, code: 'invalid_property_value', params: { property: 'Bağlı' } });
    expect((await query(ali, id)).total).toBe(0);
    expect(await partnerRows()).toBe(0);
    expect(await e.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(kayitlar.id).first<number>('version')).toBe(version);
    // 100 rows, two each: exactly 200 partners pass, each with its mirror.
    const res = await importRows(ali, id, over.slice(0, 100));
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await partnerRows()).toBe(200);
  });
});
