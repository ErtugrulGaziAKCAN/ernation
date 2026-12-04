import { CSV_IMPORT_MAX_ROWS, IMPORT_ROWS_WRITTEN_PER_ROW, type Schema } from '@ernation/shared';
import { env, runInDurableObject } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { IMPORT_ROWS_PER_HOUR } from '../src/databases/import-rows';
import type { Workspace } from '../src/databases/workspace-do';
import { dbHelpers, json, ops, pid, query, refusal } from './db-helpers';
import { bootstrapOwner, createTeamspace, mintToken, newUser, send, type Who } from './helpers';

// CSV import (Plan 6 Task 10, F6): Plan 5's POST /api/databases/:id/rows/import gains a text-cell
// form, `{ columns, cells }`: `columns[i]` is the property id cell i fills ('title' for the title,
// null to skip it), and the server converts each cell from text as a type change converts a text
// value (convertValue). A cell that does not convert stays empty and is reported; one over
// MAX_TEXT_CHARS is cut and reported. Both forms keep Plan 5's caps, budget and path, and the
// route needs the web session (F26).

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@csv.test');
  ali = await newUser(owner, 'ali@csv.test', 'member');
  bea = await newUser(owner, 'bea@csv.test', 'member');
  can = await newUser(owner, 'can@csv.test', 'member');
  ts = await createTeamspace(owner, 'CSV alanı', 'closed');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));
const importCells = (who: Who | null, db: string, columns: (string | null)[], cells: string[][], headers: Record<string, string> = {}) =>
  send('POST', `/api/databases/${db}/rows/import`, who, { columns, cells }, headers);
const workspaceDo = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
const importLog = (who: Who) =>
  runInDurableObject(workspaceDo(), (_i: Workspace, state) =>
    state.storage.sql.exec<{ n: number }>('SELECT COALESCE(SUM(rows), 0) AS n FROM import_log WHERE actor = ?', who.id).one().n);
type Stored = { id: string; title: string; unique_num: number | null; props: string; position: string; edited_at: number };
const stored = async (db: string) =>
  (await e.DB.prepare(`SELECT id, title, unique_num, props, position, edited_at FROM pages WHERE parent_id = ? AND kind = 'row' ORDER BY position`).bind(db).all<Stored>()).results;
const optionId = (schema: Schema, prop: string, name: string) => {
  const p = schema.properties.find((x) => x.id === prop) as { config: { options: { id: string; name: string }[] } };
  return p.config.options.find((o) => o.name === name)?.id;
};
const schemaOf = async (db: string) => JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema'))!) as Schema;

/** The tasks database the cells form fills: a title, status, date, text, select, people and a unique ID. */
async function tasks(who: Who, title: string, others: [Who, 'view' | 'edit_content' | 'edit'][] = []) {
  const { id, schema } = await newDb(
    who,
    title,
    [
      { name: 'Durum', type: 'status' },
      { name: 'Bitiş', type: 'date' },
      { name: 'Not', type: 'rich_text' },
      { name: 'Tür', type: 'select', config: { options: [{ name: 'Kitap' }] } },
      { name: 'Sorumlu', type: 'people' },
      { name: 'No', type: 'unique_id', config: { prefix: null } },
      { name: 'Puan', type: 'number' },
    ],
    others,
  );
  return { id, schema, durum: pid(schema, 'Durum'), bitis: pid(schema, 'Bitiş'), not: pid(schema, 'Not'), tur: pid(schema, 'Tür'), sorumlu: pid(schema, 'Sorumlu'), puan: pid(schema, 'Puan') };
}

