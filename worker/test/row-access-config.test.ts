import { env, runInDurableObject } from 'cloudflare:test';
import { rowAccessSpec, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { Workspace } from '../src/databases/workspace-do';
import { ROW_ACCESS_MAX_GRANTS } from '../src/databases/schema-ops';
import { dbHelpers, json, ops, pid, refusal, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, mintToken, newUser, send, type Who } from './helpers';
import { call as mcpCall } from './mcp-helpers';

// Plan 5b Task 5: setting `row_access` on a people property (schema ops, create, copies, restores)
// and the grant cap on every path that can make many grants at once (P5b-R3, R4, R15/F10, R32).
// Fixture: owner (full on the pages it makes), E (edit), N and P (listed in rows), F (a guest).

const e = env as unknown as Env;
let owner: Who;
let ed: Who;
let n: Who;
let p: Who;
let ts = '';

const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));
let made = 0;
/** Each database needs its own unique-id prefix. */
const props = (extra: unknown[] = []) => [
  { name: 'Kod', type: 'unique_id', config: { prefix: `ERIS${String.fromCharCode(65 + Math.floor(made / 26) % 26)}${String.fromCharCode(65 + (made++ % 26))}` } },
  { name: 'Sorumlu', type: 'people' },
  { name: 'Not', type: 'rich_text' },
  ...extra,
];
const schemaVersion = async (db: string) => Number(await e.DB.prepare('SELECT schema_version FROM databases WHERE page_id = ?1').bind(db).first('schema_version'));
const grants = async (db: string) => Number(await e.DB.prepare('SELECT COUNT(*) AS n FROM row_access WHERE database_id = ?1').bind(db).first('n'));
const specOf = async (db: string) => await e.DB.prepare('SELECT row_access_spec AS s FROM databases WHERE page_id = ?1').bind(db).first<string | null>('s');
const patch = (who: Who, db: string, list: unknown[]) => send('PATCH', `/api/databases/${db}/schema`, who, { ops: list });
const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
/** Makes every due database snapshot due now and runs the DO's alarm work (a version of the state so far). */
const snapshotNow = () =>
  runInDurableObject(ws(), async (inst: Workspace, state) => {
    state.storage.sql.exec('UPDATE snapshot_due SET first_at = 0, last_at = 0');
    await inst.alarm();
  });
