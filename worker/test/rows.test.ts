import { createExecutionContext, env, runDurableObjectAlarm, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import type { Level, Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { DbCacheStore, MAX_CACHE_BYTES } from '../src/databases/cache';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import worker from '../src/index';
import { dbHelpers, json, ops, pid, refusal, rows as dbRows } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { call, initialize } from './mcp-helpers';
import { until } from './room-client';

// Database rows (Plan 4 Task 6): rows are created and their values written through the one
// Workspace DO, which keeps two-way relations symmetric, numbers unique ids and computes formulas
// and rollups at write time (bypass writes, such as a title PATCH, are reconciled afterwards).

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@satirlar.test');
  ali = await newUser(owner, 'ali@satirlar.test', 'member');
  bea = await newUser(owner, 'bea@satirlar.test', 'member');
  can = await newUser(owner, 'can@satirlar.test', 'member');
  ts = await createTeamspace(owner, 'Satır alanı', 'closed');
});

/** The database fixtures (db-helpers.ts) bound to this file's owner and teamspace. */
const { pageFor, newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

type RowOut = {
  id: string; title: string; icon: string | null; level: Level; position: string; parent_item: string | null; unique_id: string | null;
  created_at: number; created_by: string; edited_at: number; edited_by: string; props_edited_at: number | null; values: Record<string, any>;
};

const rows = (who: Who, db: string, list: unknown[]) => dbRows<RowOut>(who, db, list);
const writeRaw = (who: Who, row: string, values: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  send('PATCH', `/api/pages/${row}/properties`, who, { values, ...extra });
async function write(who: Who, row: string, values: Record<string, unknown>): Promise<RowOut> {
  const res = await writeRaw(who, row, values);
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
  return (await json(res)).row as RowOut;
}
const stored = async (row: string) => {
  const r = (await e.DB.prepare('SELECT title, props, computed, unique_num, props_edited_at, dbv FROM pages WHERE id = ?').bind(row).first<{
    title: string; props: string | null; computed: string | null; unique_num: number | null; props_edited_at: number | null; dbv: number;
  }>())!;
  return { ...r, props: JSON.parse(r.props ?? '{}') as Record<string, any>, computed: JSON.parse(r.computed ?? '{}') as Record<string, any> };
};
const dbVersion = async (db: string) => (await e.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(db).first<number>('version'))!;
const top = async () => (await e.DB.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM changes`).first<number>('s'))!;
const changesSince = async (seq: number) =>
  (await e.DB.prepare('SELECT page_id, kind FROM changes WHERE seq > ? ORDER BY seq').bind(seq).all<{ page_id: string; kind: string }>()).results;
const workspaceStub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
/** Makes the pending recompute retry due now (the alarm leaves a retry alone before its time, P4-R62 M3). */
const retryDue = () => runInDurableObject(workspaceStub(), (inst: Workspace) => (inst as unknown as { ctx: DurableObjectState }).ctx.storage.put('pending_recompute_at', 0));
const text = (t: string) => [{ type: 'text', text: t, styles: {} }];
const sorted = (ids: string[]) => [...ids].sort();

describe('creating rows', () => {
  it('POST rows creates 3 rows with values, unique ids 1..3 and position order', async () => {
    const { id: db, schema } = await newDb(ali, 'Görevler', [
      { name: 'Adet', type: 'number' },
      { name: 'Kod', type: 'unique_id', config: { prefix: 'GRV' } },
    ]);
    const adet = pid(schema, 'Adet');
    const made = await rows(ali, db, [{ title: 'Bir', values: { [adet]: 1 } }, { title: 'İki', values: { [adet]: 2 } }, { title: 'Üç', icon: '🧪' }]);
    expect(made.map((r) => r.title)).toEqual(['Bir', 'İki', 'Üç']);
    expect(made.map((r) => r.unique_id)).toEqual(['GRV-1', 'GRV-2', 'GRV-3']);
    expect(made[0]!.position < made[1]!.position && made[1]!.position < made[2]!.position).toBe(true);
    expect(made[0]).toMatchObject({ level: 'full', created_by: ali.id, edited_by: ali.id, parent_item: null, icon: null, values: { [adet]: 1 } });
    expect(made[2]!.icon).toBe('🧪');
    expect(await stored(made[1]!.id)).toMatchObject({ unique_num: 2, props: { [adet]: 2 } });
    expect((await e.DB.prepare('SELECT next_unique_id FROM databases WHERE page_id = ?').bind(db).first('next_unique_id'))).toBe(4);
    // `after` puts a row between two others; a fourth gets the next number.
    const [mid] = await rows(ali, db, [{ title: 'Araya', after: made[0]!.id }]);
    expect(mid!.position > made[0]!.position && mid!.position < made[1]!.position).toBe(true);
    expect(mid!.unique_id).toBe('GRV-4');
  });

  it('POST /api/pages under a database creates a row through the same path (unique id assigned, status default set)', async () => {
    const { id: db, schema } = await newDb(ali, 'Durumlu', [{ name: 'Durum', type: 'status' }, { name: 'No', type: 'unique_id' }]);
    const durum = schema.properties.find((p) => p.name === 'Durum')!;
    const res = await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: db }, title: 'Satır' });
    expect(res.status).toBe(201);
    const { page } = await json(res);
    expect(page).toMatchObject({ kind: 'row', parent_kind: 'database', parent_id: db, title: 'Satır', level: 'full' });
    const s = await stored(page.id);
    expect(s.unique_num).toBe(1);
    expect(s.props).toEqual({ [durum.id]: (durum.config as { default: string }).default });
    expect(s.dbv).toBe(await dbVersion(db));
  });

  it('20 concurrent creates get unique ids 1..20', async () => {
    const { id: db } = await newDb(ali, 'Yarış', [{ name: 'No', type: 'unique_id' }]);
    const made = await Promise.all(Array.from({ length: 20 }, (_, i) => rows(ali, db, [{ title: `R${i}` }])));
    const nums = made.map((r) => Number(r[0]!.unique_id)).sort((a, b) => a - b);
    expect(nums).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  it('creating needs edit_content on the database; a view member gets 403, an invisible database 404', async () => {
    const { id: db } = await newDb(ali, 'İzinli', [], [[bea, 'edit_content'], [can, 'view']]);
    expect((await rows(bea, db, [{ title: 'Bea' }]))[0]!.level).toBe('edit_content');
    expect(await refusal(await send('POST', `/api/databases/${db}/rows`, can, { rows: [{ title: 'x' }] }))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await send('POST', `/api/databases/${db}/rows`, owner, { rows: [{ title: 'x' }] }))).toEqual({ status: 404, code: 'page_not_found' });
    expect((await send('POST', `/api/databases/${db}/rows`, ali, { rows: Array.from({ length: 21 }, () => ({})) })).status).toBe(400);
  });
});

describe('writing values', () => {
  it('each type: a valid value round-trips; an invalid one → invalid_property_value {property: <name>}', async () => {
    const { id: other } = await newDb(ali, 'Hedef');
    const [target] = await rows(ali, other, [{ title: 'Hedef satır' }]);
    const { id: db } = await newDb(ali, 'Türler', [
      { name: 'Metin', type: 'rich_text' }, { name: 'Sayı', type: 'number' },
      { name: 'Seçim', type: 'select', config: { options: [{ name: 'Kırmızı' }] } }, { name: 'Etiketler', type: 'multi_select' },
      { name: 'Durum', type: 'status' }, { name: 'Tarih', type: 'date' }, { name: 'Kişi', type: 'people' }, { name: 'Dosyalar', type: 'files' },
      { name: 'Onay', type: 'checkbox' }, { name: 'Bağlantı', type: 'url' }, { name: 'E-posta', type: 'email' }, { name: 'Telefon', type: 'phone' },
      { name: 'Konum', type: 'place' },
    ]);
    const schema = await ops(ali, db, [{ op: 'add', property: { name: 'İlişki', type: 'relation', config: { target: other } } }]);
    const p = (n: string) => pid(schema, n);
    const kirmizi = (schema.properties.find((x) => x.name === 'Seçim')!.config as { options: { id: string }[] }).options[0]!.id;
    const durum = (schema.properties.find((x) => x.name === 'Durum')!.config as { options: { id: string }[] }).options[1]!.id;
    const [row] = await rows(ali, db, [{ title: 'Satır' }]);
    const valid: Record<string, unknown> = {
      [p('Metin')]: text('merhaba'), [p('Sayı')]: 3.5, [p('Seçim')]: kirmizi, [p('Durum')]: durum,
      [p('Tarih')]: { start: '2026-11-30', end: null, tz: null }, [p('Kişi')]: [bea.id], [p('Dosyalar')]: [{ name: 'a.pdf', url: 'https://example.test/a.pdf' }],
      [p('Onay')]: true, [p('Bağlantı')]: 'https://example.test', [p('E-posta')]: 'a@example.test', [p('Telefon')]: '+90 555',
      [p('Konum')]: { name: 'Ofis', address: 'Kadıköy', lat: 40.99, lng: 29.03 }, [p('İlişki')]: [target!.id],
    };
    const out = await write(ali, row!.id, valid);
    for (const [k, v] of Object.entries(valid)) expect(out.values[k], k).toEqual(v);
    expect((await stored(row!.id)).props).toMatchObject(valid);
    // A select written by name finds its option; multi_select by name too.
    const named = await write(ali, row!.id, { [p('Seçim')]: { name: 'Kırmızı' }, [p('Etiketler')]: [{ name: 'acil' }] });
    expect(named.values[p('Seçim')]).toBe(kirmizi);
    const invalid: [string, unknown][] = [
      ['Metin', 5], ['Sayı', 'beş'], ['Seçim', 'yok-id'], ['Tarih', '30.11.2026'], ['Kişi', ['kimse']], ['Dosyalar', [{ name: 'x', url: 'javascript:1' }]],
      ['Onay', 'evet'], ['Bağlantı', 'javascript:alert(1)'], ['Konum', { lat: 500 }], ['İlişki', ['not-a-uuid']],
    ];
    for (const [name, v] of invalid) {
      expect(await refusal(await writeRaw(ali, row!.id, { [p(name)]: v })), name).toEqual({ status: 400, code: 'invalid_property_value', params: { property: name } });
    }
    // Nothing of a refused write is kept.
    expect((await stored(row!.id)).props[p('Sayı')]).toBe(3.5);
  });

  it('formula and created_time → property_read_only; an unknown status → invalid_status_option; an unknown key → property_not_found', async () => {
    const { id: db } = await newDb(ali, 'Salt okunur', [{ name: 'Oluşturma', type: 'created_time' }, { name: 'Durum', type: 'status' }]);
    const schema = await ops(ali, db, [{ op: 'add', property: { name: 'F', type: 'formula', config: { expression: '1 + 1' } } }]);
    const [row] = await rows(ali, db, [{ title: 'r' }]);
    expect(await refusal(await writeRaw(ali, row!.id, { [pid(schema, 'F')]: 3 }))).toEqual({ status: 400, code: 'property_read_only', params: { property: 'F' } });
    expect(await refusal(await writeRaw(ali, row!.id, { [pid(schema, 'Oluşturma')]: 3 }))).toEqual({ status: 400, code: 'property_read_only', params: { property: 'Oluşturma' } });
    expect(await refusal(await writeRaw(ali, row!.id, { [pid(schema, 'Durum')]: 'nope' }))).toEqual({ status: 400, code: 'invalid_status_option', params: { option: 'nope' } });
    expect((await refusal(await writeRaw(ali, row!.id, { yokboyle: 1 }))).code).toBe('property_not_found');
    // A page that is not a row.
    expect(await refusal(await writeRaw(ali, db, { title: 'x' }))).toEqual({ status: 400, code: 'not_a_row' });
  });

  it('a select {name} adds the option once even when two rows send it together', async () => {
    const { id: db, schema } = await newDb(ali, 'Seçenekler', [{ name: 'Tür', type: 'select' }]);
    const tur = pid(schema, 'Tür');
    const made = await rows(ali, db, [{ title: 'a', values: { [tur]: { name: 'Yeni' } } }, { title: 'b', values: { [tur]: { name: 'Yeni' } } }]);
    const after = JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema'))!) as Schema;
    const opts = (after.properties.find((p) => p.id === tur)!.config as { options: { id: string; name: string }[] }).options;
    expect(opts.map((o) => o.name)).toEqual(['Yeni']);
    expect(made[0]!.values[tur]).toBe(opts[0]!.id);
    expect(made[1]!.values[tur]).toBe(opts[0]!.id);
    // Two requests at once: still one more option.
    const [r1, r2] = made;
    await Promise.all([write(ali, r1!.id, { [tur]: { name: 'Öteki' } }), write(ali, r2!.id, { [tur]: { name: 'Öteki' } })]);
    const again = JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema'))!) as Schema;
    expect((again.properties.find((p) => p.id === tur)!.config as { options: { name: string }[] }).options.map((o) => o.name)).toEqual(['Yeni', 'Öteki']);
  });

  it('a title key writes the page title and its search copy', async () => {
    const { id: db } = await newDb(ali, 'Başlıklar');
    const [row] = await rows(ali, db, [{ title: 'Eski' }]);
    const out = await write(ali, row!.id, { title: 'Yeni İş' });
    expect(out.title).toBe('Yeni İş');
    expect(await e.DB.prepare('SELECT title, search_title FROM pages WHERE id = ?').bind(row!.id).first()).toEqual({ title: 'Yeni İş', search_title: 'yeni is' });
  });

  it('concurrent writes of two properties of one row keep both', async () => {
    const { id: db, schema } = await newDb(ali, 'Eşzamanlı', [{ name: 'A', type: 'number' }, { name: 'B', type: 'number' }]);
    const [row] = await rows(ali, db, [{ title: 'r' }]);
    await Promise.all([write(ali, row!.id, { [pid(schema, 'A')]: 1 }), write(ali, row!.id, { [pid(schema, 'B')]: 2 })]);
    expect((await stored(row!.id)).props).toEqual({ [pid(schema, 'A')]: 1, [pid(schema, 'B')]: 2 });
  });

  it('edit_content on the database writes values; view → 403; a locked row → 409 page_locked; a trashed row → 404', async () => {
    const { id: db, schema } = await newDb(ali, 'Seviyeler', [{ name: 'N', type: 'number' }], [[bea, 'edit_content'], [can, 'view']]);
    const n = pid(schema, 'N');
    const [row] = await rows(ali, db, [{ title: 'r' }]);
    expect((await write(bea, row!.id, { [n]: 5 })).values[n]).toBe(5);
    expect(await refusal(await writeRaw(can, row!.id, { [n]: 6 }))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await writeRaw(owner, row!.id, { [n]: 6 }))).toEqual({ status: 404, code: 'page_not_found' });
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(row!.id).run();
    expect(await refusal(await writeRaw(bea, row!.id, { [n]: 6 }))).toEqual({ status: 409, code: 'page_locked' });
    await e.DB.prepare('UPDATE pages SET locked = 0 WHERE id = ?').bind(row!.id).run();
    expect((await send('DELETE', `/api/pages/${row!.id}`, ali)).status).toBe(200);
    expect(await refusal(await writeRaw(bea, row!.id, { [n]: 7 }))).toEqual({ status: 404, code: 'page_not_found' });
  });

  it('if_unchanged_since older than the last property write → 409 page_conflict with the current row', async () => {
    const { id: db, schema } = await newDb(ali, 'Çakışma', [{ name: 'N', type: 'number' }]);
    const n = pid(schema, 'N');
    const [row] = await rows(ali, db, [{ title: 'r' }]);
    const first = await write(ali, row!.id, { [n]: 1 });
    expect(first.props_edited_at).toBeGreaterThan(0);
    // The time read with the row: accepted.
    const ok = await writeRaw(ali, row!.id, { [n]: 2 }, { if_unchanged_since: first.props_edited_at });
    expect(ok.status).toBe(200);
    const second = (await json(ok)).row as RowOut;
    // The first time again: stale.
    const res = await writeRaw(ali, row!.id, { [n]: 3 }, { if_unchanged_since: first.props_edited_at! - 1 });
    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body).toMatchObject({ code: 'page_conflict', params: { edited_at: second.props_edited_at }, current_properties: { [n]: 2 } });
    expect(body.properties_edited_at).toBe(new Date(second.props_edited_at!).toISOString());
    expect((await stored(row!.id)).props[n]).toBe(2);
  });

  it('a page_conflict on properties has current_properties and properties_edited_at and no current_markdown', async () => {
    const { id: db, schema } = await newDb(ali, 'Çakışma 2', [{ name: 'N', type: 'number' }]);
    const [row] = await rows(ali, db, [{ title: 'r', values: { [pid(schema, 'N')]: 1 } }]);
    const body = await json(await writeRaw(ali, row!.id, { [pid(schema, 'N')]: 2 }, { if_unchanged_since: 1 }));
    expect(Object.keys(body).sort()).toEqual(['code', 'current_properties', 'error', 'params', 'properties_edited_at']);
    expect(body.error).toBe('Sayfa aynı anda değişti; yeniden deneyin.');
  });

  it('a value write logs one "row" change and no tree change', async () => {
    const { id: db, schema } = await newDb(ali, 'Günlük', [{ name: 'N', type: 'number' }]);
    const [row] = await rows(ali, db, [{ title: 'r' }]);
    const v = await dbVersion(db);
    const seq = await top();
    await write(ali, row!.id, { [pid(schema, 'N')]: 4 });
    expect(await changesSince(seq)).toEqual([{ page_id: row!.id, kind: 'row' }]);
    expect(await dbVersion(db)).toBe(v + 1);
    expect((await stored(row!.id)).dbv).toBe(v + 1);
  });
});

describe('relations', () => {
  async function pair(name: string, config: Record<string, unknown> = {}) {
    const { id: a } = await newDb(ali, `${name} A`);
    const { id: b } = await newDb(ali, `${name} B`);
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: b, ...config }, two_way: true, partner_name: 'Geri' } }]);
    const sb = JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(b).first<string>('schema'))!) as Schema;
    return { a, b, rel: pid(sa, 'Bağ'), back: pid(sb, 'Geri'), sb };
  }

  it('two-way relation stays symmetric', async () => {
    const { a, b, rel, back } = await pair('Simetri');
    const [a1] = await rows(ali, a, [{ title: 'A1' }]);
    const [b1, b2] = await rows(ali, b, [{ title: 'B1' }, { title: 'B2' }]);
    await write(ali, a1!.id, { [rel]: [b1!.id, b2!.id] });
    expect((await stored(b1!.id)).props[back]).toEqual([a1!.id]);
    expect((await stored(b2!.id)).props[back]).toEqual([a1!.id]);
    await write(ali, a1!.id, { [rel]: [b2!.id] });
    expect((await stored(b1!.id)).props[back] ?? []).toEqual([]);
    expect((await stored(b2!.id)).props[back]).toEqual([a1!.id]);
    // Writing the other side mirrors back.
    await write(ali, b1!.id, { [back]: [a1!.id] });
    expect(sorted((await stored(a1!.id)).props[rel])).toEqual(sorted([b1!.id, b2!.id]));
  });

  it('limit 1 on the partner moves the target', async () => {
    const { a, b, rel, back, sb } = await pair('Tekil');
    await ops(ali, b, [{ op: 'update', id: back, config: { limit: 1 } }]);
    void sb;
    const [a1, a2] = await rows(ali, a, [{ title: 'A1' }, { title: 'A2' }]);
    const [b1] = await rows(ali, b, [{ title: 'B1' }]);
    await write(ali, a1!.id, { [rel]: [b1!.id] });
    expect((await stored(b1!.id)).props[back]).toEqual([a1!.id]);
    await write(ali, a2!.id, { [rel]: [b1!.id] });
    // B1 can point at one A only: A2 took it, so A1 lost B1.
    expect((await stored(b1!.id)).props[back]).toEqual([a2!.id]);
    expect((await stored(a1!.id)).props[rel] ?? []).toEqual([]);
    // limit 1 on the written side keeps the last id.
    await ops(ali, a, [{ op: 'update', id: rel, config: { limit: 1 } }]);
    const [b2, b3] = await rows(ali, b, [{ title: 'B2' }, { title: 'B3' }]);
    expect((await write(ali, a1!.id, { [rel]: [b2!.id, b3!.id] })).values[rel]).toEqual([b3!.id]);
  });

  it('limit 1 replaces a trashed or invisible current target (P4-R60 I2)', async () => {
    const { a, b, rel, back } = await pair('Değişen', { limit: 1 });
    const [a1] = await rows(ali, a, [{ title: 'A1' }]);
    const [b1, b2, b3] = await rows(ali, b, [{ title: 'B1' }, { title: 'B2' }, { title: 'B3' }]);
    await write(ali, a1!.id, { [rel]: [b1!.id] });
    expect((await send('DELETE', `/api/pages/${b1!.id}`, ali)).status).toBe(200);
    expect((await write(ali, a1!.id, { [rel]: [b2!.id] })).values[rel]).toEqual([b2!.id]);
    expect((await stored(b1!.id)).props[back] ?? []).toEqual([]);
    expect((await stored(b2!.id)).props[back]).toEqual([a1!.id]);
    // B3 has its own permissions that leave bea out; bea writes the relation anyway.
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?`).bind(b3!.id),
      e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, 'full')`).bind(`c:${b3!.id}`, `u:${ali.id}`),
    ]);
    await write(ali, a1!.id, { [rel]: [b3!.id] });
    const parentOfA = (await e.DB.prepare('SELECT acl_id FROM pages WHERE id = ?').bind(a).first<string>('acl_id'))!;
    await e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, 'edit_content')`).bind(parentOfA, `u:${bea.id}`).run();
    const parentOfB = (await e.DB.prepare('SELECT acl_id FROM pages WHERE id = ?').bind(b).first<string>('acl_id'))!;
    await e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, 'view')`).bind(parentOfB, `u:${bea.id}`).run();
    expect((await write(bea, a1!.id, { [rel]: [b2!.id] })).values[rel]).toEqual([b2!.id]);
    expect((await stored(b3!.id)).props[back] ?? []).toEqual([]);
    expect((await stored(b2!.id)).props[back]).toEqual([a1!.id]);
  });

  it('a limit-1 partner re-pointed while its old holder is in the trash stays two-sided after the restore (P4-R60 I3)', async () => {
    const { a, b, rel, back } = await pair('Çöpte tutan');
    await ops(ali, b, [{ op: 'update', id: back, config: { limit: 1 } }]);
    const [a1, a2] = await rows(ali, a, [{ title: 'A1' }, { title: 'A2' }]);
    const [b1] = await rows(ali, b, [{ title: 'B1' }]);
    await write(ali, a1!.id, { [rel]: [b1!.id] });
    expect((await send('DELETE', `/api/pages/${a1!.id}`, ali)).status).toBe(200);
    await write(ali, a2!.id, { [rel]: [b1!.id] });
    expect((await stored(b1!.id)).props[back]).toEqual([a2!.id]);
    expect((await stored(a1!.id)).props[rel] ?? []).toEqual([]);
    expect((await send('POST', `/api/pages/${a1!.id}/restore`, ali, {})).status).toBe(200);
    expect((await stored(a1!.id)).props[rel] ?? []).toEqual([]);
    expect((await stored(a2!.id)).props[rel]).toEqual([b1!.id]);
    expect((await stored(b1!.id)).props[back]).toEqual([a2!.id]);
  });

  it('two relations of one row to the same target row mirror both partner lists (P4-R61 N1)', async () => {
    const { id: a } = await newDb(ali, 'İki bağ A');
    const { id: b } = await newDb(ali, 'İki bağ B');
    const sa = await ops(ali, a, [
      { op: 'add', property: { name: 'R1', type: 'relation', config: { target: b }, two_way: true, partner_name: 'P1' } },
      { op: 'add', property: { name: 'R2', type: 'relation', config: { target: b }, two_way: true, partner_name: 'P2' } },
    ]);
    const sb = JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(b).first<string>('schema'))!) as Schema;
    const [b1, b2] = await rows(ali, b, [{ title: 'B1' }, { title: 'B2' }]);
    const [a1] = await rows(ali, a, [{ title: 'A1' }]);
    await write(ali, a1!.id, { [pid(sa, 'R1')]: [b1!.id], [pid(sa, 'R2')]: [b1!.id] });
    expect((await stored(b1!.id)).props).toEqual({ [pid(sb, 'P1')]: [a1!.id], [pid(sb, 'P2')]: [a1!.id] });
    // A created row's values take the same path.
    const [a2] = await rows(ali, a, [{ title: 'A2', values: { [pid(sa, 'R1')]: [b2!.id], [pid(sa, 'R2')]: [b2!.id] } }]);
    expect((await stored(b2!.id)).props).toEqual({ [pid(sb, 'P1')]: [a2!.id], [pid(sb, 'P2')]: [a2!.id] });
  });

  it('a pair within one database written both ways at once keeps both partner lists (P4-R61 N1)', async () => {
    const { id: db } = await newDb(ali, 'Engeller');
    const s = await ops(ali, db, [{ op: 'sub_items', on: true, parent_name: 'Blocked by', children_name: 'Blocking' }]);
    const [x, y] = await rows(ali, db, [{ title: 'X' }, { title: 'Y' }]);
    await write(ali, x!.id, { [pid(s, 'Blocked by')]: [y!.id], [pid(s, 'Blocking')]: [y!.id] });
    expect((await stored(y!.id)).props).toEqual({ [pid(s, 'Blocking')]: [x!.id], [pid(s, 'Blocked by')]: [x!.id] });
    expect((await stored(x!.id)).props).toEqual({ [pid(s, 'Blocked by')]: [y!.id], [pid(s, 'Blocking')]: [y!.id] });
  });

  it('clearing a limit-1 relation keeps a trashed target the writer never saw; writing a target still replaces it (P4-R61 N3)', async () => {
    const { a, b, rel, back } = await pair('Boşaltma', { limit: 1 });
    const [a1] = await rows(ali, a, [{ title: 'A1' }]);
    const [b1, b2] = await rows(ali, b, [{ title: 'B1' }, { title: 'B2' }]);
    await write(ali, a1!.id, { [rel]: [b1!.id] });
    expect((await send('DELETE', `/api/pages/${b1!.id}`, ali)).status).toBe(200);
    await write(ali, a1!.id, { [rel]: [] });
    expect((await stored(a1!.id)).props[rel]).toEqual([b1!.id]);
    expect((await send('POST', `/api/pages/${b1!.id}/restore`, ali, {})).status).toBe(200);
    expect((await stored(b1!.id)).props[back]).toEqual([a1!.id]);
    // A target written replaces it (I2).
    await write(ali, a1!.id, { [rel]: [b2!.id] });
    expect((await stored(a1!.id)).props[rel]).toEqual([b2!.id]);
    expect((await stored(b1!.id)).props[back] ?? []).toEqual([]);
  });

  it('a partner whose list does not hold the row is not written (P4-R60 M1)', async () => {
    const { a, b, rel, back } = await pair('Asimetrik');
    const [a1] = await rows(ali, a, [{ title: 'A1' }]);
    const [b1, b2] = await rows(ali, b, [{ title: 'B1' }, { title: 'B2' }]);
    await write(ali, a1!.id, { [rel]: [b1!.id, b2!.id] });
    // B2 lost A1 behind the DO's back (an asymmetric pair).
    const props = (await stored(b2!.id)).props;
    delete props[back];
    await e.DB.prepare('UPDATE pages SET props = ? WHERE id = ?').bind(JSON.stringify(props), b2!.id).run();
    const seq = await top();
    await write(ali, a1!.id, { [rel]: [b1!.id] });
    expect(await changesSince(seq)).toEqual([{ page_id: a1!.id, kind: 'row' }]);
  });

  it('a self two-way relation mirrors in one property', async () => {
    const { id: db } = await newDb(ali, 'Kendine');
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Bağlı', type: 'relation', config: { target: db }, two_way: true } }]);
    const rel = pid(s, 'Bağlı');
    const [x, y] = await rows(ali, db, [{ title: 'X' }, { title: 'Y' }]);
    await write(ali, x!.id, { [rel]: [y!.id] });
    expect((await stored(y!.id)).props[rel]).toEqual([x!.id]);
    await write(ali, x!.id, { [rel]: [] });
    expect((await stored(y!.id)).props[rel] ?? []).toEqual([]);
  });

  it('concurrent relation writes keep the target’s list complete and symmetric', async () => {
    const { a, b, rel, back } = await pair('Yarış');
    const [a1, a2] = await rows(ali, a, [{ title: 'A1' }, { title: 'A2' }]);
    const [b1] = await rows(ali, b, [{ title: 'B' }]);
    await Promise.all([write(ali, a1!.id, { [rel]: [b1!.id] }), write(ali, a2!.id, { [rel]: [b1!.id] })]);
    expect(sorted((await stored(b1!.id)).props[back])).toEqual(sorted([a1!.id, a2!.id]));
  });

  it('a relation to an invisible page → relation_target_not_found', async () => {
    const { id: hidden } = await newDb(owner, 'Gizli hedef');
    const [secret] = await rows(owner, hidden, [{ title: 'Gizli' }]);
    const { id: db } = await newDb(ali, 'Görünür');
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: db } } }]);
    const [row] = await rows(ali, db, [{ title: 'r' }]);
    expect(await refusal(await writeRaw(ali, row!.id, { [pid(s, 'Bağ')]: [secret!.id] }))).toEqual({ status: 404, code: 'relation_target_not_found' });
    // A row of another database than the relation's target is not found either.
    const { id: other } = await newDb(ali, 'Başka');
    const [elsewhere] = await rows(ali, other, [{ title: 'e' }]);
    expect((await refusal(await writeRaw(ali, row!.id, { [pid(s, 'Bağ')]: [elsewhere!.id] }))).code).toBe('relation_target_not_found');
  });
});

describe('computed values', () => {
  it('Toplam = prop("Adet") * prop("Fiyat") is in computed after the write', async () => {
    const { id: db } = await newDb(ali, 'Sipariş', [{ name: 'Adet', type: 'number' }, { name: 'Fiyat', type: 'number' }]);
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Toplam', type: 'formula', config: { expression: 'prop("Adet") * prop("Fiyat")' } } }]);
    const [row] = await rows(ali, db, [{ title: 'r', values: { [pid(s, 'Adet')]: 3, [pid(s, 'Fiyat')]: 5 } }]);
    expect(row!.values[pid(s, 'Toplam')]).toEqual({ t: 'number', v: 15 });
    const out = await write(ali, row!.id, { [pid(s, 'Adet')]: 4 });
    expect(out.values[pid(s, 'Toplam')]).toEqual({ t: 'number', v: 20 });
    expect((await stored(row!.id)).computed[pid(s, 'Toplam')]).toEqual({ t: 'number', v: 20 });
  });

  it('adding a formula computes it for the existing rows', async () => {
    const { id: db, schema } = await newDb(ali, 'Sonradan', [{ name: 'N', type: 'number' }]);
    const [row] = await rows(ali, db, [{ title: 'r', values: { [pid(schema, 'N')]: 7 } }]);
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'İki kat', type: 'formula', config: { expression: 'prop("N") * 2' } } }]);
    expect((await stored(row!.id)).computed[pid(s, 'İki kat')]).toEqual({ t: 'number', v: 14 });
  });

  it('a rollup sum over two related rows follows a related row’s change', async () => {
    const { id: b, schema: sbs } = await newDb(ali, 'Puanlar', [{ name: 'Puan', type: 'number' }]);
    const { id: a } = await newDb(ali, 'Toplamlar');
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: b } } }]);
    const sa2 = await ops(ali, a, [{ op: 'add', property: { name: 'Toplam', type: 'rollup', config: { relation: pid(sa, 'Bağ'), target: pid(sbs, 'Puan'), function: 'sum' } } }]);
    const puan = pid(sbs, 'Puan');
    const [b1, b2] = await rows(ali, b, [{ title: 'B1', values: { [puan]: 2 } }, { title: 'B2', values: { [puan]: 3 } }]);
    const [a1] = await rows(ali, a, [{ title: 'A1', values: { [pid(sa, 'Bağ')]: [b1!.id, b2!.id] } }]);
    expect(a1!.values[pid(sa2, 'Toplam')]).toEqual({ t: 'number', v: 5 });
    await write(ali, b1!.id, { [puan]: 10 });
    expect((await stored(a1!.id)).computed[pid(sa2, 'Toplam')]).toEqual({ t: 'number', v: 13 });
  });

  it('a formula over a rollup over a formula in another database follows a change two hops away', async () => {
    const { id: c, schema: sc0 } = await newDb(ali, 'Notlar', [{ name: 'Not', type: 'number' }]);
    const sc = await ops(ali, c, [{ op: 'add', property: { name: 'On kat', type: 'formula', config: { expression: 'prop("Not") * 10' } } }]);
    const { id: b } = await newDb(ali, 'Dersler');
    const sb1 = await ops(ali, b, [{ op: 'add', property: { name: 'Notları', type: 'relation', config: { target: c } } }]);
    const sb = await ops(ali, b, [{ op: 'add', property: { name: 'Toplam', type: 'rollup', config: { relation: pid(sb1, 'Notları'), target: pid(sc, 'On kat'), function: 'sum' } } }]);
    const { id: a } = await newDb(ali, 'Öğrenciler');
    const sa1 = await ops(ali, a, [{ op: 'add', property: { name: 'Ders', type: 'relation', config: { target: b } } }]);
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Sonuç', type: 'formula', config: { expression: 'prop("Ders").first().prop("Toplam") + 1' } } }]);
    const [c1] = await rows(ali, c, [{ title: 'n', values: { [pid(sc0, 'Not')]: 2 } }]);
    const [b1] = await rows(ali, b, [{ title: 'd', values: { [pid(sb, 'Notları')]: [c1!.id] } }]);
    const [a1] = await rows(ali, a, [{ title: 'ö', values: { [pid(sa1, 'Ders')]: [b1!.id] } }]);
    expect(a1!.values[pid(sa, 'Sonuç')]).toEqual({ t: 'number', v: 21 });
    await write(ali, c1!.id, { [pid(sc0, 'Not')]: 5 });
    expect((await stored(b1!.id)).computed[pid(sb, 'Toplam')]).toEqual({ t: 'number', v: 50 });
    expect((await stored(a1!.id)).computed[pid(sa, 'Sonuç')]).toEqual({ t: 'number', v: 51 });
  });

  it('a row title PATCH through /api/pages/:id updates a show_original rollup in the other database by the next read', async () => {
    const { id: b } = await newDb(ali, 'Kişiler');
    const { id: a } = await newDb(ali, 'Ekipler');
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Üyeler', type: 'relation', config: { target: b } } }]);
    const sa2 = await ops(ali, a, [{ op: 'add', property: { name: 'Adlar', type: 'rollup', config: { relation: pid(sa, 'Üyeler'), target: 'title', function: 'show_original' } } }]);
    const [b1] = await rows(ali, b, [{ title: 'Ayşe' }]);
    const [a1] = await rows(ali, a, [{ title: 'Ekip', values: { [pid(sa, 'Üyeler')]: [b1!.id] } }]);
    expect(a1!.values[pid(sa2, 'Adlar')]).toEqual({ t: 'list', v: [{ t: 'text', v: 'Ayşe' }] });
    expect((await send('PATCH', `/api/pages/${b1!.id}`, ali, { title: 'Ayşe Y.' })).status).toBe(200);
    await until(async () => JSON.stringify((await stored(a1!.id)).computed[pid(sa2, 'Adlar')]) === JSON.stringify({ t: 'list', v: [{ t: 'text', v: 'Ayşe Y.' }] }));
  });

  it('trashing a related row drops it from a count rollup', async () => {
    const { id: b } = await newDb(ali, 'Sayılanlar');
    const { id: a } = await newDb(ali, 'Sayanlar');
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: b } } }]);
    const sa2 = await ops(ali, a, [{ op: 'add', property: { name: 'Sayı', type: 'rollup', config: { relation: pid(sa, 'Bağ'), target: 'title', function: 'count' } } }]);
    const [b1, b2] = await rows(ali, b, [{ title: 'x' }, { title: 'y' }]);
    const [a1] = await rows(ali, a, [{ title: 'a', values: { [pid(sa, 'Bağ')]: [b1!.id, b2!.id] } }]);
    expect(a1!.values[pid(sa2, 'Sayı')]).toEqual({ t: 'number', v: 2 });
    expect((await send('DELETE', `/api/pages/${b2!.id}`, ali)).status).toBe(200);
    await until(async () => (await stored(a1!.id)).computed[pid(sa2, 'Sayı')]?.v === 1);
    expect((await send('POST', `/api/pages/${b2!.id}/restore`, ali, {})).status).toBe(200);
    await until(async () => (await stored(a1!.id)).computed[pid(sa2, 'Sayı')]?.v === 2);
    // MCP's trash-page bypasses the DO the same way and catches it up too (P4-R60 M5).
    const token = await mintToken(ali);
    await initialize(token);
    expect((await call(token, 'trash-page', { id: b1!.id })).isError).toBe(false);
    await until(async () => (await stored(a1!.id)).computed[pid(sa2, 'Sayı')]?.v === 1);
  });

  it('a formula over a relation list follows a related row’s rename and trash: length(), format(), join() (P4-R60 I1)', async () => {
    const { id: b } = await newDb(ali, 'Liste B');
    const { id: a } = await newDb(ali, 'Liste A');
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Tasks', type: 'relation', config: { target: b } } }]);
    const sf = await ops(ali, a, [
      { op: 'add', property: { name: 'Sayı', type: 'formula', config: { expression: 'prop("Tasks").length()' } } },
      { op: 'add', property: { name: 'Adlar', type: 'formula', config: { expression: 'format(prop("Tasks"))' } } },
      { op: 'add', property: { name: 'Birleşik', type: 'formula', config: { expression: 'prop("Tasks").map(current.format()).join("|")' } } },
    ]);
    const [b1, b2] = await rows(ali, b, [{ title: 'Bir' }, { title: 'İki' }]);
    const [a1] = await rows(ali, a, [{ title: 'a', values: { [pid(sa, 'Tasks')]: [b1!.id, b2!.id] } }]);
    expect(a1!.values[pid(sf, 'Sayı')]).toEqual({ t: 'number', v: 2 });
    expect(a1!.values[pid(sf, 'Adlar')].v).toContain('İki');
    expect(a1!.values[pid(sf, 'Birleşik')]).toEqual({ t: 'text', v: 'Bir|İki' });
    expect((await send('PATCH', `/api/pages/${b1!.id}`, ali, { title: 'Bir!' })).status).toBe(200);
    expect((await send('DELETE', `/api/pages/${b2!.id}`, ali)).status).toBe(200);
    await until(async () => {
      const c = (await stored(a1!.id)).computed;
      return c[pid(sf, 'Sayı')]?.v === 1 && c[pid(sf, 'Birleşik')]?.v === 'Bir!';
    });
    const c = (await stored(a1!.id)).computed;
    expect(c[pid(sf, 'Adlar')].v).toContain('Bir!');
    expect(c[pid(sf, 'Adlar')].v).not.toContain('İki');
  });

  it('a rollup over a relation follows the third database’s trash (P4-R60 M9)', async () => {
    const { id: c } = await newDb(ali, 'Üçüncü');
    const { id: b } = await newDb(ali, 'İkinci');
    const sb = await ops(ali, b, [{ op: 'add', property: { name: 'Ötesi', type: 'relation', config: { target: c } } }]);
    const { id: a } = await newDb(ali, 'Birinci');
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: b } } }]);
    const sa2 = await ops(ali, a, [{ op: 'add', property: { name: 'Uzak', type: 'rollup', config: { relation: pid(sa, 'Bağ'), target: pid(sb, 'Ötesi'), function: 'count_values' } } }]);
    const [c1, c2] = await rows(ali, c, [{ title: 'c1' }, { title: 'c2' }]);
    const [b1] = await rows(ali, b, [{ title: 'b1', values: { [pid(sb, 'Ötesi')]: [c1!.id, c2!.id] } }]);
    const [a1] = await rows(ali, a, [{ title: 'a1', values: { [pid(sa, 'Bağ')]: [b1!.id] } }]);
    expect(a1!.values[pid(sa2, 'Uzak')]).toEqual({ t: 'number', v: 2 });
    expect((await send('DELETE', `/api/pages/${c2!.id}`, ali)).status).toBe(200);
    await until(async () => (await stored(a1!.id)).computed[pid(sa2, 'Uzak')]?.v === 1);
  });

  it('REST takes one strict date format: an offset or Z is refused, as written values only (P5-R79)', async () => {
    const { id: db, schema } = await newDb(ali, 'Katı tarih', [{ name: 'Tarih', type: 'date' }]);
    const tarih = pid(schema, 'Tarih');
    for (const start of ['2026-12-01T10:00Z', '2026-12-01T10:00+03:00', '2026-12-01T10:00:00']) {
      const res = await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'r', values: { [tarih]: { start, end: null, tz: null } } }] });
      expect(await refusal(res), start).toEqual({ status: 400, code: 'invalid_property_value', params: { property: 'Tarih' } });
    }
    expect((await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'r', values: { [tarih]: { start: '2026-12-01T10:00', end: null, tz: 'UTC' } } }] })).status).toBe(201);
  });

  it('write-time formulas use the workspace time zone: 22:30 UTC is the next day in Istanbul (P4-R60 M4); a floating date-time reads as written (P5-R75)', async () => {
    const { id: db, schema } = await newDb(ali, 'Saat dilimi', [{ name: 'Tarih', type: 'date' }]);
    const s = await ops(ali, db, [
      { op: 'add', property: { name: 'Gün', type: 'formula', config: { expression: 'formatDate(prop("Tarih"), "YYYY-MM-DD HH:mm")' } } },
      { op: 'add', property: { name: 'Anı', type: 'formula', config: { expression: 'parseDate("2026-11-29T22:30Z")' } } },
    ]);
    const [row] = await rows(ali, db, [{ title: 'r', values: { [pid(schema, 'Tarih')]: { start: '2026-11-29T22:30', end: null, tz: null } } }]);
    expect(row!.values[pid(s, 'Gün')]).toEqual({ t: 'text', v: '2026-11-29 22:30' });
    // An instant a formula makes keeps the workspace's zone.
    expect(row!.values[pid(s, 'Anı')]).toEqual({ t: 'date', v: { start: '2026-11-30T01:30', end: null, tz: 'Europe/Istanbul' } });
  });

  it('a formula over a retyped property stores a type error and the write succeeds', async () => {
    const { id: db, schema } = await newDb(ali, 'Tür değişimi', [{ name: 'Adet', type: 'number' }]);
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Çift', type: 'formula', config: { expression: 'prop("Adet") * 2' } } }]);
    const [row] = await rows(ali, db, [{ title: 'r', values: { [pid(schema, 'Adet')]: 3 } }]);
    expect(row!.values[pid(s, 'Çift')]).toEqual({ t: 'number', v: 6 });
    await ops(ali, db, [{ op: 'change_type', id: pid(schema, 'Adet'), type: 'rich_text' }]);
    expect((await stored(row!.id)).computed[pid(s, 'Çift')]).toMatchObject({ t: 'error', code: 'type' });
    const out = await write(ali, row!.id, { [pid(schema, 'Adet')]: text('dört') });
    expect(out.values[pid(s, 'Çift')]).toMatchObject({ t: 'error', code: 'type' });
  });

  it('a formula that reaches itself through another database is refused (formula_cycle); one already stored computes as cycle without hanging', async () => {
    const { id: a } = await newDb(ali, 'Döngü A');
    const { id: b } = await newDb(ali, 'Döngü B');
    const sa = await ops(ali, a, [
      { op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: b }, two_way: true, partner_name: 'Geri' } },
      { op: 'add', property: { name: 'F', type: 'formula', config: { expression: '1' } } },
    ]);
    const sb = await ops(ali, b, [{ op: 'add', property: { name: 'G', type: 'formula', config: { expression: 'prop("Geri").first().prop("F") + 1' } } }]);
    const cyclic = 'prop("Bağ").first().prop("G") + 1';
    const refused = await send('PATCH', `/api/databases/${a}/schema`, ali, { ops: [{ op: 'update', id: pid(sa, 'F'), config: { expression: cyclic } }] });
    expect(await refusal(refused)).toEqual({ status: 400, code: 'formula_cycle', params: { property: 'F' } });
    // A cycle the schema op could not see (written straight into D1 here) is computed as `cycle`.
    const stored0 = JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(a).first<string>('schema'))!) as Schema;
    const f = stored0.properties.find((p) => p.id === pid(sa, 'F'))! as { config: { expression: string } };
    f.config.expression = cyclic;
    await e.DB.prepare('UPDATE databases SET schema = ? WHERE page_id = ?').bind(JSON.stringify(stored0), a).run();
    const [b1] = await rows(ali, b, [{ title: 'b' }]);
    const started = Date.now();
    const [a1] = await rows(ali, a, [{ title: 'a', values: { [pid(sa, 'Bağ')]: [b1!.id] } }]);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(a1!.values[pid(sa, 'F')]).toMatchObject({ t: 'error', code: 'cycle' });
    expect((await stored(b1!.id)).computed[pid(sb, 'G')]).toMatchObject({ t: 'error', code: 'cycle' });
  });

  it('a rollup cascade logs one "computed" change for the other database, not one per row', async () => {
    const { id: p, schema: sp } = await newDb(ali, 'Projeler', [{ name: 'Bütçe', type: 'number' }]);
    const { id: g } = await newDb(ali, 'İşler');
    const sg = await ops(ali, g, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: p } } }]);
    const sg2 = await ops(ali, g, [{ op: 'add', property: { name: 'Bütçesi', type: 'rollup', config: { relation: pid(sg, 'Proje'), target: pid(sp, 'Bütçe'), function: 'sum' } } }]);
    const [p1] = await rows(ali, p, [{ title: 'P', values: { [pid(sp, 'Bütçe')]: 1 } }]);
    const made = await rows(ali, g, Array.from({ length: 5 }, (_, i) => ({ title: `İş ${i}`, values: { [pid(sg, 'Proje')]: [p1!.id] } })));
    const seq = await top();
    await write(ali, p1!.id, { [pid(sp, 'Bütçe')]: 9 });
    expect(await changesSince(seq)).toEqual([{ page_id: p1!.id, kind: 'row' }, { page_id: g, kind: 'computed' }]);
    for (const r of made) expect((await stored(r.id)).computed[pid(sg2, 'Bütçesi')]).toEqual({ t: 'number', v: 9 });
  });

  it('the DO keeps touched rows per computed value (only in memory)', async () => {
    const { id: b, schema: sbs } = await newDb(ali, 'Dokunulan', [{ name: 'Puan', type: 'number' }]);
    const { id: a } = await newDb(ali, 'Dokunan');
    const sa = await ops(ali, a, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: b } } }]);
    const sa2 = await ops(ali, a, [{ op: 'add', property: { name: 'Toplam', type: 'rollup', config: { relation: pid(sa, 'Bağ'), target: pid(sbs, 'Puan'), function: 'sum' } } }]);
    const [b1, b2] = await rows(ali, b, [{ title: 'B1' }, { title: 'B2' }]);
    const [a1] = await rows(ali, a, [{ title: 'A', values: { [pid(sa, 'Bağ')]: [b1!.id, b2!.id] } }]);
    const touched = await runInDurableObject(workspaceStub(), (inst: Workspace) => {
      const m = inst.cache.touched.get(a1!.id);
      return m ? Object.fromEntries([...m].map(([k, v]) => [k, sorted([...v])])) : null;
    });
    expect(touched).toEqual({ [pid(sa2, 'Toplam')]: sorted([b1!.id, b2!.id]) });
    const s = await stored(a1!.id);
    expect(JSON.stringify(s.computed)).not.toContain(b1!.id);
  });
});

describe('row trash and restore levels (P4-R14)', () => {
  it('an edit_content member trashes and restores a row; a page or a database still needs full (403)', async () => {
    const { id: db } = await newDb(ali, 'Çöp', [], [[bea, 'edit_content']]);
    const [r1, r2] = await rows(ali, db, [{ title: 'r1' }, { title: 'r2' }]);
    expect((await send('DELETE', `/api/pages/${r1!.id}`, bea)).status).toBe(200);
    expect((await send('POST', `/api/pages/${r1!.id}/restore`, bea, {})).status).toBe(200);
    expect(await refusal(await send('DELETE', `/api/pages/${db}`, bea))).toEqual({ status: 403, code: 'forbidden' });
    // A locked row: edit_content cannot trash it; full can (P4-R60 M6).
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(r1!.id).run();
    expect(await refusal(await send('DELETE', `/api/pages/${r1!.id}`, bea))).toEqual({ status: 409, code: 'page_locked' });
    expect((await send('DELETE', `/api/pages/${r1!.id}`, ali)).status).toBe(200);
    expect((await send('POST', `/api/pages/${r1!.id}/restore`, ali, {})).status).toBe(200);
    const page = await pageFor([[bea, 'edit_content']]);
    expect(await refusal(await send('DELETE', `/api/pages/${page}`, bea))).toEqual({ status: 403, code: 'forbidden' });
    // The change log names rows 'row' (no tree refetch).
    const seq = await top();
    expect((await send('DELETE', `/api/pages/${r2!.id}`, bea)).status).toBe(200);
    expect(await changesSince(seq)).toEqual([{ page_id: r2!.id, kind: 'row' }]);
    // MCP trash-page and restore-page use the same functions.
    const token = await mintToken(bea);
    await initialize(token);
    expect((await call(token, 'restore-page', { id: r2!.id })).isError).toBe(false);
    expect((await call(token, 'trash-page', { id: r2!.id })).isError).toBe(false);
    const refused = await call(token, 'trash-page', { id: db });
    expect(refused.isError).toBe(true);
    expect(refused.data.error.code).toBe('forbidden');
  });

  it('MCP create-pages under a database goes through createRows (unique id assigned, status default set)', async () => {
    const { id: db, schema } = await newDb(ali, 'Ajan satırları', [{ name: 'Durum', type: 'status' }, { name: 'No', type: 'unique_id', config: { prefix: 'AJN' } }]);
    const durum = schema.properties.find((p) => p.name === 'Durum')!;
    const token = await mintToken(ali);
    await initialize(token);
    const r = await call(token, 'create-pages', { parent: { type: 'page', id: db }, pages: [{ title: 'Bir' }, { title: 'İki' }] });
    expect(r.isError, r.text).toBe(false);
    const ids = (r.data.pages as { id: string }[]).map((p) => p.id);
    expect(ids).toHaveLength(2);
    expect((await stored(ids[0]!)).unique_num).toBe(1);
    expect((await stored(ids[1]!)).unique_num).toBe(2);
    expect((await stored(ids[1]!)).props).toEqual({ [durum.id]: (durum.config as { default: string }).default });
  });
});

describe('Worker calls', () => {
  it('POST rows answers from one DO call after the Worker’s access check', async () => {
    const { id: db } = await newDb(ali, 'Çağrılar');
    let doCalls = 0;
    const ns = new Proxy(e.WORKSPACE, {
      get(target, prop) {
        if (prop === 'get') {
          return (id: DurableObjectId) => new Proxy(target.get(id), {
            get(stub, m) {
              const v = Reflect.get(stub, m);
              return typeof v === 'function' ? (...args: unknown[]) => (doCalls++, Reflect.apply(v as (...a: unknown[]) => unknown, stub, args)) : v;
            },
          });
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/databases/${db}/rows`, { method: 'POST', headers: { cookie: ali.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ rows: [{ title: 'x' }] }) }),
      { ...e, WORKSPACE: ns } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(201);
    expect(doCalls).toBe(1);
  });
});