describe('POST /api/databases/:id/rows/import { columns, cells }', () => {
  it('200 rows in the cells form in one call: unique ids 1..200; "Sürüyor" becomes the status option; a bad date is reported and left empty', async () => {
    const t = await tasks(ali, 'Hücreler');
    const columns = ['title', t.durum, t.bitis, t.not, null, t.tur, t.sorumlu, t.puan];
    const cells = Array.from({ length: 200 }, (_, i) => [
      `Görev ${i + 1}`,
      i % 2 ? 'Sürüyor' : '',
      i === 5 ? 'yarın' : '2026-12-01',
      `not ${i + 1}`,
      'atlanan sütun',
      i === 0 ? 'Dergi' : 'Kitap',
      i === 0 ? 'bea@csv.test' : '',
      i === 7 ? 'çok' : '1.234,5',
    ]);
    const res = await importCells(ali, t.id, columns, cells);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await json(res)).toEqual({
      created: 200,
      problems: [
        { row: 5, column: 2, code: 'invalid_property_value' },
        { row: 7, column: 7, code: 'invalid_property_value' },
      ],
    });
    const rows = await stored(t.id);
    expect(rows.map((r) => r.title)).toEqual(cells.map((c) => c[0]));
    expect(rows.map((r) => r.unique_num)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    const schema = await schemaOf(t.id);
    const props = rows.map((r) => JSON.parse(r.props) as Record<string, unknown>);
    const sDefault = (schema.properties.find((p) => p.id === t.durum) as { config: { default: string } }).config.default;
    expect(props[1]![t.durum]).toBe(optionId(schema, t.durum, 'Sürüyor'));
    // An empty status cell takes the default option, as a new row does.
    expect(props[0]![t.durum]).toBe(sDefault);
    expect(props[0]![t.bitis]).toEqual({ start: '2026-12-01', end: null, tz: null });
    expect(props[5]![t.bitis]).toBeUndefined();
    expect(props[0]![t.not]).toEqual([{ type: 'text', text: 'not 1', styles: {} }]);
    // A new select option joins the schema; a known one is reused.
    expect(props[0]![t.tur]).toBe(optionId(schema, t.tur, 'Dergi'));
    expect(props[1]![t.tur]).toBe(optionId(schema, t.tur, 'Kitap'));
    // People by email or name, among those the importer may list.
    expect(props[0]![t.sorumlu]).toEqual([bea.id]);
    expect(props[0]![t.puan]).toBe(1234.5);
    expect(props[7]![t.puan]).toBeUndefined();
    expect((await query(ali, t.id)).total).toBe(200);
  });

  it("Plan 5's { rows } form still works unchanged", async () => {
    const t = await tasks(ali, 'Eski biçim');
    const res = await send('POST', `/api/databases/${t.id}/rows/import`, ali, { rows: [{ title: 'A', values: { [t.not]: [{ type: 'text', text: 'x', styles: {} }] } }, { title: 'B' }] });
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await json(res)).toEqual({ created: 2 });
    expect((await stored(t.id)).map((r) => [r.title, r.unique_num])).toEqual([['A', 1], ['B', 2]]);
  });

  it('201 rows or 60 KB + 1 → import_too_large {max: 200}; past the hourly budget → import_limited', async () => {
    const t = await tasks(can, 'Sınırlar');
    const tooMany = await importCells(can, t.id, ['title'], Array.from({ length: 201 }, (_, i) => [`S${i}`]));
    expect(await refusal(tooMany)).toEqual({ status: 413, code: 'import_too_large', params: { max: 200 } });
    // A body of exactly 60 KB + 1 byte.
    const frame = JSON.stringify({ columns: ['title', t.not], cells: [['S', '']] }).length;
    const heavy = await importCells(can, t.id, ['title', t.not], [['S', 'x'.repeat(60 * 1024 + 1 - frame)]]);
    expect(await refusal(heavy)).toEqual({ status: 413, code: 'import_too_large', params: { max: 200 } });
    expect((await query(can, t.id)).total).toBe(0);
    await runInDurableObject(workspaceDo(), (inst: Workspace) => {
      inst.importRowsPerHour = 50;
    });
    try {
      expect((await importCells(can, t.id, ['title'], Array.from({ length: 30 }, (_, i) => [`S${i}`]))).status).toBe(201);
      const limited = await importCells(can, t.id, ['title'], [['Bir tane daha']]);
      expect(await refusal(limited)).toEqual({ status: 429, code: 'import_limited' });
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    } finally {
      await runInDurableObject(workspaceDo(), (inst: Workspace) => {
        inst.importRowsPerHour = IMPORT_ROWS_PER_HOUR;
      });
    }
  });

  it('existing rows are untouched', async () => {
    const t = await tasks(ali, 'Var olanlar');
    const made = await send('POST', `/api/databases/${t.id}/rows`, ali, { rows: [{ title: 'Eski 1', values: { [t.not]: [{ type: 'text', text: 'ilk', styles: {} }] } }, { title: 'Eski 2' }] });
    expect(made.status).toBe(201);
    const before = await stored(t.id);
    // The same titles again: new rows, never an update.
    const res = await importCells(ali, t.id, ['title', t.not], [['Eski 1', 'yeni'], ['Eski 2', 'yeni']]);
    expect(res.status, await res.clone().text()).toBe(201);
    const after = await stored(t.id);
    expect(after).toHaveLength(4);
    for (const old of before) expect(after.find((r) => r.id === old.id)).toEqual(old);
    expect(after.slice(2).map((r) => [r.title, r.unique_num])).toEqual([['Eski 1', 3], ['Eski 2', 4]]);
  });

  it('a 25,000-character cell is cut and reported', async () => {
    const t = await tasks(ali, 'Uzun hücre');
    const res = await importCells(ali, t.id, [t.not, 'title'], [['ç'.repeat(25_000), 'b'.repeat(2_500)]]);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await json(res)).toEqual({ created: 1, problems: [{ row: 0, column: 0, code: 'cut' }, { row: 0, column: 1, code: 'cut' }] });
    const [row] = await stored(t.id);
    expect(row!.title).toBe('b'.repeat(2_000));
    expect((JSON.parse(row!.props)[t.not] as { text: string }[])[0]!.text).toBe('ç'.repeat(20_000));
  });

  it('only the first 100 problems are reported', async () => {
    const t = await tasks(ali, 'Çok sorun');
    const res = await importCells(ali, t.id, ['title', t.puan], Array.from({ length: 150 }, (_, i) => [`S${i}`, 'sayı değil']));
    expect(res.status).toBe(201);
    const out = await json(res);
    expect(out.created).toBe(150);
    expect(out.problems).toHaveLength(100);
    expect(out.problems[99]).toEqual({ row: 99, column: 1, code: 'invalid_property_value' });
  });

  it('malformed columns or cells → invalid_request; an unknown property → property_not_found; a computed one → invalid_request', async () => {
    const t = await tasks(ali, 'Biçimsiz');
    const formula = pid(
      (await json(await send('PATCH', `/api/databases/${t.id}/schema`, ali, { ops: [{ op: 'add', property: { name: 'Hesap', type: 'formula', config: { expression: '1' } } }] }))).schema,
      'Hesap',
    );
    const bad = async (body: unknown) => refusal(await send('POST', `/api/databases/${t.id}/rows/import`, ali, body));
    expect(await bad({ columns: ['title'], cells: [] })).toEqual({ status: 400, code: 'invalid_request' });
    expect(await bad({ columns: 'title', cells: [['a']] })).toEqual({ status: 400, code: 'invalid_request' });
    expect(await bad({ columns: ['title'], cells: [['a', 'fazla']] })).toEqual({ status: 400, code: 'invalid_request' });
    expect(await bad({ columns: ['title'], cells: [[1]] })).toEqual({ status: 400, code: 'invalid_request' });
    expect(await bad({ columns: ['title', 'title'], cells: [['a', 'b']] })).toEqual({ status: 400, code: 'invalid_request' });
    expect(await bad({ columns: ['title', formula], cells: [['a', '1']] })).toEqual({ status: 400, code: 'invalid_request' });
    expect(await bad({ columns: ['title', 'yokboyle'], cells: [['a', '1']] })).toEqual({ status: 404, code: 'property_not_found', params: { property: 'yokboyle' } });
    expect(await bad({ rows: [{ title: 'a' }], columns: ['title'], cells: [['a']] })).toEqual({ status: 400, code: 'invalid_request' });
    expect((await query(ali, t.id)).total).toBe(0);
    // A shorter row leaves its last cells empty.
    expect((await importCells(ali, t.id, ['title', t.not], [['kısa']])).status).toBe(201);
  });

  it('a locked database gains no option: a new select name is reported per cell and left empty, known ones import (review m6)', async () => {
    const t = await tasks(ali, 'Kilitli hücreler');
    const multi = pid(await ops(ali, t.id, [{ op: 'add', property: { name: 'Etiketler', type: 'multi_select', config: { options: [{ name: 'a' }] } } }]), 'Etiketler');
    const before = await schemaOf(t.id);
    expect((await send('PATCH', `/api/pages/${t.id}`, ali, { locked: true })).status).toBe(200);
    const res = await importCells(ali, t.id, ['title', t.tur, multi], [['A', 'Kitap', 'a'], ['B', 'Dergi', 'a, yeni']]);
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await json(res)).toEqual({ created: 2, problems: [{ row: 1, column: 1, code: 'invalid_property_value' }, { row: 1, column: 2, code: 'invalid_property_value' }] });
    expect(await schemaOf(t.id)).toEqual(before);
    const [a, b] = (await stored(t.id)).map((r) => JSON.parse(r.props) as Record<string, unknown>);
    expect(a![t.tur]).toBe(optionId(before, t.tur, 'Kitap'));
    expect(b![t.tur]).toBeUndefined();
    expect(b![multi]).toEqual([optionId(before, multi, 'a')]);
  });

  it('an unknown status name is reported and the row keeps the default (no status option is ever added)', async () => {
    const t = await tasks(ali, 'Durumlar');
    const res = await importCells(ali, t.id, ['title', t.durum], [['A', 'Belki']]);
    expect(await json(res)).toEqual({ created: 1, problems: [{ row: 0, column: 1, code: 'invalid_property_value' }] });
    const schema = await schemaOf(t.id);
    expect(optionId(schema, t.durum, 'Belki')).toBeUndefined();
  });

  it('view on the database → 403; a token caller → account_session_required', async () => {
    const t = await tasks(ali, 'Yetki', [[bea, 'edit_content'], [can, 'view']]);
    expect((await importCells(bea, t.id, ['title'], [['Bea']])).status).toBe(201);
    expect(await refusal(await importCells(can, t.id, ['title'], [['Can']]))).toEqual({ status: 403, code: 'forbidden' });
    const token = await mintToken(ali);
    const auth = { authorization: `Bearer ${token}` };
    expect(await refusal(await importCells(null, t.id, ['title'], [['Ajan']], auth))).toEqual({ status: 403, code: 'account_session_required' });
    expect(await refusal(await send('POST', `/api/databases/${t.id}/rows/import`, null, { rows: [{ title: 'Ajan' }] }, auth))).toEqual({ status: 403, code: 'account_session_required' });
    expect((await query(ali, t.id)).total).toBe(1);
  });

  it('no assignment notifications; the rows are ordinary rows', async () => {
    const t = await tasks(ali, 'Atamasız');
    const before = await e.DB.prepare('SELECT COUNT(*) AS n FROM notifications').first<number>('n');
    expect((await importCells(ali, t.id, ['title', t.sorumlu], [['A', 'bea@csv.test'], ['B', `Kişi can@csv.test`]])).status).toBe(201);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM notifications').first<number>('n')).toBe(before);
    expect((await stored(t.id)).map((r) => JSON.parse(r.props)[t.sorumlu])).toEqual([[bea.id], [can.id]]);
  });

  it('imported rows get search_props and are found by search (Task 1, F11)', async () => {
    const t = await tasks(ali, 'Aranır');
    const res = await importCells(ali, t.id, ['title', t.not, t.tur], [['Liman kaydı', 'Kıyıdaki Ambar notu', 'Kitap']]);
    expect(res.status, await res.clone().text()).toBe(201);
    const [row] = await stored(t.id);
    const sp = await e.DB.prepare('SELECT search_props FROM pages WHERE id = ?').bind(row!.id).first<string>('search_props');
    expect(sp).toContain('kiyidaki ambar notu');
    const found = await send('POST', '/api/search', ali, { q: 'ambar' });
    expect(found.status, await found.clone().text()).toBe(200);
    expect(((await json(found)).results as { id: string }[]).map((r) => r.id)).toContain(row!.id);
  });

  it('an appended row is never a template, and the default template is not applied to it (Task 8, F10)', async () => {
    const t = await tasks(ali, 'Şablonlu');
    const made = await send('POST', `/api/databases/${t.id}/templates`, ali, { title: 'Toplantı şablonu' });
    expect(made.status, await made.clone().text()).toBe(201);
    const tpl = (await json(made)).template.id as string;
    expect((await send('PATCH', `/api/pages/${tpl}/properties`, ali, { values: { [t.not]: [{ type: 'text', text: 'şablon notu', styles: {} }] } })).status).toBe(200);
    expect((await send('PUT', `/api/databases/${t.id}/default-template`, ali, { template: tpl })).status).toBe(200);
    expect((await importCells(ali, t.id, ['title'], [['CSV 1'], ['CSV 2']])).status).toBe(201);
    expect((await send('POST', `/api/databases/${t.id}/rows/import`, ali, { rows: [{ title: 'Satır 3' }] })).status).toBe(201);
    const imported = (await e.DB.prepare(`SELECT title, template, props FROM pages WHERE parent_id = ? AND kind = 'row' AND id <> ? ORDER BY position`).bind(t.id, tpl).all<{ title: string; template: number; props: string }>()).results;
    expect(imported.map((r) => [r.title, r.template])).toEqual([['CSV 1', 0], ['CSV 2', 0], ['Satır 3', 0]]);
    for (const r of imported) expect(JSON.parse(r.props)[t.not]).toBeUndefined();
    // The template is still one, and still left out of the rows.
    expect(await e.DB.prepare('SELECT template FROM pages WHERE id = ?').bind(tpl).first<number>('template')).toBe(1);
    expect((await query(ali, t.id)).total).toBe(3);
  });

  it('a database in a template\'s tree takes imported rows only with edit (P6-R68)', async () => {
    const t = await tasks(ali, 'Şablon ağacı', [[bea, 'edit_content'], [can, 'edit']]);
    const tpl = (await json(await send('POST', `/api/databases/${t.id}/templates`, ali, { title: 'Şablon' }))).template.id as string;
    const inner = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: tpl }, title: 'İç tablo', inline: true, properties: [], subpage_block: false });
    expect(inner.status, await inner.clone().text()).toBe(201);
    const innerId = (await json(inner)).page.id as string;
    expect(await refusal(await importCells(bea, innerId, ['title'], [['Üye']]))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await send('POST', `/api/databases/${innerId}/rows/import`, bea, { rows: [{ title: 'Üye' }] }))).toEqual({ status: 403, code: 'forbidden' });
    expect((await importCells(can, innerId, ['title'], [['Düzenleyen']])).status).toBe(201);
    const rowsIn = (await e.DB.prepare(`SELECT title, under_template FROM pages WHERE parent_id = ? AND kind = 'row'`).bind(innerId).all<{ title: string; under_template: number }>()).results;
    expect(rowsIn).toEqual([{ title: 'Düzenleyen', under_template: 1 }]);
  });

  it('rows written per imported row on the dense fixture', async () => {
    const { id, schema } = await newDb(ali, 'Yoğun', [
      { name: 'Durum', type: 'status' },
      { name: 'Bitiş', type: 'date' },
      { name: 'Not', type: 'rich_text' },
      { name: 'Tür', type: 'select' },
      { name: 'Etiketler', type: 'multi_select' },
      { name: 'Sorumlu', type: 'people' },
      { name: 'Puan', type: 'number' },
      { name: 'Bitti', type: 'checkbox' },
      { name: 'Bağlantı', type: 'url' },
      { name: 'E-posta', type: 'email' },
      { name: 'No', type: 'unique_id', config: { prefix: null } },
    ]);
    const names = ['Durum', 'Bitiş', 'Not', 'Tür', 'Etiketler', 'Sorumlu', 'Puan', 'Bitti', 'Bağlantı', 'E-posta'];
    const columns = ['title', ...names.map((n) => pid(schema, n))];
    const cells = Array.from({ length: 200 }, (_, i) => [
      `Görev ${i + 1} ${'ş'.repeat(40)}`,
      ['Başlanmadı', 'Sürüyor', 'Tamamlandı'][i % 3]!,
      `2026-12-${String((i % 28) + 1).padStart(2, '0')}`,
      `Not ${i}: ${'açıklama '.repeat(12)}`,
      ['Kitap', 'Dergi', 'Makale'][i % 3]!,
      'a, b, c',
      'bea@csv.test',
      String(i * 3),
      i % 2 ? 'evet' : 'hayır',
      `https://ornek.test/${i}`,
      `kisi${i}@ornek.test`,
    ]);
    let written = 0;
    // 400 rows in calls of 100 (a dense row is ~400 bytes: 200 would pass the 60 KB body).
    for (let call = 0; call < 4; call++) {
      const before = await importLog(ali);
      const res = await importCells(ali, id, columns, cells.slice((call % 2) * 100, (call % 2) * 100 + 100));
      expect(res.status, await res.clone().text()).toBe(201);
      expect((await json(res)).problems).toEqual([]);
      written += (await importLog(ali)) - before;
    }
    const perRow = written / 400;
    // Recorded in spec §12 and parity §2.19; it sets CSV_IMPORT_MAX_ROWS (F8).
    console.log(`import: ${perRow.toFixed(2)} D1 rows written per imported row (dense fixture, ${written} for 400 rows)`);
    expect(perRow).toBeLessThanOrEqual(IMPORT_ROWS_WRITTEN_PER_ROW);
    expect(CSV_IMPORT_MAX_ROWS).toBe(Math.floor(IMPORT_ROWS_PER_HOUR / IMPORT_ROWS_WRITTEN_PER_ROW / 100) * 100);
  });
});