/** The people property's `row_access` written straight into the schema text (the triggers still derive the grants), past the cap the schema op enforces. */
async function rawSpec(db: string, prop: string, level: string | null) {
  const schema = JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?1').bind(db).first<string>('schema'))!) as Schema;
  const def = schema.properties.find((x) => x.id === prop)!;
  (def.config as { row_access: string | null }).row_access = level;
  await e.DB.prepare('UPDATE databases SET schema = ?2, version = version + 1 WHERE page_id = ?1').bind(db, JSON.stringify(schema)).run();
}
/** `ed` becomes a member of teamspace `team` at `level`. */
async function member(team: string, who: Who, level: string) {
  await e.DB.batch([
    e.DB.prepare(`INSERT OR IGNORE INTO teamspace_members (teamspace_id, user_id, role) VALUES (?1, ?2, 'member')`).bind(team, who.id),
    e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, ?3) ON CONFLICT (acl_id, principal) DO UPDATE SET level = ?3`).bind(`t:${team}`, `u:${who.id}`, level),
    // The teamspace's other grants (members, everyone) sit at the same level, so the member's own is the rank.
    e.DB.prepare(`UPDATE acl_grants SET level = ?2 WHERE acl_id = ?1`).bind(`t:${team}`, level),
  ]);
}

/** A database under a page where ed has `edit`; its Sorumlu id and two rows (N and P listed). */
async function fixture(level: string | null = null) {
  const { id: db, schema, parent } = await newDb(owner, 'Görevler', props(), [[ed, 'edit']]);
  const sorumlu = pid(schema, 'Sorumlu');
  if (level) await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: level } }]);
  const [a, b] = await rows(owner, db, [{ title: 'A', values: { [sorumlu]: [n.id] } }, { title: 'B', values: { [sorumlu]: [p.id, n.id] } }]);
  return { db, parent, sorumlu, not: pid(schema, 'Not'), a: a.id as string, b: b.id as string, schema };
}

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@erisim.test');
  ed = await newUser(owner, 'duzenleyen@erisim.test', 'member');
  n = await newUser(owner, 'kisi-n@erisim.test', 'member');
  p = await newUser(owner, 'kisi-p@erisim.test', 'member');
  ts = await createTeamspace(owner, 'Erişim ayarı', 'closed');
});

describe('setting row_access needs full (P5b-R3)', () => {
  it('an edit member cannot set it by update, add or change_type; the full owner can', async () => {
    const f = await fixture();
    const v0 = await schemaVersion(f.db);
    // update
    let res = await patch(ed, f.db, [{ op: 'update', id: f.sorumlu, config: { row_access: 'edit' } }]);
    expect(await refusal(res)).toEqual({ status: 403, code: 'forbidden' });
    expect(await schemaVersion(f.db)).toBe(v0);
    expect(await grants(f.db)).toBe(0);
    // add a people property that grants
    res = await patch(ed, f.db, [{ op: 'add', property: { name: 'Gözden geçiren', type: 'people', config: { row_access: 'view' } } }]);
    expect(await refusal(res)).toEqual({ status: 403, code: 'forbidden' });
    // change a text property into people that grants
    res = await patch(ed, f.db, [{ op: 'change_type', id: f.not, type: 'people', config: { row_access: 'view' } }]);
    expect(await refusal(res)).toEqual({ status: 403, code: 'forbidden' });
    expect(await schemaVersion(f.db)).toBe(v0);
    expect(await specOf(f.db)).toBeNull();

    // The same ops by the full owner succeed, and the triggers grant.
    await ops(owner, f.db, [{ op: 'update', id: f.sorumlu, config: { row_access: 'edit' } }]);
    expect(await grants(f.db)).toBe(3);
    await ops(owner, f.db, [{ op: 'add', property: { name: 'Gözden geçiren', type: 'people', config: { row_access: 'view' } } }]);
    const changed = await ops(owner, f.db, [{ op: 'change_type', id: f.not, type: 'people', config: { row_access: 'comment' } }]);
    expect(rowAccessSpec(changed)?.map(([, l]) => l)).toEqual(['edit', 'comment', 'view']);
  });

  it('an edit member may change limit or notify of a property that has row_access; it is kept', async () => {
    const f = await fixture('edit');
    const v0 = await schemaVersion(f.db);
    const out = await ops(ed, f.db, [{ op: 'update', id: f.sorumlu, config: { limit: 1, notify: 'none' } }]);
    const prop = out.properties.find((x) => x.id === f.sorumlu)!;
    expect(prop.config).toMatchObject({ limit: 1, notify: 'none', row_access: 'edit' });
    expect(await schemaVersion(f.db)).toBe(v0 + 1);
    expect(await grants(f.db)).toBe(3);
    // Writing the same level again changes nothing, so edit may too.
    await ops(ed, f.db, [{ op: 'update', id: f.sorumlu, config: { row_access: 'edit' } }]);
  });

  it('deleting or retyping the property needs only edit, and every grant is gone (P5b-R3)', async () => {
    const f = await fixture('edit');
    expect(await grants(f.db)).toBe(3);
    await ops(ed, f.db, [{ op: 'delete', id: f.sorumlu }]);
    expect(await grants(f.db)).toBe(0);
    expect(await specOf(f.db)).toBeNull();

    const g = await fixture('full');
    expect(await grants(g.db)).toBe(3);
    await ops(ed, g.db, [{ op: 'change_type', id: g.sorumlu, type: 'rich_text' }]);
    expect(await grants(g.db)).toBe(0);
    expect(await specOf(g.db)).toBeNull();
    // Switching it off without deleting is a change of the level: full.
    const h = await fixture('view');
    expect(await refusal(await patch(ed, h.db, [{ op: 'update', id: h.sorumlu, config: { row_access: null } }]))).toEqual({ status: 403, code: 'forbidden' });
    await ops(owner, h.db, [{ op: 'update', id: h.sorumlu, config: { row_access: null } }]);
    expect(await grants(h.db)).toBe(0);
  });
});

describe('create with row_access needs full on the new database (P5b-R3)', () => {
  const create = (who: Who, parent: unknown) =>
    send('POST', '/api/databases', who, { parent, title: 'Yeni', properties: [{ name: 'Sorumlu', type: 'people', config: { row_access: 'view' } }] });

  it('under a page where the creator has edit: 403; under full: 201 and the spec is stored', async () => {
    const edit = await pageFor([[owner, 'full'], [ed, 'edit']]);
    expect(await refusal(await create(ed, { kind: 'page', id: edit }))).toEqual({ status: 403, code: 'forbidden' });
    const full = await pageFor([[owner, 'full'], [ed, 'full']]);
    const res = await create(ed, { kind: 'page', id: full });
    expect(res.status, await res.clone().text()).toBe(201);
    const id = (await json(res)).page.id as string;
    expect(JSON.parse((await specOf(id))!)).toHaveLength(1);
    // Without row_access `edit` is enough, as before.
    const plain = await send('POST', '/api/databases', ed, { parent: { kind: 'page', id: edit }, title: 'Düz', properties: [{ name: 'Sorumlu', type: 'people' }] });
    expect(plain.status).toBe(201);
  });

  it('under a teamspace: the member needs full there', async () => {
    const team = await createTeamspace(owner, 'Ekip erişimi', 'closed');
    await member(team, ed, 'edit');
    expect(await refusal(await create(ed, { kind: 'teamspace', id: team }))).toEqual({ status: 403, code: 'forbidden' });
    await member(team, ed, 'full');
    expect((await create(ed, { kind: 'teamspace', id: team })).status).toBe(201);
  });

  it('a new database has no rows, so it grants no pair', async () => {
    const full = await pageFor([[owner, 'full']]);
    const res = await create(owner, { kind: 'page', id: full });
    const id = (await json(res)).page.id as string;
    expect(await grants(id)).toBe(0);
  });
});

describe('copies keep row_access and restores apply the version (P5b-R4, R7/F2)', () => {
  it("an edit member's database duplicate keeps row_access and its rows have grants", async () => {
    const f = await fixture('edit');
    const res = await send('POST', `/api/databases/${f.db}/duplicate`, ed, {});
    expect(res.status, await res.clone().text()).toBe(201);
    const copy = (await json(res)).page.id as string;
    expect(copy).not.toBe(f.db);
    const copied = (await json(await send('GET', `/api/databases/${copy}`, owner))).database.schema as Schema;
    expect(copied.properties.find((x) => x.id === f.sorumlu)!.config).toMatchObject({ row_access: 'edit' });
    // Its rows' grants equal the source rows' for the same people (by title).
    const key = async (db: string) =>
      (await e.DB.prepare(`SELECT r.title AS t, g.user_id AS u, g.level AS l FROM row_access g JOIN pages r ON r.id = g.page_id WHERE g.database_id = ?1 ORDER BY r.title, g.user_id`).bind(db).all()).results;
    expect(await key(copy)).toEqual(await key(f.db));
    expect((await key(copy)).length).toBe(3);
  });

  it('the page duplicate of a page holding an inline database does the same', async () => {
    await member(ts, ed, 'edit');
    const parent = await pageFor([[owner, 'full'], [ed, 'edit']]);
    const made1 = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: parent }, title: 'Satır içi', inline: true, properties: props() });
    expect(made1.status, await made1.clone().text()).toBe(201);
    const inline = await json(made1);
    const db = inline.page.id as string;
    const sorumlu = pid(inline.database.schema, 'Sorumlu');
    await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'comment' } }]);
    await rows(owner, db, [{ title: 'S1', values: { [sorumlu]: [n.id] } }, { title: 'S2', values: { [sorumlu]: [p.id] } }]);
    expect(await grants(db)).toBe(2);
    const res = await send('POST', `/api/pages/${parent}/duplicate`, ed, {});
    expect(res.status, await res.clone().text()).toBe(201);
    const copied = (await e.DB.prepare(`SELECT d.page_id AS id, d.row_access_spec AS spec FROM databases d JOIN pages q ON q.id = d.page_id WHERE d.page_id <> ?1 AND q.title = 'Satır içi' AND d.row_access_spec IS NOT NULL`).bind(db).all<{ id: string; spec: string }>()).results;
    expect(copied.length).toBeGreaterThanOrEqual(1);
    const copy = copied[0]!.id;
    expect(JSON.parse(copied[0]!.spec)).toEqual([[sorumlu, 'comment']]);
    expect(await grants(copy)).toBe(2);
  });

  const versionOf = async (db: string) => {
    await snapshotNow();
    const list = (await json(await send('GET', `/api/pages/${db}/history`, owner))).versions as { id: string }[];
    return list[0]!.id;
  };
  const restore = (who: Who, db: string, vid: string) => send('POST', `/api/pages/${db}/history/${vid}/restore`, who, {});

  it("an edit member's restore keeps the current row_access; a full member's applies the version's (P5b-R41)", async () => {
    // A version without row_access: an edit member's restore keeps the grants (R3: only full changes the level).
    const f = await fixture();
    expect((await send('PATCH', `/api/pages/${f.a}/properties`, owner, { values: { [f.sorumlu]: [n.id] } })).status).toBe(200);
    const withNone = await versionOf(f.db);
    await ops(owner, f.db, [{ op: 'update', id: f.sorumlu, config: { row_access: 'view' } }]);
    expect(await grants(f.db)).toBe(3);
    // B changes after the version: the restore brings its old value back.
    expect((await send('PATCH', `/api/pages/${f.b}/properties`, owner, { values: { [f.sorumlu]: [n.id] } })).status).toBe(200);
    expect(await grants(f.db)).toBe(2);
    const res = await restore(ed, f.db, withNone);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await grants(f.db)).toBe(3);
    expect(JSON.parse((await specOf(f.db))!)).toEqual([[f.sorumlu, 'view']]);
    // The rest of the version applies: A's value is back to what the version held.
    const valueOf = async (row: string) => JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?1').bind(row).first<string>('props'))!)[f.sorumlu];
    expect(await valueOf(f.b)).toEqual([p.id, n.id]);

    // A version with 'view' while row access is off: the edit member's restore leaves it off.
    expect((await send('PATCH', `/api/pages/${f.b}/properties`, owner, { values: { [f.sorumlu]: [p.id] } })).status).toBe(200);
    const withView = await versionOf(f.db);
    await ops(owner, f.db, [{ op: 'update', id: f.sorumlu, config: { row_access: null } }]);
    expect(await grants(f.db)).toBe(0);
    const back = await restore(ed, f.db, withView);
    expect(back.status, await back.clone().text()).toBe(200);
    expect(await grants(f.db)).toBe(0);
    expect(await specOf(f.db)).toBeNull();

    // A version with 'full' over a current 'view': the edit member's restore does not raise it.
    await ops(owner, f.db, [{ op: 'update', id: f.sorumlu, config: { row_access: 'full' } }]);
    const withFull = await versionOf(f.db);
    await ops(owner, f.db, [{ op: 'update', id: f.sorumlu, config: { row_access: 'view' } }]);
    expect((await restore(ed, f.db, withFull)).status).toBe(200);
    expect(JSON.parse((await specOf(f.db))!)).toEqual([[f.sorumlu, 'view']]);
    const levels = async () => (await e.DB.prepare('SELECT DISTINCT level FROM row_access WHERE database_id = ?1').bind(f.db).all<{ level: string }>()).results.map((r) => r.level);
    expect(await levels()).toEqual(['view']);

    // The owner (full) restores the version's setting: 'full' again.
    const mine = await restore(owner, f.db, withFull);
    expect(mine.status, await mine.clone().text()).toBe(200);
    expect(JSON.parse((await specOf(f.db))!)).toEqual([[f.sorumlu, 'full']]);
    expect(await levels()).toEqual(['full']);
  });
});

describe('rowAccessSpec agrees with the stored row_access_spec', () => {
  it('none, one and two people properties', async () => {
    const none = await newDb(owner, 'Hiçbiri', props());
    expect(await specOf(none.id)).toBeNull();
    expect(rowAccessSpec(none.schema)).toBeNull();

    const one = await newDb(owner, 'Biri', props());
    const s1 = await ops(owner, one.id, [{ op: 'update', id: pid(one.schema, 'Sorumlu'), config: { row_access: 'edit_content' } }]);
    expect(JSON.parse((await specOf(one.id))!)).toEqual(rowAccessSpec(s1));

    const two = await newDb(owner, 'İkisi', props());
    await ops(owner, two.id, [{ op: 'add', property: { name: 'Gözden geçiren', type: 'people', config: { row_access: 'view' } } }]);
    const s2 = await ops(owner, two.id, [{ op: 'update', id: pid(two.schema, 'Sorumlu'), config: { row_access: 'full' } }]);
    expect(JSON.stringify(rowAccessSpec(s2))).toBe(await specOf(two.id));
    expect(rowAccessSpec(s2)).toHaveLength(2);
  });
});

// --- the grant cap: every path that can make many grants at once --------------------------------------------------

/** `count` extra accounts (raw SQL), so one write can list more people than the cap allows. */
async function accounts(count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, () => crypto.randomUUID());
  await e.DB.prepare(
    `INSERT INTO users (id, email, name, role, status, created_at) SELECT j.value, j.value || '@kalabalik.test', 'Kalabalık', 'member', 'active', ?2 FROM json_each(?1) j`,
  ).bind(JSON.stringify(ids), Date.now()).run();
  return ids;
}

/**
 * A database whose rows list `pairs` (row, person) pairs in Sorumlu (raw-SQL seeded, no row_access
 * yet): 1,000 rows listing the same 5 accounts plus rows with one each. Answers its ids.
 */
async function seeded(pairs: number, title = 'Çok satırlı', perRow = 5) {
  const everyone = [owner, ed, n, p];
  const extra = await newUser(owner, `ek-${made}-${pairs}@erisim.test`, 'member');
  const crowd = perRow > 5 ? await accounts(perRow - 5) : [];
  const five = [...everyone, extra].map((u) => u.id).concat(crowd);
  const { id: db, schema, parent } = await newDb(owner, title, props(), [[ed, 'edit']]);
  const sorumlu = pid(schema, 'Sorumlu');
  const full = Math.floor(pairs / perRow);
  const rest = pairs - full * perRow;
  const ids: { id: string; who: string[] }[] = [];
  for (let i = 0; i < full; i++) ids.push({ id: crypto.randomUUID(), who: five });
  if (rest > 0) ids.push({ id: crypto.randomUUID(), who: five.slice(0, rest) });
  const acl = (await e.DB.prepare('SELECT acl_id, space_kind, space_id FROM pages WHERE id = ?1').bind(db).first<{ acl_id: string; space_kind: string; space_id: string }>())!;
  const now = Date.now();
  for (let i = 0; i < ids.length; i += 300) {
    const chunk = ids.slice(i, i + 300);
    await e.DB.prepare(
      `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, props)
       SELECT j.value ->> '$.id', ?1, 'database', 'row', ?2, ?3, ?4, 'Satır', 'satir', '', j.value ->> '$.pos', ?5, ?6, ?5, ?6, json_object(?7, json(j.value -> '$.who'))
       FROM json_each(?8) j`,
    ).bind(db, acl.space_kind, acl.space_id, acl.acl_id, owner.id, now, sorumlu, JSON.stringify(chunk.map((c, k) => ({ id: c.id, who: c.who, pos: `a${String(i + k).padStart(6, '0')}` })))).run();
  }
  return { db, sorumlu, parent, five };
}

describe('the grant cap on schema ops (R15/F10, R32)', () => {
  it('granting more than ROW_ACCESS_MAX_GRANTS is refused with { steps, max } and writes nothing', async () => {
    expect(ROW_ACCESS_MAX_GRANTS).toBe(2000);
    const f = await seeded(2001);
    const v0 = await schemaVersion(f.db);
    const res = await patch(owner, f.db, [{ op: 'update', id: f.sorumlu, config: { row_access: 'view' } }]);
    expect(await refusal(res)).toEqual({ status: 400, code: 'too_many_steps', params: { steps: 2001, max: 2000 } });
    expect(await schemaVersion(f.db)).toBe(v0);
    expect(await grants(f.db)).toBe(0);
    expect(await specOf(f.db)).toBeNull();
  }, 60_000);

  it('MCP update-database is refused the same way (too_many_steps, nothing written)', async () => {
    const f = await seeded(2001, 'MCP çok');
    const token = await mintToken(owner);
    const r = await mcpCall(token, 'update-database', { id: f.db, changes: [{ change_type: { property: 'Sorumlu', type: 'people', row_access: 'view' } }] });
    expect(r.isError, r.text).toBe(true);
    expect(r.data.error.code).toBe('too_many_steps');
    expect(await grants(f.db)).toBe(0);
    expect(await specOf(f.db)).toBeNull();
  }, 60_000);

  it('exactly the cap is allowed', async () => {
    const f = await seeded(2000, 'Tam sınır');
    await ops(owner, f.db, [{ op: 'update', id: f.sorumlu, config: { row_access: 'view' } }]);
    expect(await grants(f.db)).toBe(2000);
  }, 60_000);

  it('the cap counts the property the ops set, not the people properties that stay off', async () => {
    const f = await seeded(2001, 'İkinci alan');
    const out = await ops(owner, f.db, [{ op: 'add', property: { name: 'Gözden geçiren', type: 'people', config: { row_access: 'view' } } }]);
    // The new property is empty: no pair; the 5,001 in Sorumlu (no row_access) are not counted.
    expect(rowAccessSpec(out)).toHaveLength(1);
    expect(await grants(f.db)).toBe(0);
  }, 60_000);

});

describe('the grant cap on a text property turned into people (convertRows)', () => {
  it('counts the people its conversion makes, which the stored values (text) do not show', async () => {
    const extra = await newUser(owner, 'donusum@erisim.test', 'member');
    const who = [owner, ed, n, p, extra].map((u) => u.id);
    const emails = (await e.DB.prepare('SELECT email FROM users WHERE id IN (SELECT value FROM json_each(?1)) ORDER BY id').bind(JSON.stringify(who)).all<{ email: string }>()).results.map((r) => r.email);
    const { id: db, schema } = await newDb(owner, 'Dönüşecek', props(), [[ed, 'edit']]);
    const not = pid(schema, 'Not');
    const acl = (await e.DB.prepare('SELECT acl_id, space_kind, space_id FROM pages WHERE id = ?1').bind(db).first<{ acl_id: string; space_kind: string; space_id: string }>())!;
    const text = JSON.stringify([{ type: 'text', text: emails.join(', '), styles: {} }]);
    const ids = Array.from({ length: 402 }, (_, i) => ({ id: crypto.randomUUID(), pos: `a${String(i).padStart(6, '0')}` }));
    for (let i = 0; i < ids.length; i += 300) {
      await e.DB.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, props)
         SELECT j.value ->> '$.id', ?1, 'database', 'row', ?2, ?3, ?4, 'Satır', 'satir', '', j.value ->> '$.pos', ?5, ?6, ?5, ?6, json_object(?7, json(?8))
         FROM json_each(?9) j`,
      ).bind(db, acl.space_kind, acl.space_id, acl.acl_id, owner.id, Date.now(), not, text, JSON.stringify(ids.slice(i, i + 300))).run();
    }
    const v0 = await schemaVersion(db);
    const res = await patch(owner, db, [{ op: 'change_type', id: not, type: 'people', config: { row_access: 'view' } }]);
    const out = await refusal(res);
    expect(out).toMatchObject({ status: 400, code: 'too_many_steps', params: { max: 2000 } });
    expect(out.params!.steps).toBe(2010);
    expect(await schemaVersion(db)).toBe(v0);
    expect(await grants(db)).toBe(0);
    // Without row_access the same conversion is fine: no grant, no count.
    const plain = await patch(owner, db, [{ op: 'change_type', id: not, type: 'people' }]);
    expect(plain.status, await plain.clone().text()).toBe(200);
  }, 60_000);
});

