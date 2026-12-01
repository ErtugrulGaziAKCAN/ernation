import { env } from 'cloudflare:test';
import type { Level, Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { connectLive, dbHelpers, json, ops, pid, query, refusal, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, newUser, send, type Who } from './helpers';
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
type Move = { id: string; after: string | null; group?: { property: string; from: string | null; to: string | null }; sub_group?: { property: string; from: string | null; to: string | null } };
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

  it('a locked row → 409 page_locked', async () => {
    const { id: db } = await newDb(ali, 'Kilitli', [], [[bea, 'edit_content']]);
    const [a, b] = await rows<Row>(ali, db, [{ title: 'A' }, { title: 'B' }]);
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(a!.id).run();
    const before = await stored(db);
    expect(await refusal(await move(bea, db, [{ id: b!.id, after: null }, { id: a!.id, after: b!.id }]))).toEqual({ status: 409, code: 'page_locked' });
    expect(await stored(db)).toEqual(before);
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