describe('the DO cache’s memory budget', () => {
  it('evicts the least recently used databases past its budget, never the ones in use', async () => {
    const { id: a } = await newDb(ali, 'Bellek A');
    const [ra] = await rows(ali, a, [{ title: 'a' }]);
    const { id: b } = await newDb(ali, 'Bellek B');
    const [rb] = await rows(ali, b, [{ title: 'b' }]);
    // A one-byte budget: everything not in use leaves.
    const store = new DbCacheStore(() => e.DB, 1);
    await store.ensure([a]);
    await store.ensure([b]);
    expect(store.totalBytes()).toBeGreaterThan(1);
    // Touched sets count in the estimate (P4-R60 M3).
    const before = store.totalBytes();
    store.setTouched(rb!.id, new Map([['p', new Set([ra!.id])]]));
    expect(store.totalBytes()).toBeGreaterThan(before);
    store.trim(new Set([b]));
    expect(store.get(a)).toBeUndefined();
    expect(store.findRow(ra!.id)).toBeNull();
    expect(store.findRow(rb!.id)?.db.id).toBe(b);
    // An evicted database is read again in full when it is needed.
    const again = await store.ensure([a]);
    expect(again.fresh.has(a)).toBe(true);
    expect(store.findRow(ra!.id)?.db.id).toBe(a);
    // The Workspace DO keeps its estimate within MAX_CACHE_BYTES.
    const total = await runInDurableObject(workspaceStub(), (inst: Workspace) => inst.cache.totalBytes());
    expect(total).toBeLessThanOrEqual(MAX_CACHE_BYTES);
  });
});

