import { env } from 'cloudflare:test';
import { between, type Level, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { connectLive, dbHelpers, json, ops, pid, query, refusal, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, newUser, send, aclInvariantViolations, type Who } from './helpers';
import { until } from './room-client';

// Row moves (Plan 5 Task 2, F23): POST /api/databases/:id/rows/move places rows after others in
// database order and, across board columns, writes the grouped property through the normal value
// path. One refused move refuses the whole call; nothing is written.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
/** A guest writer: may list only the people on the grants of pages they can see (dan is not one). */
let misafir: Who;
let dan: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@tasima.test');
  ali = await newUser(owner, 'ali@tasima.test', 'member');
  bea = await newUser(owner, 'bea@tasima.test', 'member');
  can = await newUser(owner, 'can@tasima.test', 'member');
  misafir = await newUser(owner, 'misafir@tasima.test', 'guest');
  dan = await newUser(owner, 'dan@tasima.test', 'member');
  ts = await createTeamspace(owner, 'Taşıma alanı', 'closed');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

type Row = { id: string; title: string; position: string; values: Record<string, any> };
type Move = { id: string; after?: string | null; before?: string; group?: { property: string; from: string | null; to: string | null }; sub_group?: { property: string; from: string | null; to: string | null } };
const move = (who: Who, db: string, moves: Move[]) => send('POST', `/api/databases/${db}/rows/move`, who, { moves });
async function moved(who: Who, db: string, moves: Move[]): Promise<Row[]> {
  const res = await move(who, db, moves);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json(res)).rows as Row[];
}
const order = async (who: Who, db: string) => (await query(who, db)).rows.map((r) => r.title);
/** What D1 holds of a database's rows: positions and values, by title. */
async function stored(db: string) {
  const list = (await e.DB.prepare(`SELECT title, position, props FROM pages WHERE parent_id = ? AND kind = 'row' ORDER BY title`).bind(db).all<{ title: string; position: string; props: string }>()).results;
  return { list, version: await e.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(db).first<number>('version') };
}
const optionsOf = (s: Schema, name: string) => (s.properties.find((p) => p.name === name) as { config: { options: { id: string; name: string }[] } }).config.options;
async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