describe('the grant cap on every row writer (commit chokepoint)', () => {
  it('createRows (REST, MCP, forms, pages in a database all end here): one call listing more than the cap is refused', async () => {
    const crowd = await accounts(110);
    const f = await fixture('view');
    const by = { id: owner.id, role: owner.role };
    const list = Array.from({ length: 20 }, (_, i) => ({ title: `Kalabalık ${i}`, values: { [f.sorumlu]: crowd } }));
    const before = await grants(f.db);
    const res = await ws().createRows(by as never, f.db, list);
    expect(res).toMatchObject({ ok: false, status: 400, code: 'too_many_steps', params: { steps: 2200, max: 2000 } });
    expect(await grants(f.db)).toBe(before);
    // Under the cap it goes (18 rows × 110 = 1,980).
    const ok = await ws().createRows(by as never, f.db, list.slice(0, 18));
    expect(ok.ok).toBe(true);
    expect(await grants(f.db)).toBe(before + 18 * 110);
  }, 60_000);

  it('importRows (both forms) is refused the same way', async () => {
    const crowd = await accounts(30);
    const f = await fixture('view');
    const by = { id: owner.id, role: owner.role };
    const list = Array.from({ length: 200 }, (_, i) => ({ title: `Aktarılan ${i}`, values: { [f.sorumlu]: crowd.slice(0, 11) } }));
    const res = await ws().importRows(by as never, f.db, list);
    expect(res).toMatchObject({ ok: false, status: 400, code: 'too_many_steps', params: { steps: 2200, max: 2000 } });
    expect((await ws().importRows(by as never, f.db, list.slice(0, 180))).ok).toBe(true);
  }, 60_000);

  it('writeValues: a paste over many rows cannot exceed the cap, each PATCH is one row of at most MAX_LIST people', async () => {
    // One row lists at most 1,000 people (MAX_LIST), so a single PATCH adds at most 1,000 grants < the cap.
    const f = await fixture('view');
    const crowd = await accounts(5);
    const res = await send('PATCH', `/api/pages/${f.a}/properties`, owner, { values: { [f.sorumlu]: crowd } });
    expect(res.status).toBe(200);
  });
});