describe('the recompute after a schema change', () => {
  it('a failed recompute is kept pending and the DO’s alarm retries it (P4-R60 M2)', async () => {
    const { id: db, schema } = await newDb(ali, 'Bekleyen', [{ name: 'N', type: 'number' }]);
    const [row] = await rows(ali, db, [{ title: 'r', values: { [pid(schema, 'N')]: 4 } }]);
    const out = await runInDurableObject(workspaceStub(), async (inst: Workspace) => {
      const computer = inst.computer as unknown as { recompute: (...a: unknown[]) => unknown };
      const real = computer.recompute;
      computer.recompute = () => {
        throw new Error('recompute down');
      };
      try {
        return await inst.updateSchema({ id: ali.id, role: ali.role }, db, [{ op: 'add', property: { name: 'Kat', type: 'formula', config: { expression: 'prop("N") * 3' } } }]);
      } finally {
        computer.recompute = real;
      }
    });
    expect(out.ok).toBe(true);
    const kat = (out as { value: { schema: Schema } }).value.schema.properties.find((p) => p.name === 'Kat')!.id;
    expect((await stored(row!.id)).computed[kat]).toBeUndefined();
    expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => (inst as unknown as { ctx: DurableObjectState }).ctx.storage.get('pending_recompute'))).toEqual([db]);
    await retryDue();
    expect(await runDurableObjectAlarm(workspaceStub())).toBe(true);
    expect((await stored(row!.id)).computed[kat]).toEqual({ t: 'number', v: 12 });
    expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => (inst as unknown as { ctx: DurableObjectState }).ctx.storage.get('pending_recompute'))).toBeUndefined();
  });
});