describe('imported Markdown and pages the importer cannot see', () => {
  it('a mention, a page link and a subpage tag of a hidden page are stored by id only, never with the page\'s title (P5b-R45)', async () => {
    const { pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));
    const hidden = (await json(await send('POST', '/api/pages', owner, { parent: { kind: 'private', id: owner.id }, title: 'Gizli bütçe planı' }))).page.id as string;
    const page = await pageFor([[ali, 'full']]);
    const md = [`Bak: <mention-page id="${hidden}">Dosyadaki ad</mention-page>`, `<page-link id="${hidden}">Bağlantı adı</page-link>`, `<page id="${hidden}">Alt sayfa adı</page>`].join('\n');
    expect((await send('PUT', `/api/pages/${page}/content`, ali, { mode: 'append', markdown: md })).status).toBe(200);
    // The stored copy keeps the references by id only: neither the file's labels nor the page's title ...
    const stored = (await e.DB.prepare('SELECT content_md FROM pages WHERE id = ?1').bind(page).first<string>('content_md'))!;
    expect(stored).toContain(hidden);
    for (const label of ['Dosyadaki ad', 'Bağlantı adı', 'Alt sayfa adı', 'Gizli bütçe planı']) expect(stored).not.toContain(label);
    // ... and the importer, who cannot see it, reads placeholders (P5b-R43), never the page's title.
    const res = await send('GET', `/api/pages/${page}/content?format=markdown`, ali);
    const content = ((await res.json()) as { content: string }).content;
    expect(content).not.toContain(hidden);
    expect(content).not.toContain('Gizli bütçe planı');
    // The hidden page itself is untouched: not moved under the importer's page, not renamed.
    expect(await e.DB.prepare('SELECT parent_id, title FROM pages WHERE id = ?').bind(hidden).first()).toEqual({ parent_id: owner.id, title: 'Gizli bütçe planı' });
  });
});
