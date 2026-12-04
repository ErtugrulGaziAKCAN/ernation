import { env, runInDurableObject } from 'cloudflare:test';
import type { Level, PropertyDef, Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { dbHelpers, json, ops, pid, refusal, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, newUser, send, type Who } from './helpers';

// Two-way relation ops (Plan 5 Task 9b, carried from P4-R79 M1): a type change into a two-way
// relation, and switching two-way on or off for an existing relation (`update`). Turning it on
// builds the partner property in the target and fills it from the stored links of every row
// (hidden and trashed ones too: a mirror of the stored truth); turning it off deletes the partner
// and its values, as Notion does. The target needs what `add` asks of it (P4-R83 I4).

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@ciftyonlu.test');
  ali = await newUser(owner, 'ali@ciftyonlu.test', 'member');
  bea = await newUser(owner, 'bea@ciftyonlu.test', 'member');
  ts = await createTeamspace(owner, 'Çift yönlü alan', 'closed');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

const patch = (who: Who, db: string, list: unknown[], extra: Record<string, unknown> = {}) =>
  send('PATCH', `/api/databases/${db}/schema`, who, { ops: list, ...extra });
const dbRow = (id: string) =>
  e.DB.prepare('SELECT schema, version, schema_version FROM databases WHERE page_id = ?').bind(id).first<{ schema: string; version: number; schema_version: number }>();
const schemaOf = async (id: string) => JSON.parse((await dbRow(id))!.schema) as Schema;
const propsOf = async (row: string) => JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(row).first<string>('props')) ?? '{}') as Record<string, any>;
const setProps = (row: string, props: Record<string, unknown>) => e.DB.prepare('UPDATE pages SET props = ? WHERE id = ?').bind(JSON.stringify(props), row).run();
const relationsOf = (s: Schema) => s.properties.filter((p): p is Extract<PropertyDef, { type: 'relation' }> => p.type === 'relation');
const sorted = (ids: unknown) => [...((ids as string[] | undefined) ?? [])].sort();
const workspaceStub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));