describe('the recompute retries', () => {
  it('stop after 8 failed alarms and stay pending until the next schema change (P4-R61 N4)', async () => {
    const { id: db, schema } = await newDb(ali, 'Vazgeçen', [{ name: 'N', type: 'number' }]);
    const [row] = await rows(ali, db, [{ title: 'r', values: { [pid(schema, 'N')]: 2 } }]);
    type Patched = { recompute: (...a: unknown[]) => unknown; realRecompute?: (...a: unknown[]) => unknown };
    const storage = (inst: Workspace) => (inst as unknown as { ctx: DurableObjectState }).ctx.storage;
    const out = await runInDurableObject(workspaceStub(), async (inst: Workspace) => {
      const c = inst.computer as unknown as Patched;
      c.realRecompute = c.recompute;
      c.recompute = () => {
        throw new Error('recompute down');
      };
      return inst.updateSchema({ id: ali.id, role: ali.role }, db, [{ op: 'add', property: { name: 'Kat', type: 'formula', config: { expression: 'prop("N") * 5' } } }]);
    });
    expect(out.ok).toBe(true);
    const kat = (out as { value: { schema: Schema } }).value.schema.properties.find((p) => p.name === 'Kat')!.id;
    for (let i = 0; i < 8; i++) {
      await retryDue();
      expect(await runDurableObjectAlarm(workspaceStub()), `alarm ${i + 1}`).toBe(true);
    }
    // Given up: no alarm left, still pending (the versions these writes made due are not this test's: dropped).
    await runInDurableObject(workspaceStub(), async (_inst: Workspace, state: DurableObjectState) => {
      state.storage.sql.exec('DELETE FROM snapshot_due');
      await state.storage.deleteAlarm();
    });
    expect(await runDurableObjectAlarm(workspaceStub())).toBe(false);
    expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => storage(inst).get('pending_recompute'))).toEqual([db]);
    expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => storage(inst).get('pending_recompute_tries'))).toBe(8);
    // The recompute works again; the next schema change re-arms the retry.
    await runInDurableObject(workspaceStub(), (inst: Workspace) => {
      const c = inst.computer as unknown as Patched;
      c.recompute = c.realRecompute!;
    });
    await ops(ali, db, [{ op: 'add', property: { name: 'Not', type: 'rich_text' } }]);
    await retryDue();
    expect(await runDurableObjectAlarm(workspaceStub())).toBe(true);
    expect((await stored(row!.id)).computed[kat]).toEqual({ t: 'number', v: 10 });
    expect(await runInDurableObject(workspaceStub(), (inst: Workspace) => storage(inst).get('pending_recompute'))).toBeUndefined();
  });
});