describe('the grant cap on copies (the hour budget) and restores', () => {
  const setHour = (value: number | null) =>
    runInDurableObject(ws(), (inst: Workspace) => {
      const was = inst.duplicateRowsPerHour;
      if (value !== null) inst.duplicateRowsPerHour = value;
      return was;
    });

  it('a database duplicate counts 2 rows a pair against DUPLICATE_ROWS_PER_HOUR before it runs', async () => {
    const f = await seeded(1600, 'Kopyalanacak', 10);
    // Grants pile up past the cap through ordinary row writes (each write is under it): the spec goes on directly.
    await rawSpec(f.db, f.sorumlu, 'view');
    expect(await grants(f.db)).toBe(1600);
    const was = await setHour(3200);
    try {
      // 2 × 1,600 = 3,200 ≥ 3,200: refused, nothing copied.
      const before = Number(await e.DB.prepare(`SELECT COUNT(*) AS n FROM databases`).first('n'));
      const res = await send('POST', `/api/databases/${f.db}/duplicate`, owner, {});
      expect(res.status).toBe(429);
      expect(await json(res)).toMatchObject({ code: 'duplicate_limited', params: { rows: 3200 } });
      expect(Number(await e.DB.prepare(`SELECT COUNT(*) AS n FROM databases`).first('n'))).toBe(before);
    } finally {
      await setHour(was);
    }
  }, 60_000);

  it('a schema change that grants charges the same hour budget, 2 rows a pair; a level change too (P5b-R42, final review M2)', async () => {
    const f = await fixture();
    // The owner's hour starts empty (earlier tests copied).
    await runInDurableObject(ws(), (inst: Workspace) => (inst as unknown as { ctx: DurableObjectState }).ctx.storage.sql.exec('DELETE FROM duplicate_log'));
    // N on A and B, P on B: switching row access on grants 3 pairs (6 rows).
    const was = await setHour(6);
    try {
      const res = await send('PATCH', `/api/databases/${f.db}/schema`, owner, { ops: [{ op: 'update', id: f.sorumlu, config: { row_access: 'view' } }] });
      expect(res.status).toBe(429);
      expect(await json(res)).toMatchObject({ code: 'duplicate_limited', params: { rows: 6 } });
      expect(await grants(f.db)).toBe(0);
      expect(await specOf(f.db)).toBeNull();
      // With room for it, it goes through and its rows stay in the hour's log.
      await setHour(7);
      await ops(owner, f.db, [{ op: 'update', id: f.sorumlu, config: { row_access: 'view' } }]);
      expect(await grants(f.db)).toBe(3);
      // A level change rewrites every pair: 6 more rows do not fit the hour that holds 6 of 7.
      const level = await send('PATCH', `/api/databases/${f.db}/schema`, owner, { ops: [{ op: 'update', id: f.sorumlu, config: { row_access: 'comment' } }] });
      expect(level.status).toBe(429);
      expect(await json(level)).toMatchObject({ code: 'duplicate_limited' });
      // Switching it off only removes access: never charged.
      await ops(owner, f.db, [{ op: 'update', id: f.sorumlu, config: { row_access: null } }]);
      expect(await grants(f.db)).toBe(0);
    } finally {
      await setHour(was);
    }
  });

  it('a page duplicate of an inline database with grants is counted the same way', async () => {
    const parent = await pageFor([[owner, 'full']]);
    const made1 = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: parent }, title: 'Satır içi çok', inline: true, properties: props() });
    const inline = await json(made1);
    const db = inline.page.id as string;
    const sorumlu = pid(inline.database.schema, 'Sorumlu');
    await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'view' } }]);
    await rows(owner, db, [{ title: 'S1', values: { [sorumlu]: [n.id, p.id] } }, { title: 'S2', values: { [sorumlu]: [n.id] } }]);
    expect(await grants(db)).toBe(3);
    const was = await setHour(6);
    try {
      const res = await send('POST', `/api/pages/${parent}/duplicate`, owner, {});
      expect(res.status).toBe(429);
      expect(await json(res)).toMatchObject({ code: 'duplicate_limited' });
    } finally {
      await setHour(was);
    }
    expect((await send('POST', `/api/pages/${parent}/duplicate`, owner, {})).status).toBe(201);
  });

  it('a restore that would apply a spec past the cap is refused like the schema op', async () => {
    const f = await seeded(2010, 'Geri yüklenecek');
    await rawSpec(f.db, f.sorumlu, 'view');
    expect(await grants(f.db)).toBe(2010);
    // A version of the state with the spec (a value write schedules it), then the spec goes away.
    const rowId = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ?1 AND kind = 'row' LIMIT 1`).bind(f.db).first<string>('id'))!;
    expect((await send('PATCH', `/api/pages/${rowId}/properties`, owner, { values: { [f.sorumlu]: [owner.id] } })).status).toBe(200);
    await snapshotNow();
    const withSpec = ((await json(await send('GET', `/api/pages/${f.db}/history`, owner))).versions as { id: string }[])[0]!.id;
    await rawSpec(f.db, f.sorumlu, null);
    expect(await grants(f.db)).toBe(0);
    const res = await send('POST', `/api/pages/${f.db}/history/${withSpec}/restore`, owner, {});
    const out = await refusal(res);
    expect(out).toMatchObject({ status: 400, code: 'too_many_steps', params: { max: 2000 } });
    expect(out.params!.steps).toBeGreaterThan(2000);
    expect(await grants(f.db)).toBe(0);
  }, 60_000);
});

describe('the grant cap on template uses, row duplicates and moves out of a template', () => {
  const setHour = (value: number | null) =>
    runInDurableObject(ws(), (inst: Workspace) => {
      const was = inst.duplicateRowsPerHour;
      if (value !== null) inst.duplicateRowsPerHour = value;
      return was;
    });
  /** An inline database (granting `view` through Sorumlu, rows N+P and N) under `parent`; its grants as the rows are placed. */
  async function inline(parent: string, title: string) {
    const res = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: parent }, title, inline: true, properties: props(), subpage_block: false });
    expect(res.status, await res.clone().text()).toBe(201);
    const out = await json(res);
    const db = out.page.id as string;
    const sorumlu = pid(out.database.schema, 'Sorumlu');
    await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'view' } }]);
    await rows(owner, db, [{ title: 'İç 1', values: { [sorumlu]: [n.id, p.id] } }, { title: 'İç 2', values: { [sorumlu]: [n.id] } }]);
    return { db, sorumlu };
  }
  const template = async (db: string) => {
    const res = await send('POST', `/api/databases/${db}/templates`, owner, { title: 'Şablon' });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await json(res)).template.id as string;
  };

  it("a template's inline database with grants counts against the hour when a row is made from it, and its rows grant at the copy", async () => {
    const { id: db } = await newDb(owner, 'Şablonlu', props(), [[ed, 'edit']]);
    const tpl = await template(db);
    const inner = await inline(tpl, 'Şablon tablosu');
    // Template content grants nobody.
    expect(await grants(inner.db)).toBe(0);
    const use = () => send('POST', `/api/databases/${db}/rows/from-template`, owner, { template: tpl, tz: 'Europe/Istanbul' });
    const was = await setHour(6); // 2 rows × 3 pairs = 6: no room
    try {
      const res = await use();
      expect(res.status).toBe(429);
      expect(await json(res)).toMatchObject({ code: 'duplicate_limited' });
    } finally {
      await setHour(was);
    }
    const res = await use();
    expect(res.status, await res.clone().text()).toBe(201);
    const copy = (await e.DB.prepare(`SELECT d.page_id AS id FROM databases d WHERE d.row_access_spec IS NOT NULL AND d.page_id <> ?1 AND d.page_id IN (SELECT id FROM pages WHERE under_template = 0 AND title = 'Şablon tablosu')`).bind(inner.db).first<string>('id'))!;
    expect(await grants(copy)).toBe(3);
  });

  it('applying a template to an empty row counts the same pairs', async () => {
    const { id: db } = await newDb(owner, 'Şablon uygula', props(), [[ed, 'edit']]);
    const tpl = await template(db);
    await inline(tpl, 'Uygulanacak tablo');
    const [empty] = await rows(owner, db, [{ title: '' }]);
    const was = await setHour(6);
    try {
      const res = await send('POST', `/api/pages/${empty.id}/apply-template`, owner, { template: tpl, tz: 'Europe/Istanbul' });
      expect(res.status).toBe(429);
      expect(await json(res)).toMatchObject({ code: 'duplicate_limited' });
    } finally {
      await setHour(was);
    }
    const res = await send('POST', `/api/pages/${empty.id}/apply-template`, owner, { template: tpl, tz: 'Europe/Istanbul' });
    expect(res.status, await res.clone().text()).toBe(200);
  });

  it('a row duplicate whose sub-pages hold an inline database with grants counts them too', async () => {
    const { id: db } = await newDb(owner, 'Satır kopyası', props(), [[ed, 'edit']]);
    const [row] = await rows(owner, db, [{ title: 'Asıl' }]);
    const inner = await inline(row.id, 'Alt tablo');
    expect(await grants(inner.db)).toBe(3);
    const was = await setHour(6);
    try {
      const res = await send('POST', `/api/databases/${db}/rows/${row.id}/duplicate`, owner, {});
      expect(res.status).toBe(429);
      expect(await json(res)).toMatchObject({ code: 'duplicate_limited' });
    } finally {
      await setHour(was);
    }
    expect((await send('POST', `/api/databases/${db}/rows/${row.id}/duplicate`, owner, {})).status).toBe(201);
  });

  it('a row duplicate with sub-items is a commit like any row write: the copies\' people are counted against the cap', async () => {
    const f = await fixture('view');
    const crowd = await accounts(110);
    const by = { id: owner.id, role: owner.role } as never;
    const withSub = await ops(owner, f.db, [{ op: 'sub_items', on: true }]);
    const parentProp = pid(withSub, 'Üst öğe');
    const root = await ws().createRows(by, f.db, [{ title: 'Kök', values: { [f.sorumlu]: crowd } }]);
    expect(root.ok).toBe(true);
    const rootId = (JSON.parse((root as { value: string }).value).rows[0] as { id: string }).id;
    // 18 sub-items of 110 people each (1,980 pairs, under the cap as one write).
    const kids = Array.from({ length: 18 }, (_, i) => ({ title: `Alt ${i}`, values: { [f.sorumlu]: crowd, [parentProp]: [rootId] } }));
    expect((await ws().createRows(by, f.db, kids)).ok).toBe(true);
    const before = await grants(f.db);
    // The duplicate writes the root and its 18 sub-items at once: 19 × 110 = 2,090.
    const res = await send('POST', `/api/databases/${f.db}/rows/${rootId}/duplicate`, owner, {});
    expect(await refusal(res)).toEqual({ status: 400, code: 'too_many_steps', params: { steps: 2090, max: 2000 } });
    expect(await grants(f.db)).toBe(before);
  }, 60_000);

  /** A page `top` with a template row's sub-page tree holding an inline granting database; the sub-page, and the database. */
  async function inTemplate() {
    const { id: db } = await newDb(owner, 'Taşınan şablon', props(), [[ed, 'edit']]);
    const tpl = await template(db);
    const sub = await send('POST', '/api/pages', owner, { parent: { kind: 'page', id: tpl }, title: 'Alt sayfa', subpage_block: false });
    expect(sub.status, await sub.clone().text()).toBe(201);
    const subId = (await json(sub)).page.id as string;
    const inner = await inline(subId, 'Taşınacak tablo');
    return { db, tpl, sub: subId, inner };
  }

  it('moving a page out of a template tree grants the pairs of its inline databases: counted first, refused past the cap', async () => {
    const t = await inTemplate();
    expect(await grants(t.inner.db)).toBe(0); // template content
    const stuck = await e.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?1 AND under_template = 1`).bind(t.inner.db).first<number>('n');
    expect(stuck).toBe(2);
    // Make the rows of the inline database list 2,010 pairs (every row under the template: still no grant).
    const crowd = await accounts(5);
    const who = [owner.id, ed.id, n.id, p.id, ...crowd];
    const acl = (await e.DB.prepare('SELECT acl_id, space_kind, space_id FROM pages WHERE id = ?1').bind(t.inner.db).first<{ acl_id: string; space_kind: string; space_id: string }>())!;
    const ids = Array.from({ length: 402 }, (_, i) => ({ id: crypto.randomUUID(), pos: `b${String(i).padStart(6, '0')}` }));
    for (let i = 0; i < ids.length; i += 300) {
      await e.DB.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, props, under_template)
         SELECT j.value ->> '$.id', ?1, 'database', 'row', ?2, ?3, ?4, 'Satır', 'satir', '', j.value ->> '$.pos', ?5, ?6, ?5, ?6, json_object(?7, json(?8)), 1
         FROM json_each(?9) j`,
      ).bind(t.inner.db, acl.space_kind, acl.space_id, acl.acl_id, owner.id, Date.now(), t.inner.sorumlu, JSON.stringify(who.slice(0, 5)), JSON.stringify(ids.slice(i, i + 300))).run();
    }
    expect(await grants(t.inner.db)).toBe(0);
    const away = await pageFor([[owner, 'full'], [ed, 'edit']], 'Taşıma hedefi');
    const v0 = await e.DB.prepare('SELECT parent_id FROM pages WHERE id = ?1').bind(t.sub).first<string>('parent_id');
    const res = await send('POST', `/api/pages/${t.sub}/move`, owner, { parent: { kind: 'page', id: away } });
    const out = await refusal(res);
    expect(out).toMatchObject({ status: 400, code: 'too_many_steps', params: { max: 2000 } });
    expect(out.params!.steps).toBe(2010 + 3);
    // Nothing moved, nothing granted.
    expect(await e.DB.prepare('SELECT parent_id FROM pages WHERE id = ?1').bind(t.sub).first('parent_id')).toBe(v0);
    expect(await grants(t.inner.db)).toBe(0);
  }, 60_000);

  it('a move out of a template under the cap goes through, and the rows start to grant', async () => {
    const t = await inTemplate();
    expect(await grants(t.inner.db)).toBe(0);
    const away = await pageFor([[owner, 'full'], [ed, 'edit']], 'Taşıma hedefi küçük');
    const res = await send('POST', `/api/pages/${t.sub}/move`, owner, { parent: { kind: 'page', id: away } });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await grants(t.inner.db)).toBe(3);
  });
});

describe('copies are hard-capped at ROW_ACCESS_MAX_GRANTS pairs (P5b-R39), before any write and before the hour budget', () => {
  const setHour = (value: number | null) =>
    runInDurableObject(ws(), (inst: Workspace) => {
      const was = inst.duplicateRowsPerHour;
      if (value !== null) inst.duplicateRowsPerHour = value;
      return was;
    });
  const CAP = ROW_ACCESS_MAX_GRANTS;
  /** Raw rows in `db` listing `pairs` pairs (100 accounts a row), `ut` = template content; then the spec goes on directly. */
  async function fill(db: string, sorumlu: string, pairs: number, ut = 0, per = 100) {
    // 100 people a row keeps the rows under the duplicate's page limit (700), 200 under a template's (50).
    const crowd = await accounts(per);
    const ids: { id: string; who: string[]; pos: string }[] = [];
    for (let i = 0; i < Math.floor(pairs / per); i++) ids.push({ id: crypto.randomUUID(), who: crowd, pos: `c${String(i).padStart(6, '0')}` });
    if (pairs % per) ids.push({ id: crypto.randomUUID(), who: crowd.slice(0, pairs % per), pos: 'c999999' });
    const acl = (await e.DB.prepare('SELECT acl_id, space_kind, space_id FROM pages WHERE id = ?1').bind(db).first<{ acl_id: string; space_kind: string; space_id: string }>())!;
    for (let i = 0; i < ids.length; i += 300) {
      await e.DB.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, props, under_template)
         SELECT j.value ->> '$.id', ?1, 'database', 'row', ?2, ?3, ?4, 'Satır', 'satir', '', j.value ->> '$.pos', ?5, ?6, ?5, ?6, json_object(?7, json(j.value -> '$.who')), ?8
         FROM json_each(?9) j`,
      ).bind(db, acl.space_kind, acl.space_id, acl.acl_id, owner.id, Date.now(), sorumlu, ut, JSON.stringify(ids.slice(i, i + 300))).run();
    }
    await rawSpec(db, sorumlu, 'view');
  }
  /** An inline database under `parent` holding `pairs` grant pairs. */
  async function inlineWith(parent: string, pairs: number, ut = 0, per = 100) {
    const res = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: parent }, title: 'Kapaklı', inline: true, properties: props(), subpage_block: false });
    expect(res.status, await res.clone().text()).toBe(201);
    const out = await json(res);
    const db = out.page.id as string;
    await fill(db, pid(out.database.schema, 'Sorumlu'), pairs, ut, per);
    return db;
  }
  const template = async (db: string) => {
    const res = await send('POST', `/api/databases/${db}/templates`, owner, { title: 'Şablon' });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await json(res)).template.id as string;
  };
  /** Runs `act` with an hour that has room for `pairs` (exactly the cap) or only 2 x the cap (the budget alone would refuse; an over-cap copy must still say too_many_steps). */
  async function at(pairs: number, act: () => Promise<Response>) {
    // The hour starts empty: the copies of the tests before wrote their grants into it.
    await runInDurableObject(ws(), (_i: Workspace, state) => void state.storage.sql.exec('DELETE FROM duplicate_log'));
    const was = await setHour(pairs <= CAP ? 1_000_000 : 2 * CAP);
    try {
      return await act();
    } finally {
      await setHour(was);
    }
  }
  const over = async (res: Response, pairs: number) => expect(await refusal(res)).toEqual({ status: 400, code: 'too_many_steps', params: { steps: pairs, max: CAP } });
  const count = async (sql: string) => Number(await e.DB.prepare(sql).first('n'));

  for (const pairs of [CAP, CAP + 1]) {
    const word = pairs > CAP ? 'refused' : 'allowed';
    it(`database duplicate at ${pairs} pairs: ${word}`, async () => {
      const f = await seeded(pairs, 'Kapak db', 100);
      await rawSpec(f.db, f.sorumlu, 'view');
      const before = await count('SELECT COUNT(*) AS n FROM databases');
      const res = await at(pairs, () => send('POST', `/api/databases/${f.db}/duplicate`, owner, {}));
      if (pairs > CAP) {
        await over(res, pairs);
        expect(await count('SELECT COUNT(*) AS n FROM databases')).toBe(before);
      } else {
        expect(res.status, await res.clone().text()).toBe(201);
      }
    }, 120_000);

    it(`page duplicate of an inline database at ${pairs} pairs: ${word}`, async () => {
      const parent = await pageFor([[owner, 'full']]);
      await inlineWith(parent, pairs);
      const before = await count('SELECT COUNT(*) AS n FROM databases');
      const res = await at(pairs, () => send('POST', `/api/pages/${parent}/duplicate`, owner, {}));
      if (pairs > CAP) {
        await over(res, pairs);
        expect(await count('SELECT COUNT(*) AS n FROM databases')).toBe(before);
      } else {
        expect(res.status, await res.clone().text()).toBe(201);
      }
    }, 120_000);

    it(`row duplicate with an inline database at ${pairs} pairs: ${word}`, async () => {
      const { id: db } = await newDb(owner, 'Kapak satır', props(), [[ed, 'edit']]);
      const [row] = await rows(owner, db, [{ title: 'Asıl' }]);
      await inlineWith(row.id, pairs);
      const before = await count('SELECT COUNT(*) AS n FROM databases');
      const res = await at(pairs, () => send('POST', `/api/databases/${db}/rows/${row.id}/duplicate`, owner, {}));
      if (pairs > CAP) {
        await over(res, pairs);
        expect(await count('SELECT COUNT(*) AS n FROM databases')).toBe(before);
      } else {
        expect(res.status, await res.clone().text()).toBe(201);
      }
    }, 120_000);

    it(`from-template at ${pairs} pairs: ${word}`, async () => {
      const { id: db } = await newDb(owner, 'Kapak şablon', props(), [[ed, 'edit']]);
      const tpl = await template(db);
      await inlineWith(tpl, pairs, 1, 200);
      const before = await count('SELECT COUNT(*) AS n FROM databases');
      const res = await at(pairs, () => send('POST', `/api/databases/${db}/rows/from-template`, owner, { template: tpl, tz: 'Europe/Istanbul' }));
      if (pairs > CAP) {
        await over(res, pairs);
        expect(await count('SELECT COUNT(*) AS n FROM databases')).toBe(before);
      } else {
        expect(res.status, await res.clone().text()).toBe(201);
      }
    }, 120_000);

    it(`apply-template at ${pairs} pairs: ${word}`, async () => {
      const { id: db } = await newDb(owner, 'Kapak uygula', props(), [[ed, 'edit']]);
      const tpl = await template(db);
      await inlineWith(tpl, pairs, 1, 200);
      const [empty] = await rows(owner, db, [{ title: '' }]);
      const before = await count('SELECT COUNT(*) AS n FROM databases');
      const res = await at(pairs, () => send('POST', `/api/pages/${empty.id}/apply-template`, owner, { template: tpl, tz: 'Europe/Istanbul' }));
      if (pairs > CAP) {
        await over(res, pairs);
        expect(await count('SELECT COUNT(*) AS n FROM databases')).toBe(before);
      } else {
        expect(res.status, await res.clone().text()).toBe(200);
      }
    }, 120_000);
  }

  // The row's own copied people and its inline databases' pairs are one count (each alone is under the cap).
  for (const inner of [CAP - 100, CAP - 99]) {
    const total = inner + 100;
    it(`a row duplicate sums its row values (100) and inline databases (${inner}) to ${total}: ${total > CAP ? 'refused' : 'allowed'}`, async () => {
      const f = await fixture('view');
      const crowd = await accounts(100);
      const by = { id: owner.id, role: owner.role } as never;
      const made1 = await ws().createRows(by, f.db, [{ title: 'Kök', values: { [f.sorumlu]: crowd } }]);
      expect(made1.ok).toBe(true);
      const rootId = (JSON.parse((made1 as { value: string }).value).rows[0] as { id: string }).id;
      await inlineWith(rootId, inner);
      const before = await grants(f.db);
      const res = await at(total, () => send('POST', `/api/databases/${f.db}/rows/${rootId}/duplicate`, owner, {}));
      if (total > CAP) {
        await over(res, total);
        expect(await grants(f.db)).toBe(before);
      } else {
        expect(res.status, await res.clone().text()).toBe(201);
      }
    }, 120_000);
  }
});