describe('row moves', () => {
  it('moving a row after another changes only its position', async () => {
    const { id: db, schema } = await newDb(ali, 'Sıra', [{ name: 'Sayı', type: 'number' }]);
    const sayi = pid(schema, 'Sayı');
    const [a, b, c] = await rows<Row>(ali, db, ['A', 'B', 'C'].map((title, i) => ({ title, values: { [sayi]: i } })));
    const before = await stored(db);
    const [out] = await moved(ali, db, [{ id: c!.id, after: a!.id }]);
    expect(out).toMatchObject({ id: c!.id, values: { [sayi]: 2 } });
    expect(await order(ali, db)).toEqual(['A', 'C', 'B']);
    const after = await stored(db);
    expect(after.list.map((r) => [r.title, r.props])).toEqual(before.list.map((r) => [r.title, r.props]));
    expect(after.list.filter((r) => r.title !== 'C').map((r) => r.position)).toEqual(before.list.filter((r) => r.title !== 'C').map((r) => r.position));
    // First, then back to the end, in one call: each move sees the order the ones before it made.
    await moved(ali, db, [{ id: b!.id, after: null }, { id: a!.id, after: c!.id }]);
    expect(await order(ali, db)).toEqual(['B', 'C', 'A']);
    // Bad input.
    expect(await refusal(await move(ali, db, []))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await move(ali, db, Array.from({ length: 51 }, () => ({ id: a!.id, after: null }))))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await move(ali, db, [{ id: a!.id, after: null }, { id: a!.id, after: b!.id }]))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await move(ali, db, [{ id: a!.id, after: crypto.randomUUID() }]))).toEqual({ status: 400, code: 'invalid_position' });
    expect(await refusal(await move(ali, db, [{ id: a!.id, after: a!.id }]))).toEqual({ status: 400, code: 'invalid_position' });
  });

  it('moving a card from Başlanmadı to Tamamlandı sets status', async () => {
    const { id: db, schema } = await newDb(ali, 'Pano', [{ name: 'Durum', type: 'status' }]);
    const durum = pid(schema, 'Durum');
    const [basla, , bitti] = optionsOf(schema, 'Durum').map((o) => o.id) as [string, string, string];
    const [a, b] = await rows<Row>(ali, db, [{ title: 'A' }, { title: 'B' }]);
    expect(a!.values[durum]).toBe(basla);
    const [out] = await moved(ali, db, [{ id: a!.id, after: null, group: { property: durum, from: basla, to: bitti } }]);
    expect(out!.values[durum]).toBe(bitti);
    // Grouped by status group: the group's first option.
    const [again] = await moved(ali, db, [{ id: b!.id, after: a!.id, group: { property: durum, from: 'group:to_do', to: 'group:complete' } }]);
    expect(again!.values[durum]).toBe(bitti);
    expect((await query(ali, db)).rows.map((r) => [r.title, r.values[durum]])).toEqual([['A', bitti], ['B', bitti]]);
  });

  it('before: <row> places the row right before it; no other row moves (P5-R81)', async () => {
    const { id: db, schema } = await newDb(ali, 'Önce', [{ name: 'Durum', type: 'status' }]);
    const durum = pid(schema, 'Durum');
    const [basla, surer] = optionsOf(schema, 'Durum').map((o) => o.id) as [string, string];
    const [a, b, c, d] = await rows<Row>(ali, db, ['A', 'B', 'C', 'D'].map((title) => ({ title, values: { [durum]: basla } })));
    const positions = async () => Object.fromEntries((await stored(db)).list.map((r) => [r.title, r.position]));
    const before = await positions();
    // "First of a group" as the client sends it: before the group's first row, with the group change.
    const [out] = await moved(ali, db, [{ id: d!.id, before: c!.id, group: { property: durum, from: basla, to: surer } }]);
    expect(out!.values[durum]).toBe(surer);
    expect(await order(ali, db)).toEqual(['A', 'B', 'D', 'C']);
    const after = await positions();
    for (const t of ['A', 'B', 'C']) expect(after[t]).toBe(before[t]);
    // Before the first row: first of the database.
    await moved(ali, db, [{ id: c!.id, before: a!.id }]);
    expect(await order(ali, db)).toEqual(['C', 'A', 'B', 'D']);
    // Before the row it already precedes: the same place.
    await moved(ali, db, [{ id: c!.id, before: a!.id }]);
    expect(await order(ali, db)).toEqual(['C', 'A', 'B', 'D']);
    // No anchor (a drop into an empty group): the key stays, only the value changes.
    const kept = await positions();
    const [into] = await moved(ali, db, [{ id: b!.id, group: { property: durum, from: basla, to: surer } }]);
    expect(into!.values[durum]).toBe(surer);
    expect(await positions()).toEqual(kept);
    // Bad anchors.
    expect(await refusal(await move(ali, db, [{ id: a!.id, before: a!.id }]))).toEqual({ status: 400, code: 'invalid_position' });
    expect(await refusal(await move(ali, db, [{ id: a!.id, before: 'kimlik-değil' } as never]))).toEqual({ status: 400, code: 'invalid_position' });
    expect(await refusal(await move(ali, db, [{ id: a!.id, after: b!.id, before: c!.id }]))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await move(ali, db, [{ id: a!.id, after: null, before: c!.id }]))).toEqual({ status: 400, code: 'invalid_request' });
  });

  it('a hidden before-anchor is refused exactly like a missing one (P5-R81)', async () => {
    const { id: db } = await newDb(ali, 'Gizli çapa', [], [[bea, 'edit_content']]);
    const [a, h] = await rows<Row>(ali, db, [{ title: 'A' }, { title: 'Gizli' }]);
    await ownAcl(h!.id, [[ali, 'full']]);
    const trashed = (await rows<Row>(ali, db, [{ title: 'Çöp' }]))[0]!;
    expect((await send('DELETE', `/api/pages/${trashed.id}`, ali)).status).toBe(200);
    const hidden = await move(bea, db, [{ id: a!.id, before: h!.id }]);
    const missing = await move(bea, db, [{ id: a!.id, before: crypto.randomUUID() }]);
    const gone = await move(bea, db, [{ id: a!.id, before: trashed.id }]);
    const body = async (r: Response) => ({ status: r.status, text: await r.text() });
    const seen = await body(hidden);
    expect(seen.status).toBe(400);
    expect(seen).toEqual(await body(missing));
    expect(seen).toEqual(await body(gone));
    // The writer who sees it may anchor on it.
    await moved(ali, db, [{ id: a!.id, before: h!.id }]);
  });

  it('concurrent before-moves both land before the anchor, and no other row moves (P5-R81)', async () => {
    const { id: db } = await newDb(ali, 'Eşzamanlı', [], [[bea, 'edit_content']]);
    const [x, y, z, p, q] = await rows<Row>(ali, db, ['X', 'Y', 'Z', 'P', 'Q'].map((title) => ({ title })));
    const before = Object.fromEntries((await stored(db)).list.map((r) => [r.title, r.position]));
    const [r1, r2] = await Promise.all([move(ali, db, [{ id: p!.id, before: y!.id }]), move(bea, db, [{ id: q!.id, before: y!.id }])]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    const now = await order(ali, db);
    expect(now[0]).toBe('X');
    expect(now.slice(1, 3).sort()).toEqual(['P', 'Q']);
    expect(now.slice(3)).toEqual(['Y', 'Z']);
    const after = Object.fromEntries((await stored(db)).list.map((r) => [r.title, r.position]));
    for (const t of ['X', 'Y', 'Z']) expect(after[t]).toBe(before[t]);
    void x;
    void z;
  });

  it('a move within its own column writes no value and keeps the edit stamps (P5-R49 M2)', async () => {
    const { id: db, schema } = await newDb(ali, 'Aynı sütun', [
      { name: 'Etiketler', type: 'multi_select', config: { options: [{ name: 'Kırmızı', color: 'red' }, { name: 'Mavi', color: 'blue' }] } },
    ], [[bea, 'edit_content']]);
    const etiket = pid(schema, 'Etiketler');
    const [k, m] = optionsOf(schema, 'Etiketler').map((o) => o.id) as [string, string];
    const [a, b] = await rows<Row>(ali, db, [{ title: 'A', values: { [etiket]: [k, m] } }, { title: 'B' }]);
    const stamps = () => e.DB.prepare('SELECT props, edited_at, edited_by, props_edited_at FROM pages WHERE id = ?').bind(a!.id).first();
    const before = await stamps();
    const [out] = await moved(bea, db, [{ id: a!.id, after: b!.id, group: { property: etiket, from: k, to: k } }]);
    expect(out!.values[etiket]).toEqual([k, m]);
    expect(await stamps()).toEqual(before);
    expect(await order(bea, db)).toEqual(['B', 'A']);
  });

  it('neighbour positions come only from rows the writer can see, for moves and creates (P5-R49 M1)', async () => {
    const { id: db } = await newDb(ali, 'Gizli komşu', [], [[bea, 'edit_content']]);
    const [a, h1, b, h2, c, x] = await rows<Row>(ali, db, ['A', 'H1', 'B', 'H2', 'C', 'X'].map((title) => ({ title })));
    const at = async (id: string, position: string) => e.DB.prepare('UPDATE pages SET position = ? WHERE id = ?').bind(position, id).run();
    // A 'a0', hidden H1 'a0V', B 'a2', hidden H2 'a2V', C 'a4', X 'a8'.
    for (const [r, p] of [[a, 'a0'], [h1, 'a0V'], [b, 'a2'], [h2, 'a2V'], [c, 'a4'], [x, 'a8']] as const) await at(r!.id, p);
    for (const h of [h1, h2]) await ownAcl(h!.id, [[ali, 'full']]);
    // Without the hidden rows a key between A and B starts with between('a0', 'a2'), and between B and C with between('a2', 'a4').
    const base = (k: string) => k.slice(0, -4);
    for (let i = 0; i < 3; i++) {
      const [out] = await moved(bea, db, [{ id: x!.id, after: a!.id }]);
      expect(base(out!.position)).toBe(between('a0', 'a2'));
      expect(out!.position > 'a0V').toBe(true);
      await at(x!.id, 'a8');
    }
    for (let i = 0; i < 3; i++) {
      const [made] = await rows<Row>(bea, db, [{ title: `Yeni ${i}`, after: b!.id }]);
      expect(base(made!.position)).toBe(between('a2', 'a4'));
      expect(made!.position > 'a2V').toBe(true);
      expect((await send('DELETE', `/api/pages/${made!.id}`, ali)).status).toBe(200);
    }
  });

  it('moving a multi_select card swaps the tag and keeps the others', async () => {
    const { id: db, schema } = await newDb(ali, 'Etiketli', [
      { name: 'Etiketler', type: 'multi_select', config: { options: [{ name: 'Kırmızı', color: 'red' }, { name: 'Mavi', color: 'blue' }, { name: 'Yeşil', color: 'green' }] } },
    ]);
    const etiket = pid(schema, 'Etiketler');
    const [k, m, y] = optionsOf(schema, 'Etiketler').map((o) => o.id) as [string, string, string];
    const [a] = await rows<Row>(ali, db, [{ title: 'A', values: { [etiket]: [k, m] } }]);
    const [out] = await moved(ali, db, [{ id: a!.id, after: null, group: { property: etiket, from: k, to: y } }]);
    expect(out!.values[etiket]).toEqual([m, y]);
  });

  it('moving into a read-only group is refused with group_not_writable and nothing is written', async () => {
    const { id: db, schema } = await newDb(ali, 'Salt okunur', [{ name: 'Tarih', type: 'date' }, { name: 'Metin', type: 'rich_text' }, { name: 'Durum', type: 'status' }]);
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Formül', type: 'formula', config: { expression: '1 + 1' } } }, { op: 'add', property: { name: 'Oluşturulma', type: 'created_time' } }]);
    const [a, b] = await rows<Row>(ali, db, [{ title: 'A' }, { title: 'B' }]);
    const [, surer] = optionsOf(schema, 'Durum').map((o) => o.id) as [string, string];
    const before = await stored(db);
    for (const name of ['Formül', 'Oluşturulma', 'Tarih', 'Metin']) {
      const property = pid(s, name);
      // A valid move first: refused with the read-only one, it is not written either.
      const res = await move(ali, db, [{ id: b!.id, after: null, group: { property: pid(s, 'Durum'), from: null, to: surer } }, { id: a!.id, after: b!.id, group: { property, from: null, to: 'x' } }]);
      expect(await refusal(res), name).toEqual({ status: 400, code: 'group_not_writable', params: { property: name } });
    }
    expect(await stored(db)).toEqual(before);
    expect(await refusal(await move(ali, db, [{ id: a!.id, after: null, group: { property: 'yok', from: null, to: 'x' } }]))).toEqual({ status: 404, code: 'property_not_found', params: { property: 'yok' } });
  });

  it("a move into a hidden page's column is refused like an unknown page", async () => {
    const { id: projeler } = await newDb(ali, 'Projeler (taşıma)', [], [[can, 'view']]);
    const [acik, gizli] = await rows<Row>(ali, projeler, [{ title: 'Açık' }, { title: 'Gizli' }]);
    await ownAcl(gizli!.id, [[ali, 'full']]);
    const { id: db } = await newDb(ali, 'Görevler (taşıma)', [], [[can, 'edit_content']]);
    const proje = pid(await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]), 'Proje');
    const [a] = await rows<Row>(ali, db, [{ title: 'A', values: { [proje]: [acik!.id] } }]);
    const before = await stored(db);
    const hidden = await refusal(await move(can, db, [{ id: a!.id, after: null, group: { property: proje, from: acik!.id, to: gizli!.id } }]));
    const unknown = await refusal(await move(can, db, [{ id: a!.id, after: null, group: { property: proje, from: acik!.id, to: crypto.randomUUID() } }]));
    expect(hidden).toEqual(unknown);
    expect(hidden.status).toBe(404);
    expect(JSON.stringify(hidden)).not.toContain(gizli!.id);
    expect(await stored(db)).toEqual(before);
    // A hidden page the cell already holds answers the same (P5-R49 I1): no test of whether it is related.
    const [b] = await rows<Row>(ali, db, [{ title: 'B', values: { [proje]: [acik!.id, gizli!.id] } }]);
    const withHidden = await stored(db);
    const held = await move(can, db, [{ id: b!.id, after: null, group: { property: proje, from: acik!.id, to: gizli!.id } }]);
    const notHeld = await move(can, db, [{ id: b!.id, after: null, group: { property: proje, from: acik!.id, to: crypto.randomUUID() } }]);
    const [heldBody, notHeldBody] = [await held.text(), await notHeld.text()];
    expect([held.status, heldBody]).toEqual([notHeld.status, notHeldBody]);
    expect(held.status).toBe(404);
    expect(await stored(db)).toEqual(withHidden);
    // The same for a cell write naming the hidden page it already holds, as for an unknown id.
    const write = (values: unknown[]) => send('PATCH', `/api/pages/${b!.id}/properties`, can, { values: { [proje]: values } });
    const [w1, w2] = [await write([acik!.id, gizli!.id]), await write([acik!.id, crypto.randomUUID()])];
    expect([w1.status, await w1.text()]).toEqual([w2.status, await w2.text()]);
    expect(w1.status).toBe(404);
    expect(await stored(db)).toEqual(withHidden);
    // Writing what the writer sees keeps the hidden target, as before.
    expect((await write([acik!.id])).status).toBe(200);
    const kept = JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(b!.id).first<string>('props'))!);
    expect(kept[proje]).toEqual([acik!.id, gizli!.id]);
    // The owner, who sees it, may move the card there; the partner list follows (mirror).
    const [out] = await moved(ali, db, [{ id: a!.id, after: null, group: { property: proje, from: acik!.id, to: gizli!.id } }]);
    expect(out!.values[proje]).toEqual([gizli!.id]);
  });

  it("a move adding a person outside the writer's listable set is refused like an unknown person", async () => {
    const { id: db, schema } = await newDb(ali, 'Kişiler (taşıma)', [{ name: 'Sorumlu', type: 'people' }], [[misafir, 'edit_content']]);
    const sorumlu = pid(schema, 'Sorumlu');
    const [a, b] = await rows<Row>(ali, db, [{ title: 'A', values: { [sorumlu]: [ali.id] } }, { title: 'B', values: { [sorumlu]: [dan.id, ali.id] } }]);
    const before = await stored(db);
    const outside = await refusal(await move(misafir, db, [{ id: a!.id, after: null, group: { property: sorumlu, from: ali.id, to: dan.id } }]));
    const unknown = await refusal(await move(misafir, db, [{ id: a!.id, after: null, group: { property: sorumlu, from: ali.id, to: crypto.randomUUID() } }]));
    expect(outside).toEqual(unknown);
    expect(outside).toEqual({ status: 400, code: 'invalid_property_value', params: { property: 'Sorumlu' } });
    expect(await stored(db)).toEqual(before);
    // Someone already in the cell stays nameable: B leaves ali's column for dan's.
    const [out] = await moved(misafir, db, [{ id: b!.id, after: null, group: { property: sorumlu, from: ali.id, to: dan.id } }]);
    expect(out!.values[sorumlu]).toEqual([dan.id]);
    // People the writer may list are taken.
    const [c] = await moved(misafir, db, [{ id: a!.id, after: null, group: { property: sorumlu, from: null, to: misafir.id } }]);
    expect(c!.values[sorumlu]).toEqual([ali.id, misafir.id]);
  });

  it('a move that includes a row the caller cannot edit refuses the whole call (403)', async () => {
    const { id: db } = await newDb(ali, 'Kısmi', [], [[bea, 'edit_content'], [can, 'view']]);
    const [a, b, c] = await rows<Row>(ali, db, [{ title: 'A' }, { title: 'B' }, { title: 'C' }]);
    await ownAcl(b!.id, [[ali, 'full'], [bea, 'view']]);
    const before = await stored(db);
    expect(await refusal(await move(bea, db, [{ id: c!.id, after: null }, { id: b!.id, after: a!.id }]))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await move(can, db, [{ id: c!.id, after: null }]))).toEqual({ status: 403, code: 'forbidden' });
    expect(await stored(db)).toEqual(before);
    // A row the caller cannot see answers as one that does not exist.
    await ownAcl(a!.id, [[ali, 'full']]);
    const hidden = await stored(db);
    expect(await refusal(await move(bea, db, [{ id: c!.id, after: null }, { id: a!.id, after: null }]))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await move(bea, db, [{ id: crypto.randomUUID(), after: null }]))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await stored(db)).toEqual(hidden);
  });

  it('row moves use the row grant (Plan 5b): each moved row is ranked with its own grant', async () => {
    // bea has view on the database; Sorumlu grants edit to the people listed on a row.
    const { id: db, schema } = await newDb(ali, 'Satır izni', [{ name: 'Sorumlu', type: 'people' }, { name: 'Durum', type: 'status' }], [[bea, 'view']]);
    const sorumlu = pid(schema, 'Sorumlu');
    const durum = pid(schema, 'Durum');
    await ops(ali, db, [{ op: 'update', id: sorumlu, config: { row_access: 'edit' } }]);
    const [basla, , bitti] = optionsOf(schema, 'Durum').map((o) => o.id) as [string, string, string];
    const [a, b] = await rows<Row>(ali, db, [{ title: 'A', values: { [sorumlu]: [bea.id] } }, { title: 'B' }]);
    // A lists bea: she moves it to another Durum group.
    const [out] = await moved(bea, db, [{ id: a!.id, group: { property: durum, from: basla, to: bitti } }]);
    expect(out!.values[durum]).toBe(bitti);
    // B does not: view only (403), and nothing is written, alone or together with A.
    const before = await stored(db);
    expect(await refusal(await move(bea, db, [{ id: b!.id, group: { property: durum, from: basla, to: bitti } }]))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await move(bea, db, [{ id: a!.id, after: null }, { id: b!.id, after: a!.id }]))).toEqual({ status: 403, code: 'forbidden' });
    expect(await stored(db)).toEqual(before);
  });

  it('a locked row → 409 page_locked', async () => {
    const { id: db } = await newDb(ali, 'Kilitli', [], [[bea, 'edit_content']]);
    const [a, b] = await rows<Row>(ali, db, [{ title: 'A' }, { title: 'B' }]);
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(a!.id).run();
    const before = await stored(db);
    expect(await refusal(await move(bea, db, [{ id: b!.id, after: null }, { id: a!.id, after: b!.id }]))).toEqual({ status: 409, code: 'page_locked' });
    expect(await stored(db)).toEqual(before);
  });

  it('a locked database: moves still write values, and a move never adds an option (final review M1)', async () => {
    const { id: db, schema } = await newDb(ali, 'Kilitli pano', [{ name: 'Etiket', type: 'select', config: { options: [{ name: 'Mavi' }, { name: 'Yeşil' }] } }]);
    const etiket = pid(schema, 'Etiket');
    const [mavi, yesil] = optionsOf(schema, 'Etiket').map((o) => o.id) as [string, string];
    const [a] = await rows<Row>(ali, db, [{ title: 'A', values: { [etiket]: mavi } }]);
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: true })).status).toBe(200);
    const [out] = await moved(ali, db, [{ id: a!.id, group: { property: etiket, from: mavi, to: yesil } }]);
    expect(out!.values[etiket]).toBe(yesil);
    // A column that is no option is refused, and the schema stays as it was.
    const before = await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema');
    expect((await move(ali, db, [{ id: a!.id, group: { property: etiket, from: yesil, to: 'Sarı' } }])).status).toBe(400);
    expect(await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema')).toBe(before);
  });

  it("a move logs one 'row' change per moved row and sends one changed notice", async () => {
    const { id: db } = await newDb(ali, 'Günlük');
    const made = await rows<Row>(ali, db, ['A', 'B', 'C', 'D'].map((title) => ({ title })));
    const since = await e.DB.prepare('SELECT MAX(seq) AS s FROM changes').first<number>('s');
    const live = await connectLive(db, ali);
    try {
      await moved(ali, db, [{ id: made[3]!.id, after: null }, { id: made[2]!.id, after: made[3]!.id }, { id: made[1]!.id, after: made[2]!.id }]);
      await until(() => live.messages.length > 0, 3000, 'a changed notice');
      await new Promise((r) => setTimeout(r, 100));
      const v = await e.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(db).first<number>('version');
      expect(live.messages).toEqual([{ t: 'changed', db, v }]);
    } finally {
      live.close();
    }
    const logged = (await e.DB.prepare('SELECT page_id, kind, actor_id FROM changes WHERE seq > ? ORDER BY page_id').bind(since).all<{ page_id: string; kind: string; actor_id: string }>()).results;
    expect(logged).toEqual([made[1]!, made[2]!, made[3]!].map((r) => ({ page_id: r.id, kind: 'row', actor_id: ali.id })).sort((x, y) => (x.page_id < y.page_id ? -1 : 1)));
    expect(await order(ali, db)).toEqual(['D', 'C', 'B', 'A']);
  });
});

// Last in the file, after every write above: the ACL invariant the search `in` walk relies on (P6-R62).
it('leaves every page under a page or database on its parent’s ACL or its own c:<id>', async () => {
  expect(await aclInvariantViolations()).toEqual([]);
});