describe('the database lock and new options (final review M1, P5-R69)', () => {
  it('a locked database takes values but no new option: row creates and value writes → 409 page_locked, nothing written', async () => {
    const { id: db, schema } = await newDb(ali, 'Kilitli seçenek', [{ name: 'Etiket', type: 'select', config: { options: [{ name: 'Mavi' }] } }]);
    const etiket = pid(schema, 'Etiket');
    const mavi = (schema.properties.find((p) => p.id === etiket) as { config: { options: { id: string }[] } }).config.options[0]!.id;
    const [row] = await rows(ali, db, [{ title: 'A' }]);
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: true })).status).toBe(200);
    const schemaBefore = await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema');
    const before = await stored(row!.id);
    // A new option is a schema change: refused on both paths, for full access too.
    expect(await refusal(await writeRaw(ali, row!.id, { [etiket]: { name: 'Sarı' } }))).toEqual({ status: 409, code: 'page_locked' });
    expect(await refusal(await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'B', values: { [etiket]: { name: 'Yeşil' } } }] }))).toEqual({ status: 409, code: 'page_locked' });
    expect(await stored(row!.id)).toEqual(before);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?').bind(db).first<number>('n')).toBe(1);
    expect(await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema')).toBe(schemaBefore);
    // Existing options, and other values, still write.
    expect((await write(ali, row!.id, { [etiket]: mavi })).values[etiket]).toBe(mavi);
    expect((await rows(ali, db, [{ title: 'C', values: { [etiket]: { name: 'Mavi' } } }]))[0]!.values[etiket]).toBe(mavi);
    // Unlocked again: the option is made.
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: false })).status).toBe(200);
    const made = await write(ali, row!.id, { [etiket]: { name: 'Sarı' } });
    expect(made.values[etiket]).not.toBe(mavi);
  });
});