/** Gives row `row` its own ACL: exactly the given people at the given levels. */
async function ownAcl(row: string, grants: [Who, Level][]) {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(row),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${row}`, `u:${who.id}`, level)),
  ]);
}

/** A one-way relation "Proje" from Görevler (A) to Projeler (B), both made by ali. */
async function oneWay(bProps: unknown[] = []) {
  const { id: a } = await newDb(ali, 'Görevler');
  const { id: b } = await newDb(ali, 'Projeler', bProps);
  const rel = pid(await ops(ali, a, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: b } } }]), 'Proje');
  return { a, b, rel };
}

describe('change_type into a two-way relation', () => {
  it('change_type text → relation with two_way creates the partner on the target', async () => {
    const { id: a, schema } = await newDb(ali, 'Görevler', [{ name: 'Proje', type: 'rich_text' }]);
    const { id: b } = await newDb(ali, 'Projeler');
    const proje = pid(schema, 'Proje');
    const before = (await dbRow(b))!;
    const out = await ops(ali, a, [{ op: 'change_type', id: proje, type: 'relation', config: { target: b }, two_way: true }]);
    const partner = relationsOf(await schemaOf(b))[0]!;
    // Exactly as `add` makes it: named after the source database, no limit.
    expect(partner).toMatchObject({ name: 'Görevler', type: 'relation', config: { target: a, partner: proje, limit: null } });
    expect(out.properties.find((p) => p.id === proje)).toMatchObject({ type: 'relation', config: { target: b, partner: partner.id } });
    const after = (await dbRow(b))!;
    expect([after.version, after.schema_version]).toEqual([before.version + 1, before.schema_version + 1]);
    // partner_name names it; a taken one is refused as `add` refuses it.
    const { id: a2, schema: s2 } = await newDb(ali, 'Notlar', [{ name: 'Bağ', type: 'rich_text' }, { name: 'Diğer', type: 'rich_text' }]);
    await ops(ali, a2, [{ op: 'change_type', id: pid(s2, 'Bağ'), type: 'relation', config: { target: b }, two_way: true, partner_name: 'Notları' }]);
    expect(relationsOf(await schemaOf(b)).find((p) => p.name === 'Notları')!.config).toEqual({ target: a2, partner: pid(s2, 'Bağ'), limit: null });
    expect(await refusal(await patch(ali, a2, [{ op: 'change_type', id: pid(s2, 'Diğer'), type: 'relation', config: { target: b }, two_way: true, partner_name: 'Notları' }])))
      .toEqual({ status: 409, code: 'property_name_taken', params: { property: 'Notları' } });
  });

  it('change_type to a self-relation with two_way creates the partner in the same database', async () => {
    const { id: a, schema } = await newDb(ali, 'Notlar', [{ name: 'İlgili', type: 'rich_text' }]);
    const id = pid(schema, 'İlgili');
    const out = await ops(ali, a, [{ op: 'change_type', id, type: 'relation', config: { target: a }, two_way: true }]);
    // As `add` makes a self two-way relation: one property, its own partner, in this database.
    const rel = relationsOf(out);
    expect(rel).toHaveLength(1);
    expect(rel[0]).toMatchObject({ id, config: { target: a, partner: id } });
    expect(relationsOf(await schemaOf(a))).toEqual(rel);
  });

  it('change_type of a one-way relation with two_way fills the new partner from the stored links', async () => {
    const { a, b, rel } = await oneWay();
    const [a1, a2] = await rows(ali, a, [{ title: 'a1' }, { title: 'a2' }]);
    const [b1, b2] = await rows(ali, b, [{ title: 'b1' }, { title: 'b2' }]);
    await setProps(a1.id, { [rel]: [b1.id, b2.id] });
    await setProps(a2.id, { [rel]: [b1.id] });
    await ops(ali, a, [{ op: 'change_type', id: rel, type: 'relation', config: { target: b }, two_way: true, partner_name: 'Görevleri' }]);
    const back = pid(await schemaOf(b), 'Görevleri');
    expect(sorted((await propsOf(b1.id))[back])).toEqual(sorted([a1.id, a2.id]));
    expect((await propsOf(b2.id))[back]).toEqual([a1.id]);
    expect(await propsOf(a1.id)).toEqual({ [rel]: [b1.id, b2.id] });
  });
});

describe('update two_way on an existing relation', () => {
  it('two relations switched on in one call both land on the same partner rows (accumulated, P4-R61)', async () => {
    const { a, b, rel } = await oneWay();
    const second = pid(await ops(ali, a, [{ op: 'add', property: { name: 'İkinci', type: 'relation', config: { target: b } } }]), 'İkinci');
    const [a1] = await rows(ali, a, [{ title: 'a1' }]);
    const [b1] = await rows(ali, b, [{ title: 'b1' }]);
    await setProps(a1.id, { [rel]: [b1.id], [second]: [b1.id] });
    await ops(ali, a, [{ op: 'update', id: rel, two_way: true, partner_name: 'P1' }, { op: 'update', id: second, two_way: true, partner_name: 'P2' }]);
    const sb = await schemaOf(b);
    expect(await propsOf(b1.id)).toEqual({ [pid(sb, 'P1')]: [a1.id], [pid(sb, 'P2')]: [a1.id] });
  });

  it('update two_way true on a one-way relation creates the partner with a numbered name when the name is taken', async () => {
    // Projeler already has a property named after Görevler: the partner takes "Görevler 2" (P4-R79).
    const { a, b, rel } = await oneWay([{ name: 'Görevler', type: 'number' }]);
    const [a1, a2, aHidden, aTrashed] = await rows(ali, a, [{ title: 'a1' }, { title: 'a2' }, { title: 'gizli a' }, { title: 'çöpte a' }]);
    const [b1, b2, b3, bHidden] = await rows(ali, b, [{ title: 'b1' }, { title: 'b2' }, { title: 'b3' }, { title: 'gizli b' }]);
    // The stored truth, including links ali cannot see: rows only the owner sees, a row in the trash.
    await ownAcl(aHidden.id, [[owner, 'full']]);
    await ownAcl(bHidden.id, [[owner, 'full']]);
    await setProps(a1.id, { [rel]: [b1.id, b2.id] });
    await setProps(a2.id, { [rel]: [b1.id] });
    await setProps(aHidden.id, { [rel]: [b2.id, bHidden.id] });
    await setProps(aTrashed.id, { [rel]: [b1.id] });
    expect((await send('DELETE', `/api/pages/${aTrashed.id}`, ali)).status).toBe(200);
    // The DO holds Projeler before the op: its cached rows follow in place.
    expect((await send('GET', `/api/pages/${b1.id}/properties`, ali)).status).toBe(200);
    const before = (await dbRow(b))!;

    const res = await patch(ali, a, [{ op: 'update', id: rel, two_way: true }]);
    expect(res.status).toBe(200);
    const text = await res.text();
    // The answer names no row, and none ali cannot see.
    for (const id of [aHidden.id, bHidden.id, aTrashed.id]) expect(text).not.toContain(id);
    const out = JSON.parse(text) as { schema: Schema };
    const partner = relationsOf(await schemaOf(b)).find((p) => p.config.target === a)!;
    expect(partner).toMatchObject({ name: 'Görevler 2', config: { target: a, partner: rel, limit: null } });
    expect(out.schema.properties.find((p) => p.id === rel)!.config).toMatchObject({ target: b, partner: partner.id });
    // Every link mirrored, as stored: hidden and trashed rows too.
    expect(sorted((await propsOf(b1.id))[partner.id])).toEqual(sorted([a1.id, a2.id, aTrashed.id]));
    expect(sorted((await propsOf(b2.id))[partner.id])).toEqual(sorted([a1.id, aHidden.id]));
    expect((await propsOf(bHidden.id))[partner.id]).toEqual([aHidden.id]);
    expect(await propsOf(b3.id)).toEqual({});
    // Görevler's own values stay; Projeler's version moved once (no per-row trigger).
    expect(await propsOf(a1.id)).toEqual({ [rel]: [b1.id, b2.id] });
    expect((await dbRow(b))!.version).toBe(before.version + 1);
    // The DO's copy of Projeler followed in place (no catch-up read): its rows and its version.
    const cached = await runInDurableObject(workspaceStub(), (inst: Workspace) => {
      const c = inst.cache.get(b);
      return c ? { version: c.version, b2: c.rows.get(b2.id)?.values[partner.id] } : null;
    });
    expect(cached).not.toBeNull();
    expect(cached!.version).toBe(before.version + 1);
    expect(sorted(cached!.b2)).toEqual(sorted([a1.id, aHidden.id]));
    // Reads see it, the DO's copy included: ali sees a1 and a2 (the hidden one only as a count).
    const read = await json(await send('GET', `/api/pages/${b2.id}/properties`, ali));
    expect(read.row.values[partner.id]).toEqual([a1.id, { hidden: 1 }]);
    const read1 = await json(await send('GET', `/api/pages/${b1.id}/properties`, ali));
    expect(sorted(read1.row.values[partner.id].filter((x: unknown) => typeof x === 'string'))).toEqual(sorted([a1.id, a2.id]));
    // Already two-way: nothing changes.
    const again = await patch(ali, a, [{ op: 'update', id: rel, two_way: true }]);
    expect(again.status).toBe(200);
    expect(relationsOf(await schemaOf(b))).toHaveLength(1);
  });

  it('update two_way true with a taken partner_name is refused as add refuses it', async () => {
    const { a, b, rel } = await oneWay([{ name: 'Alınmış', type: 'number' }]);
    const add = await patch(ali, a, [{ op: 'add', property: { name: 'X', type: 'relation', config: { target: b }, two_way: true, partner_name: 'Alınmış' } }]);
    const upd = await patch(ali, a, [{ op: 'update', id: rel, two_way: true, partner_name: 'Alınmış' }]);
    expect([upd.status, await upd.text()]).toEqual([add.status, await add.text()]);
    expect(add.status).toBe(409);
  });

  it('update two_way false removes the partner and its values in one batch', async () => {
    const { id: a } = await newDb(ali, 'Görevler');
    const { id: b } = await newDb(ali, 'Projeler');
    const rel = pid(await ops(ali, a, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: b }, two_way: true, partner_name: 'Görevleri' } }]), 'Proje');
    const back = pid(await schemaOf(b), 'Görevleri');
    // A rollup over the partner goes with it (as a deleted relation's rollups do).
    await ops(ali, b, [{ op: 'add', property: { name: 'Sayı', type: 'rollup', config: { relation: back, target: 'title', function: 'count' } } }]);
    const [a1, a2] = await rows(ali, a, [{ title: 'a1' }, { title: 'a2' }]);
    const [b1, b2] = await rows(ali, b, [{ title: 'b1', values: { [back]: [a1.id, a2.id] } }, { title: 'b2', values: { [back]: [a1.id] } }]);
    expect(sorted((await propsOf(a1.id))[rel])).toEqual(sorted([b1.id, b2.id]));
    const before = (await dbRow(b))!;

    const measured = await runInDurableObject(workspaceStub(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const counted = countingDb(real.DB);
      holder.env = { ...real, DB: counted.db };
      try {
        const r = await inst.updateSchema({ id: ali.id, role: ali.role }, a, [{ op: 'update', id: rel, two_way: false }]);
        return { ok: r.ok, calls: counted.calls() };
      } finally {
        holder.env = real;
      }
    });
    expect(measured.ok).toBe(true);
    // One read batch and one write batch (the recompute after it reads nothing new here).
    expect(measured.calls).toBeLessThanOrEqual(3);
    const sb = await schemaOf(b);
    expect(sb.properties.map((p) => p.name)).toEqual(['Ad']);
    expect(await propsOf(b1.id)).toEqual({});
    expect(await propsOf(b2.id)).toEqual({});
    // The source keeps its links, one-way now.
    expect(relationsOf(await schemaOf(a))[0]!.config).toMatchObject({ target: b, partner: null });
    expect(sorted((await propsOf(a1.id))[rel])).toEqual(sorted([b1.id, b2.id]));
    expect((await propsOf(a2.id))[rel]).toEqual([b1.id]);
    const after = (await dbRow(b))!;
    expect(after.version).toBe(before.version + 1);
    const dbvs = await e.DB.prepare('SELECT DISTINCT dbv FROM pages WHERE id IN (?, ?)').bind(b1.id, b2.id).all<{ dbv: number }>();
    expect(dbvs.results).toEqual([{ dbv: after.version }]);
    // Turning it back on rebuilds the partner from the links that stayed.
    await ops(ali, a, [{ op: 'update', id: rel, two_way: true, partner_name: 'Görevleri' }]);
    const again = pid(await schemaOf(b), 'Görevleri');
    expect(sorted((await propsOf(b1.id))[again])).toEqual(sorted([a1.id, a2.id]));
  });

  it('a self two-way relation: on mirrors every link back in the same property (limit 1 replaces, P4-R60/R61); off keeps the values one-way', async () => {
    const { id: a } = await newDb(ali, 'Kişiler');
    const rel = pid(await ops(ali, a, [{ op: 'add', property: { name: 'Bağlı', type: 'relation', config: { target: a } } }]), 'Bağlı');
    const [r1, r2, r3] = await rows(ali, a, [{ title: 'r1' }, { title: 'r2' }, { title: 'r3' }]);
    await setProps(r1.id, { [rel]: [r2.id, r3.id] });
    await ops(ali, a, [{ op: 'update', id: rel, two_way: true }]);
    expect(relationsOf(await schemaOf(a))).toEqual([expect.objectContaining({ id: rel, config: expect.objectContaining({ target: a, partner: rel }) })]);
    expect((await propsOf(r2.id))[rel]).toEqual([r1.id]);
    expect((await propsOf(r3.id))[rel]).toEqual([r1.id]);
    await ops(ali, a, [{ op: 'update', id: rel, two_way: false }]);
    expect(relationsOf(await schemaOf(a))[0]!.config).toMatchObject({ partner: null });
    expect((await propsOf(r2.id))[rel]).toEqual([r1.id]);

    // Limit 1: the links are replayed in the database's row order on the accumulated state, so the
    // last row pointing at s2 keeps it and the earlier one loses it.
    const { id: c } = await newDb(ali, 'Eşler');
    const one = pid(await ops(ali, c, [{ op: 'add', property: { name: 'Eş', type: 'relation', config: { target: c, limit: 1 } } }]), 'Eş');
    const [s1, s2, s3] = await rows(ali, c, [{ title: 's1' }, { title: 's2' }, { title: 's3' }]);
    await setProps(s1.id, { [one]: [s2.id] });
    await setProps(s3.id, { [one]: [s2.id] });
    await ops(ali, c, [{ op: 'update', id: one, two_way: true }]);
    expect(await propsOf(s1.id)).toEqual({});
    expect(await propsOf(s2.id)).toEqual({ [one]: [s3.id] });
    expect(await propsOf(s3.id)).toEqual({ [one]: [s2.id] });
  });

  it('two_way on a non-relation → invalid_request', async () => {
    const { id: a, schema } = await newDb(ali, 'Görevler', [{ name: 'Puan', type: 'number' }, { name: 'Not', type: 'rich_text' }]);
    const before = (await dbRow(a))!.schema;
    expect(await refusal(await patch(ali, a, [{ op: 'update', id: pid(schema, 'Puan'), two_way: true }]))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await patch(ali, a, [{ op: 'update', id: pid(schema, 'Puan'), two_way: false }]))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await patch(ali, a, [{ op: 'change_type', id: pid(schema, 'Not'), type: 'number', two_way: true }]))).toEqual({ status: 400, code: 'invalid_request' });
    // partner_name only names a partner being made.
    const { id: b } = await newDb(ali, 'Projeler');
    expect(await refusal(await patch(ali, a, [{ op: 'change_type', id: pid(schema, 'Not'), type: 'relation', config: { target: b }, partner_name: 'X' }]))).toEqual({ status: 400, code: 'invalid_request' });
    // Shapes: not a boolean, not a string.
    expect(await refusal(await patch(ali, a, [{ op: 'update', id: pid(schema, 'Puan'), two_way: 'evet' }]))).toEqual({ status: 400, code: 'invalid_schema' });
    expect(await refusal(await patch(ali, a, [{ op: 'change_type', id: pid(schema, 'Not'), type: 'relation', two_way: true, partner_name: 5 }]))).toEqual({ status: 400, code: 'invalid_schema' });
    expect((await dbRow(a))!.schema).toBe(before);
  });
});

describe('fix round 1 (P5-R55)', () => {
  it('partner_name on a relation that is already two-way → invalid_request (it only names a partner being made)', async () => {
    const { a, b, rel } = await oneWay();
    await ops(ali, a, [{ op: 'update', id: rel, two_way: true, partner_name: 'Görevleri' }]);
    const before = (await dbRow(b))!.schema;
    expect(await refusal(await patch(ali, a, [{ op: 'update', id: rel, two_way: true, partner_name: 'Yeni ad' }]))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await patch(ali, a, [{ op: 'change_type', id: rel, type: 'relation', config: { target: b }, two_way: true, partner_name: 'Yeni ad' }])))
      .toEqual({ status: 400, code: 'invalid_request' });
    expect((await dbRow(b))!.schema).toBe(before);
    // Without a name it stays a no-op.
    expect((await patch(ali, a, [{ op: 'update', id: rel, two_way: true }])).status).toBe(200);
  });

  it('a target in the trash: switching on is refused as add refuses it; switching off is allowed by update and change_type alike', async () => {
    const { id: a } = await newDb(ali, 'Görevler');
    const { id: b } = await newDb(ali, 'Projeler');
    const s = await ops(ali, a, [
      { op: 'add', property: { name: 'Tek', type: 'relation', config: { target: b } } },
      { op: 'add', property: { name: 'Bir', type: 'relation', config: { target: b }, two_way: true, partner_name: 'Geri 1' } },
      { op: 'add', property: { name: 'İki', type: 'relation', config: { target: b }, two_way: true, partner_name: 'Geri 2' } },
    ]);
    const [tek, bir, iki] = ['Tek', 'Bir', 'İki'].map((n) => pid(s, n)) as [string, string, string];
    const sb = await schemaOf(b);
    const [geri1, geri2] = [pid(sb, 'Geri 1'), pid(sb, 'Geri 2')];
    const [a1] = await rows(ali, a, [{ title: 'a1' }]);
    const [b1] = await rows(ali, b, [{ title: 'b1' }]);
    await setProps(a1.id, { [bir]: [b1.id], [iki]: [b1.id] });
    await setProps(b1.id, { [geri1]: [a1.id], [geri2]: [a1.id] });
    expect((await send('DELETE', `/api/pages/${b}`, ali)).status).toBe(200);
    // On: the same answer `add` gives for a database in the trash.
    const add = await patch(ali, a, [{ op: 'add', property: { name: 'Yeni', type: 'relation', config: { target: b }, two_way: true } }]);
    const on = await patch(ali, a, [{ op: 'update', id: tek, two_way: true }]);
    expect([on.status, await on.text()]).toEqual([add.status, await add.text()]);
    expect(add.status).toBe(404);
    // Off: both ops remove the partner from the trashed database, with its values.
    await ops(ali, a, [{ op: 'update', id: bir, two_way: false }]);
    await ops(ali, a, [{ op: 'change_type', id: iki, type: 'relation', config: { target: b }, two_way: false }]);
    expect((await schemaOf(b)).properties.map((p) => p.name)).toEqual(['Ad']);
    expect(await propsOf(b1.id)).toEqual({});
    expect(relationsOf(await schemaOf(a)).map((p) => p.config.partner)).toEqual([null, null, null]);
    expect(await propsOf(a1.id)).toEqual({ [bir]: [b1.id], [iki]: [b1.id] });
  });

  it('switching off one side of a sub-items pair removes the other side and its values, and sub-items', async () => {
    const { id: a } = await newDb(ali, 'Ağaç');
    const s = await ops(ali, a, [{ op: 'sub_items', on: true, parent_name: 'Üst', children_name: 'Alt' }]);
    const [ust, alt] = [pid(s, 'Üst'), pid(s, 'Alt')];
    const [r1, r2] = await rows(ali, a, [{ title: 'r1' }, { title: 'r2' }]);
    await setProps(r1.id, { [ust]: [r2.id] });
    await setProps(r2.id, { [alt]: [r1.id] });
    const out = await ops(ali, a, [{ op: 'update', id: ust, two_way: false }]);
    expect(out.properties.map((p) => p.name)).toEqual(['Ad', 'Üst']);
    expect(out.properties.find((p) => p.id === ust)!.config).toMatchObject({ target: a, partner: null, limit: 1 });
    expect(out.sub_items).toBeNull();
    expect(await propsOf(r1.id)).toEqual({ [ust]: [r2.id] });
    expect(await propsOf(r2.id)).toEqual({});
  });
});

describe('a self relation with a separate partner property (P7-R78, Atlas: Bağımlı Olduğu ↔ Bunu Bekleyen)', () => {
  const writeValues = async (row: string, values: Record<string, unknown>) => {
    const res = await send('PATCH', `/api/pages/${row}/properties`, ali, { values });
    expect(res.status, await res.clone().text()).toBe(200);
  };
  /** Mekanikler with "Bağımlı Olduğu" ↔ "Bunu Bekleyen" and the rows 001, 014, 027. */
  async function mechanics() {
    const { id: db } = await newDb(ali, 'Mekanikler');
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Bağımlı Olduğu', type: 'relation', config: { target: db }, two_way: true, partner_name: 'Bunu Bekleyen' } }]);
    const [deps, waiting] = [pid(s, 'Bağımlı Olduğu'), pid(s, 'Bunu Bekleyen')];
    const [m001, m014, m027] = await rows(ali, db, [{ title: '001 · Kulüp Finansı' }, { title: '014 · Sponsorluk' }, { title: '027 · Scout Ağı' }]);
    return { db, s, deps, waiting, m001: m001.id as string, m014: m014.id as string, m027: m027.id as string };
  }

  it('add with partner_name makes two properties of this database, each the other\'s partner; no partner_name keeps one property its own partner', async () => {
    const { db, s, deps, waiting } = await mechanics();
    expect(relationsOf(s)).toEqual([
      { id: deps, name: 'Bağımlı Olduğu', type: 'relation', config: { target: db, partner: waiting, limit: null } },
      { id: waiting, name: 'Bunu Bekleyen', type: 'relation', config: { target: db, partner: deps, limit: null } },
    ]);
    expect(relationsOf(await schemaOf(db))).toEqual(relationsOf(s));
    // The single self-partner stays what a self two-way relation without a partner name is.
    const one = await ops(ali, db, [{ op: 'add', property: { name: 'İlgili', type: 'relation', config: { target: db }, two_way: true } }]);
    expect(one.properties.find((p) => p.name === 'İlgili')!.config).toEqual({ target: db, partner: pid(one, 'İlgili'), limit: null });
    // Its own name as the partner's is that same property (Notion's synced_property_name of a self-partner, read back).
    const same = await ops(ali, db, [{ op: 'add', property: { name: 'Benzer', type: 'relation', config: { target: db }, two_way: true, partner_name: ' Benzer ' } }]);
    expect(same.properties.find((p) => p.name === 'Benzer')!.config).toEqual({ target: db, partner: pid(same, 'Benzer'), limit: null });
    expect(relationsOf(same)).toHaveLength(4);
    // The partner's name is checked as any property name: taken → refused, nothing written.
    const before = (await dbRow(db))!.schema;
    expect(await refusal(await patch(ali, db, [{ op: 'add', property: { name: 'Alt Ekranlar', type: 'relation', config: { target: db }, two_way: true, partner_name: 'İlgili' } }])))
      .toEqual({ status: 409, code: 'property_name_taken', params: { property: 'İlgili' } });
    expect((await dbRow(db))!.schema).toBe(before);
    // A partner name without two_way names nothing.
    expect(await refusal(await patch(ali, db, [{ op: 'add', property: { name: 'Alt Ekranlar', type: 'relation', config: { target: db }, partner_name: 'Üst Ekran' } }])))
      .toEqual({ status: 400, code: 'invalid_request' });
  });

  it('Atlas: 027 depends on 001 → 001 waits for 027 and gains no dependency; the reverse write and removals mirror too', async () => {
    const { deps, waiting, m001, m014, m027 } = await mechanics();
    await writeValues(m027, { [deps]: [m001] });
    expect(await propsOf(m027)).toEqual({ [deps]: [m001] });
    expect(await propsOf(m001)).toEqual({ [waiting]: [m027] });
    await writeValues(m014, { [deps]: [m001, m027] });
    expect(await propsOf(m001)).toEqual({ [waiting]: [m027, m014] });
    expect(await propsOf(m027)).toEqual({ [deps]: [m001], [waiting]: [m014] });
    // 001's own dependencies are still none.
    expect((await propsOf(m001))[deps]).toBeUndefined();
    // Written from the other side: 001 is waited for by nobody but 014 now → 027 no longer depends on 001.
    await writeValues(m001, { [waiting]: [m014] });
    expect(await propsOf(m027)).toEqual({ [waiting]: [m014] });
    expect(await propsOf(m014)).toEqual({ [deps]: [m001, m027] });
    // A row related to itself (P7-R92 F1): both sides list it, as Notion shows one link from both ends.
    await writeValues(m001, { [deps]: [m001] });
    expect(await propsOf(m001)).toEqual({ [deps]: [m001], [waiting]: [m014, m001] });
  });

  it('a self link stays on both sides: set, clear and toggle from either side never drift or loop (F1)', async () => {
    const { deps, waiting, m001, m014 } = await mechanics();
    // Set on B, then clear it on A: both sides follow.
    await writeValues(m001, { [waiting]: [m001] });
    expect(await propsOf(m001)).toEqual({ [deps]: [m001], [waiting]: [m001] });
    await writeValues(m001, { [deps]: [] });
    expect(await propsOf(m001)).toEqual({});
    // Toggle it on and off a few times with another link beside it.
    for (let i = 0; i < 3; i++) {
      await writeValues(m001, { [deps]: [m014, m001] });
      expect(await propsOf(m001)).toEqual({ [deps]: [m014, m001], [waiting]: [m001] });
      expect(await propsOf(m014)).toEqual({ [waiting]: [m001] });
      await writeValues(m001, { [deps]: [m014] });
      expect(await propsOf(m001)).toEqual({ [deps]: [m014] });
    }
    // Both lists written as an import writes them (the self link on both): removing it from one side clears the other.
    await writeValues(m001, { [deps]: [m001], [waiting]: [m001] });
    expect(await propsOf(m001)).toEqual({ [deps]: [m001], [waiting]: [m001] });
    expect(await propsOf(m014)).toEqual({});
    await writeValues(m001, { [waiting]: [] });
    expect(await propsOf(m001)).toEqual({});
  });

  it('switching a self relation on with partner_name fills a row\'s link to itself on both sides (F1)', async () => {
    const { id: db } = await newDb(ali, 'Döngüler');
    const rel = pid(await ops(ali, db, [{ op: 'add', property: { name: 'Bağlı', type: 'relation', config: { target: db } } }]), 'Bağlı');
    const [r1, r2] = await rows(ali, db, [{ title: 'r1' }, { title: 'r2' }]);
    await setProps(r1.id, { [rel]: [r1.id, r2.id] });
    const back = pid(await ops(ali, db, [{ op: 'update', id: rel, two_way: true, partner_name: 'Geri' }]), 'Geri');
    expect(await propsOf(r1.id)).toEqual({ [rel]: [r1.id, r2.id], [back]: [r1.id] });
    expect(await propsOf(r2.id)).toEqual({ [back]: [r1.id] });
  });

  it('a rollup and a formula over either side of a pair recompute on the row the mirror wrote (F12)', async () => {
    const { db, deps, waiting, m001, m027 } = await mechanics();
    const s = await ops(ali, db, [
      { op: 'add', property: { name: 'Bekleyen sayısı', type: 'rollup', config: { relation: waiting, target: 'title', function: 'count' } } },
      { op: 'add', property: { name: 'Bağımlılık', type: 'formula', config: { expression: 'prop("Bağımlı Olduğu").length()' } } },
    ]);
    await writeValues(m027, { [deps]: [m001] });
    const read = async (row: string) => (await json(await send('GET', `/api/pages/${row}/properties`, ali))).row.values as Record<string, unknown>;
    const num = (v: number) => ({ t: 'number', v });
    expect((await read(m001))[pid(s, 'Bekleyen sayısı')]).toEqual(num(1));
    expect((await read(m001))[pid(s, 'Bağımlılık')]).toEqual(num(0));
    expect((await read(m027))[pid(s, 'Bağımlılık')]).toEqual(num(1));
    await writeValues(m027, { [deps]: [] });
    expect((await read(m001))[pid(s, 'Bekleyen sayısı')]).toEqual(num(0));
  });

  it('switching a one-way self relation on with partner_name makes the partner and fills it from the stored links; off deletes it and its values', async () => {
    const { id: db } = await newDb(ali, 'Ekranlar');
    const alt = pid(await ops(ali, db, [{ op: 'add', property: { name: 'Alt Ekranlar', type: 'relation', config: { target: db } } }]), 'Alt Ekranlar');
    const [tm, t1, t2, solo] = await rows(ali, db, [{ title: 'Transfer Merkezi' }, { title: 'Liste' }, { title: 'Teklif' }, { title: 'Tek' }]);
    await setProps(tm.id, { [alt]: [t1.id, t2.id] });
    await setProps(t1.id, { [alt]: [t2.id] });
    const s = await ops(ali, db, [{ op: 'update', id: alt, two_way: true, partner_name: 'Üst Ekran' }]);
    const ust = pid(s, 'Üst Ekran');
    expect(s.properties.find((p) => p.id === alt)!.config).toEqual({ target: db, partner: ust, limit: null });
    expect(s.properties.find((p) => p.id === ust)!.config).toEqual({ target: db, partner: alt, limit: null });
    // The parent keeps its children and gains no parent (Atlas: "Transfer Merkezi".parent was its 3 children).
    expect(await propsOf(tm.id)).toEqual({ [alt]: [t1.id, t2.id] });
    expect(await propsOf(t1.id)).toEqual({ [alt]: [t2.id], [ust]: [tm.id] });
    expect(sorted((await propsOf(t2.id))[ust])).toEqual(sorted([tm.id, t1.id]));
    expect(await propsOf(solo.id)).toEqual({});
    // Off: the partner goes with its values; this side keeps its links one-way.
    const off = await ops(ali, db, [{ op: 'update', id: alt, two_way: false }]);
    expect(off.properties.map((p) => p.name)).toEqual(['Ad', 'Alt Ekranlar']);
    expect(off.properties[1]!.config).toEqual({ target: db, partner: null, limit: null });
    expect(await propsOf(tm.id)).toEqual({ [alt]: [t1.id, t2.id] });
    expect(await propsOf(t1.id)).toEqual({ [alt]: [t2.id] });
    expect(await propsOf(t2.id)).toEqual({});
  });

  it('change_type into a self relation with partner_name makes the pair; leaving it deletes the partner', async () => {
    const { id: db, schema } = await newDb(ali, 'Adımlar', [{ name: 'Önceki', type: 'rich_text' }]);
    const prev = pid(schema, 'Önceki');
    const s = await ops(ali, db, [{ op: 'change_type', id: prev, type: 'relation', config: { target: db }, two_way: true, partner_name: 'Sonraki' }]);
    const next = pid(s, 'Sonraki');
    expect(relationsOf(s).map((p) => [p.id, p.config.partner])).toEqual([[prev, next], [next, prev]]);
    const back = await ops(ali, db, [{ op: 'change_type', id: prev, type: 'rich_text' }]);
    expect(back.properties.map((p) => [p.name, p.type])).toEqual([['Ad', 'title'], ['Önceki', 'rich_text']]);
  });

  it('delete one side: the other stays, one-way, with its values; rename keeps the pair', async () => {
    const { db, deps, waiting, m001, m027 } = await mechanics();
    await writeValues(m027, { [deps]: [m001] });
    const renamed = await ops(ali, db, [{ op: 'update', id: waiting, name: 'Bekleyenler' }]);
    expect(renamed.properties.find((p) => p.id === deps)!.config).toMatchObject({ partner: waiting });
    expect(renamed.properties.find((p) => p.id === waiting)).toMatchObject({ name: 'Bekleyenler', config: { partner: deps } });
    const s = await ops(ali, db, [{ op: 'delete', id: deps }]);
    expect(relationsOf(s)).toEqual([{ id: waiting, name: 'Bekleyenler', type: 'relation', config: { target: db, partner: null, limit: null } }]);
    expect((await propsOf(m001))[waiting]).toEqual([m027]);
    // One-way now: a write on it mirrors nothing.
    await writeValues(m001, { [waiting]: [] });
    expect(await propsOf(m027)).toEqual({ [deps]: [m001] });
  });

  it('a database copy keeps the pair on the copy, pointing at the copied rows; a row copy mirrors both sides', async () => {
    const { db, deps, waiting, m001, m027 } = await mechanics();
    await writeValues(m027, { [deps]: [m001] });
    const res = await send('POST', `/api/databases/${db}/duplicate`, ali, {});
    expect(res.status, await res.clone().text()).toBe(201);
    const copy = (await json(res)).page.id as string;
    const cs = await schemaOf(copy);
    expect(relationsOf(cs).map((p) => [p.id, p.config.target, p.config.partner])).toEqual([[deps, copy, waiting], [waiting, copy, deps]]);
    const copied = (await e.DB.prepare(`SELECT id, title, props FROM pages WHERE parent_id = ? AND kind = 'row'`).bind(copy).all<{ id: string; title: string; props: string }>()).results;
    const byTitle = new Map(copied.map((r) => [r.title, { id: r.id, props: JSON.parse(r.props ?? '{}') }]));
    const c001 = byTitle.get('001 · Kulüp Finansı')!;
    const c027 = byTitle.get('027 · Scout Ağı')!;
    expect(c027.props).toEqual({ [deps]: [c001.id] });
    expect(c001.props).toEqual({ [waiting]: [c027.id] });
    // A row copy: the copy depends on 001, so 001 waits for it too.
    const r = await send('POST', `/api/databases/${db}/rows/${m027}/duplicate`, ali, {});
    expect(r.status, await r.clone().text()).toBe(201);
    const rc = (await json(r)).page.id as string;
    expect(await propsOf(rc)).toEqual({ [deps]: [m001] });
    expect(sorted((await propsOf(m001))[waiting])).toEqual(sorted([m027, rc]));
    expect((await propsOf(m001))[deps]).toBeUndefined();
  });
});

describe('the target database (P4-R83 I4): what `add` asks of it', () => {
  /** Görevler (A: owner full, ali edit) with "Metin", and a one-way relation "Bağ" to `target` that the owner made. */
  async function towards(target: string) {
    const { id: a, schema } = await newDb(owner, 'Görevler', [{ name: 'Metin', type: 'rich_text' }], [[ali, 'edit']]);
    const s = await ops(owner, a, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target } } }]);
    return { a, metin: pid(schema, 'Metin'), rel: pid(s, 'Bağ') };
  }
  /** The answers to ali's add, change_type and update two_way towards `target`. */
  async function answers(target: string) {
    const x = await towards(target);
    const out: [number, string][] = [];
    for (const list of [
      [{ op: 'add', property: { name: 'Yeni', type: 'relation', config: { target }, two_way: true } }],
      [{ op: 'change_type', id: x.metin, type: 'relation', config: { target }, two_way: true }],
      [{ op: 'update', id: x.rel, two_way: true }],
    ]) {
      const res = await patch(ali, x.a, list);
      out.push([res.status, await res.text()]);
    }
    return { ...x, out };
  }

  it('a hidden target is refused exactly as add refuses it', async () => {
    const { id: hidden } = await newDb(owner, 'Gizli');
    const { id: hiddenLocked } = await newDb(owner, 'Gizli kilitli');
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(hiddenLocked).run();
    const before = [(await dbRow(hidden))!.schema, (await dbRow(hiddenLocked))!.schema];
    const h = await answers(hidden);
    const hl = await answers(hiddenLocked);
    expect(h.out[0]![0]).toBe(404);
    expect(JSON.parse(h.out[0]![1]).code).toBe('page_not_found');
    for (const x of [h, hl]) for (const o of x.out) expect(o).toEqual(h.out[0]);
    // Switching off a two-way relation to a hidden database answers the same: ali cannot tell
    // whether it was two-way (the partner is masked in the schema ali reads).
    const twoWay = await towards(hidden);
    const both = pid(await ops(owner, twoWay.a, [{ op: 'add', property: { name: 'İki', type: 'relation', config: { target: hidden }, two_way: true } }]), 'İki');
    for (const id of [both, twoWay.rel]) {
      const off = await patch(ali, twoWay.a, [{ op: 'update', id, two_way: false }]);
      expect([off.status, await off.text()]).toEqual(h.out[0]);
    }
    expect((await dbRow(hiddenLocked))!.schema).toBe(before[1]);
    expect(relationsOf(await schemaOf(hidden))).toHaveLength(1);
  });

  it('a locked target → page_locked', async () => {
    const { id: b } = await newDb(owner, 'Kilitli', [], [[ali, 'edit']]);
    const x = await towards(b);
    const both = pid(await ops(owner, x.a, [{ op: 'add', property: { name: 'İki', type: 'relation', config: { target: b }, two_way: true } }]), 'İki');
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(b).run();
    const before = (await dbRow(b))!.schema;
    const y = await answers(b);
    expect(JSON.parse(y.out[0]![1])).toMatchObject({ code: 'page_locked' });
    for (const o of y.out) expect(o).toEqual(y.out[0]);
    expect(y.out[0]![0]).toBe(409);
    expect(await refusal(await patch(ali, x.a, [{ op: 'update', id: both, two_way: false }]))).toEqual({ status: 409, code: 'page_locked' });
    expect((await dbRow(b))!.schema).toBe(before);
  });

  it('edit_content on the target → refused as add refuses it', async () => {
    for (const level of ['edit_content', 'view'] as Level[]) {
      const { id: b } = await newDb(owner, `Projeler ${level}`, [], [[ali, level]]);
      const x = await towards(b);
      const both = pid(await ops(owner, x.a, [{ op: 'add', property: { name: 'İki', type: 'relation', config: { target: b }, two_way: true } }]), 'İki');
      const before = (await dbRow(b))!.schema;
      const y = await answers(b);
      expect(y.out[0]![0]).toBe(403);
      expect(JSON.parse(y.out[0]![1]).code).toBe('forbidden');
      for (const o of y.out) expect(o).toEqual(y.out[0]);
      const off = await patch(ali, x.a, [{ op: 'update', id: both, two_way: false }]);
      expect([off.status, await off.text()]).toEqual(y.out[0]);
      expect((await dbRow(b))!.schema).toBe(before);
    }
  });

  it('both ops carry if_schema_version: a stale version → 409 schema_conflict with current_schema', async () => {
    const { id: a, schema } = await newDb(ali, 'Görevler', [{ name: 'Metin', type: 'rich_text' }]);
    const { id: b } = await newDb(ali, 'Projeler');
    const rel = pid(await ops(ali, a, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: b } } }]), 'Proje');
    const sv = (await dbRow(a))!.schema_version;
    const bBefore = (await dbRow(b))!.schema;
    for (const list of [
      [{ op: 'update', id: rel, two_way: true }],
      [{ op: 'change_type', id: pid(schema, 'Metin'), type: 'relation', config: { target: b }, two_way: true }],
    ]) {
      const res = await patch(ali, a, list, { if_schema_version: sv - 1 });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { code: string; current_schema: Schema; schema_version: number };
      expect(body.code).toBe('schema_conflict');
      expect(body.schema_version).toBe(sv);
      expect(body.current_schema.properties.map((p) => p.name)).toEqual(['Ad', 'Metin', 'Proje']);
      expect((await dbRow(b))!.schema).toBe(bBefore);
    }
    // On the current version both go through.
    let res = await patch(ali, a, [{ op: 'update', id: rel, two_way: true }], { if_schema_version: sv });
    expect(res.status).toBe(200);
    res = await patch(ali, a, [{ op: 'change_type', id: pid(schema, 'Metin'), type: 'relation', config: { target: b }, two_way: true }], { if_schema_version: (await json(res)).schema_version });
    expect(res.status).toBe(200);
    expect(relationsOf(await schemaOf(b))).toHaveLength(2);
  });
});

describe('D1 cost (spec §12)', () => {
  /** `n` rows in `db`, titled r1…rn, in one statement. */
  async function bulkRows(db: string, n: number, props: (i: string) => string = () => 'NULL') {
    const page = (await e.DB.prepare('SELECT space_id, acl_id FROM pages WHERE id = ?').bind(db).first<{ space_id: string; acl_id: string }>())!;
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?5)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, position, props)
       SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-8' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
              ?1, 'database', 'row', 'teamspace', ?2, ?3, 'r' || i, 'r' || i, '', ?4, i, ?4, i, printf('a%04d', i), ${props('i')}
       FROM n`,
    ).bind(db, page.space_id, page.acl_id, ali.id, n).run();
  }
  const measure = (db: string, list: unknown[]) =>
    runInDurableObject(workspaceStub(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const counted = countingDb(real.DB);
      holder.env = { ...real, DB: counted.db };
      try {
        const r = await inst.updateSchema({ id: ali.id, role: ali.role }, db, list);
        return { ok: r.ok, written: counted.rowsWritten(), read: counted.rowsRead(), calls: counted.calls() };
      } finally {
        holder.env = real;
      }
    });

  it('switching two-way on and off over 500 linked rows on each side: 2–3 D1 calls, ~2 rows written per partner row', async () => {
    const { a, b, rel } = await oneWay();
    await bulkRows(b, 500);
    // Each Görevler row i links Projeler rows i and i+1 (the last one only its own).
    await bulkRows(a, 500, (i) => `json_object('${rel}', (SELECT json_group_array(x.id) FROM pages x WHERE x.parent_id = '${b}' AND x.title IN ('r' || ${i}, 'r' || (${i} + 1))))`);
    const on = await measure(a, [{ op: 'update', id: rel, two_way: true, partner_name: 'Görevleri' }]);
    expect(on.ok).toBe(true);
    const back = pid(await schemaOf(b), 'Görevleri');
    const r2 = await e.DB.prepare(`SELECT props FROM pages WHERE parent_id = ? AND title = 'r2'`).bind(b).first<string>('props');
    expect((JSON.parse(r2!) as Record<string, string[]>)[back]).toHaveLength(2);
    const off = await measure(a, [{ op: 'update', id: rel, two_way: false }]);
    expect(off.ok).toBe(true);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND json_type(props, '$.' || ?) IS NOT NULL`).bind(b, back).first<number>('n')).toBe(0);
    // Measured (spec §12): on 1,009 written, 2,623 read; off 1,009 written, 2,246 read; 2 D1 calls
    // each. One write per partner row plus its pages_rows_dbv entry, and the two database rows,
    // their change rows and the schema_version trigger; the reads are both databases' rows once.
    for (const m of [on, off]) {
      expect(m.calls).toBe(2);
      expect(m.written).toBeLessThanOrEqual(2 * 500 + 10);
      // Plan 5b Task 1 (0036): +1 read per partner row whose props change (row_access_au's WHEN reads
      // the database's row_access_spec): measured on 2,623 → 3,127, off 2,314 → 2,817.
      expect(m.read).toBeLessThanOrEqual(3 * 1000 + 500);
    }
  });
});
