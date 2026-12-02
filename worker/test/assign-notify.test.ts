import { env, evictDurableObject, runInDurableObject } from 'cloudflare:test';
import type { Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { noticeStatements } from '../src/comments/notify';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { dbHelpers, json, pid, refusal, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, mintToken, newUser, send, type Who } from './helpers';
import { ok as mcpOk } from './mcp-helpers';

// Assignment notifications (Plan 6 Task 6, F20, F21, F44): a write that adds people to a people
// property whose `notify` is not 'none' tells them (kind `assigned`, the row and the property, the
// row's title as the snippet) in its own D1 batch, through recipientsSql. createRows, writeValues
// (cells, paste, fill-down, MCP), moveRows and submitForm notify (createFromTemplate: templates.test.ts);
// imports, duplicates, version restores and type changes never do.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let dan: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@atama.test');
  ali = await newUser(owner, 'ali@atama.test', 'member');
  bea = await newUser(owner, 'bea@atama.test', 'member');
  can = await newUser(owner, 'can@atama.test', 'member');
  dan = await newUser(owner, 'dan@atama.test', 'member');
  ts = await createTeamspace(owner, 'Atama alanı', 'closed');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));
type Row = { id: string; title: string; values: Record<string, any> };

/** "Görevler" by Ali with Sorumlu (people) and Durum (status), Bea at edit_content; Can sees nothing. */
async function gorevler(name = 'Görevler') {
  const { id: db, schema } = await newDb(ali, name, [{ name: 'Sorumlu', type: 'people' }, { name: 'Notlar', type: 'rich_text' }], [[bea, 'edit_content'], [dan, 'view']]);
  return { db, schema, s: pid(schema, 'Sorumlu') };
}
const assigned = async (who: Who) =>
  (await e.DB.prepare(`SELECT page_id, actor_id, property_id, snippet FROM notifications WHERE user_id = ?1 AND kind = 'assigned' ORDER BY created_at, page_id`).bind(who.id).all<any>()).results;
/** The assignments `who` got while `fn` ran. */
async function during(who: Who, fn: () => Promise<unknown>) {
  const before = (await assigned(who)).length;
  await fn();
  return (await assigned(who)).slice(before);
}
const patch = async (row: string, values: Record<string, unknown>, who: Who = ali) => {
  const res = await send('PATCH', `/api/pages/${row}/properties`, who, { values });
  expect(res.status, await res.clone().text()).toBe(200);
};
const schemaVersion = async (db: string) => (await json(await send('GET', `/api/databases/${db}`, ali))).database.schema_version as number;
const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));

describe('adding the member to Sorumlu notifies them with kind assigned', () => {
  it('createRows', async () => {
    const { db, s } = await gorevler();
    let made: Row[] = [];
    const got = await during(bea, async () => (made = await rows<Row>(ali, db, [{ title: 'Rapor', values: { [s]: [bea.id] } }])));
    expect(got).toEqual([{ page_id: made[0]!.id, actor_id: ali.id, property_id: s, snippet: 'Rapor' }]);
  });

  it('writeValues: a cell, a paste and a fill-down', async () => {
    const { db, s, schema } = await gorevler();
    const [a, b, c] = await rows<Row>(ali, db, [{ title: 'A' }, { title: 'B' }, { title: 'C' }]);
    // A cell.
    expect(await during(bea, () => patch(a!.id, { [s]: [bea.id] }))).toEqual([{ page_id: a!.id, actor_id: ali.id, property_id: s, snippet: 'A' }]);
    // A paste: several cells of a row in one write (Bea added once).
    expect(await during(bea, () => patch(b!.id, { title: 'B2', [pid(schema, 'Notlar')]: [{ type: 'text', text: 'not', styles: {} }], [s]: [dan.id, bea.id] })))
      .toEqual([{ page_id: b!.id, actor_id: ali.id, property_id: s, snippet: 'B2' }]);
    // A fill-down: the same value written down the rows; a row that had her already adds nothing.
    const filled = await during(bea, async () => {
      for (const r of [a!, b!, c!]) await patch(r.id, { [s]: [bea.id] });
    });
    expect(filled).toEqual([{ page_id: c!.id, actor_id: ali.id, property_id: s, snippet: 'C' }]);
  });

  it('MCP update-page properties', async () => {
    const { db, s } = await gorevler();
    const [row] = await rows<Row>(ali, db, [{ title: 'Yapay zekâ' }]);
    const token = await mintToken(ali);
    expect(await during(bea, () => mcpOk(token, 'update-page', { id: row!.id, properties: { Sorumlu: ['bea@atama.test'] } })))
      .toEqual([{ page_id: row!.id, actor_id: ali.id, property_id: s, snippet: 'Yapay zekâ' }]);
  });

  it('moveRows: a board drag into the member\'s column', async () => {
    const { db, s } = await gorevler();
    const [row] = await rows<Row>(ali, db, [{ title: 'Kart', values: { [s]: [dan.id] } }]);
    const res = await send('POST', `/api/databases/${db}/rows/move`, ali, { moves: [{ id: row!.id, after: null, group: { property: s, from: dan.id, to: bea.id } }] });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await assigned(bea)).filter((n) => n.page_id === row!.id)).toEqual([{ page_id: row!.id, actor_id: ali.id, property_id: s, snippet: 'Kart' }]);
  });

  it('submitForm', async () => {
    const { db, s } = await gorevler();
    const q = (property: string) => ({ property, label: null, description: null, required: false, show_if: null });
    const res = await send('PATCH', `/api/databases/${db}/views`, ali, {
      ops: [{ op: 'add', view: { type: 'form', name: 'Talep', form: { title: 'Talep', description: '', submit_label: null, confirmation: null, questions: [q('title'), q(s)] } } }],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const form = ((await json(res)).views as { id: string; type: string }[]).find((v) => v.type === 'form')!.id;
    const got = await during(bea, async () => {
      const r = await send('POST', `/api/databases/${db}/forms/${form}/responses`, dan, { answers: { title: 'Formdan', [s]: [bea.id] } });
      expect(r.status, await r.clone().text()).toBe(201);
    });
    expect(got).toEqual([{ page_id: expect.any(String), actor_id: dan.id, property_id: s, snippet: 'Formdan' }]);
  });
});

describe('writers that never notify', () => {
  it('importRows, a row duplicate, a version restore and change_type notify nobody', async () => {
    const { db, s, schema } = await gorevler();
    const [row] = await rows<Row>(ali, db, [{ title: 'Asıl', values: { [s]: [bea.id] } }]);
    const notes = pid(schema, 'Notlar');
    const got = await during(bea, async () => {
      // An import (both forms of Task 10 send their rows here).
      const imp = await send('POST', `/api/databases/${db}/rows/import`, ali, { rows: [{ title: 'İçe', values: { [s]: [bea.id] } }] });
      expect(imp.status, await imp.clone().text()).toBe(201);
      // Task 10's other form: CSV cells, a person named by email.
      const cells = await send('POST', `/api/databases/${db}/rows/import`, ali, { columns: ['title', s], cells: [['Hücreden', 'bea@atama.test']] });
      expect(cells.status, await cells.clone().text()).toBe(201);
      const fromCells = await e.DB.prepare(`SELECT props FROM pages WHERE parent_id = ? AND title = 'Hücreden'`).bind(db).first<string>('props');
      expect(JSON.parse(fromCells!)[s]).toEqual([bea.id]);
      // A row duplicate.
      expect((await send('POST', `/api/databases/${db}/rows/${row!.id}/duplicate`, ali, {})).status).toBe(201);
      // A version restore that brings Bea back.
      await runInDurableObject(ws(), async (inst: Workspace, state) => {
        state.storage.sql.exec('UPDATE snapshot_due SET first_at = 0, last_at = 0');
        await inst.alarm();
      });
      const vid = (await json(await send('GET', `/api/pages/${db}/history`, ali))).versions[0].id as string;
      await patch(row!.id, { [s]: [] });
      expect((await send('POST', `/api/pages/${db}/history/${vid}/restore`, ali, {})).status).toBe(200);
      expect(JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(row!.id).first<string>('props'))!)[s]).toEqual([bea.id]);
      // A type change: a text naming Bea becomes the person.
      await patch(row!.id, { [notes]: [{ type: 'text', text: 'bea@atama.test', styles: {} }] });
      const ch = await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: [{ op: 'change_type', id: notes, type: 'people' }] });
      expect(ch.status, await ch.clone().text()).toBe(200);
      expect(JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(row!.id).first<string>('props'))!)[notes]).toEqual([bea.id]);
    });
    expect(got).toEqual([]);
  });
});

describe('who is not told', () => {
  it('notify none: nothing', async () => {
    const { db, s } = await gorevler();
    const res = await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: [{ op: 'update', id: s, config: { notify: 'none' } }] });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await during(bea, () => rows(ali, db, [{ title: 'Sessiz', values: { [s]: [bea.id] } }]))).toEqual([]);
  });

  it('removing a person does not notify', async () => {
    const { db, s } = await gorevler();
    const [row] = await rows<Row>(ali, db, [{ title: 'İkisi', values: { [s]: [bea.id, dan.id] } }]);
    const got = [...(await during(bea, () => patch(row!.id, { [s]: [bea.id] }))), ...(await during(dan, () => patch(row!.id, { [s]: [] })))];
    expect(got).toEqual([]);
  });

  it('the actor assigning themselves gets nothing', async () => {
    const { db, s } = await gorevler();
    expect(await during(ali, () => rows(ali, db, [{ title: 'Kendime', values: { [s]: [ali.id] } }]))).toEqual([]);
  });

  it('a member who cannot see the row gets nothing', async () => {
    const { db, s } = await gorevler();
    expect(await during(can, () => rows(ali, db, [{ title: 'Görmez', values: { [s]: [can.id] } }]))).toEqual([]);
  });

  it('a pending account gets nothing', async () => {
    const { db } = await gorevler();
    const [row] = await rows<Row>(ali, db, [{ title: 'Bekleyen' }]);
    // People a write may name are active (listable): an account pending approval or disabled is
    // never told, whatever names it (recipientsSql, every kind's insert).
    await e.DB.prepare(`UPDATE users SET status = 'pending' WHERE id = ?`).bind(bea.id).run();
    await e.DB.prepare(`UPDATE users SET disabled_at = 1 WHERE id = ?`).bind(dan.id).run();
    try {
      const notice = (who: Who) => ({ user: who.id, page: row!.id, actor: ali.id, snippet: 'Bekleyen' });
      await e.DB.batch(noticeStatements(e.DB, 'assigned', [notice(bea), notice(dan)], Date.now()));
      expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM notifications WHERE page_id = ?').bind(row!.id).first('n')).toBe(0);
    } finally {
      await e.DB.prepare(`UPDATE users SET status = 'active' WHERE id = ?`).bind(bea.id).run();
      await e.DB.prepare(`UPDATE users SET disabled_at = NULL WHERE id = ?`).bind(dan.id).run();
    }
  });
});

describe('repeats and templates (P6-R72)', () => {
  it('toggling a person does not re-notify while the first is unread; once read, adding them again notifies', async () => {
    const { db, s } = await gorevler();
    const [row] = await rows<Row>(ali, db, [{ title: 'Gidip gelen' }]);
    const got = await during(bea, async () => {
      for (let i = 0; i < 3; i++) {
        await patch(row!.id, { [s]: [bea.id] });
        await patch(row!.id, { [s]: [] });
      }
    });
    expect(got).toHaveLength(1);
    await e.DB.prepare('UPDATE notifications SET read_at = 1 WHERE user_id = ?1 AND page_id = ?2').bind(bea.id, row!.id).run();
    expect(await during(bea, () => patch(row!.id, { [s]: [bea.id] }))).toHaveLength(1);
  });

  it('an assignment on template content (a row under a template page) notifies nobody', async () => {
    const { db, s } = await gorevler();
    const [row] = await rows<Row>(ali, db, [{ title: 'Şablonda' }]);
    await e.DB.prepare('UPDATE pages SET under_template = 1 WHERE id IN (?1, ?2)').bind(db, row!.id).run();
    await evictDurableObject(ws());
    expect(await during(bea, () => patch(row!.id, { [s]: [bea.id] }))).toEqual([]);
  });
});

describe('the people notify config (F44)', () => {
  it('the notify config is a schema update: it moves schema_version, a stale if_schema_version → schema_conflict, a missing notify reads as all, MCP fetch shows it', async () => {
    const { db, s } = await gorevler('Bildirimli');
    const sv0 = await schemaVersion(db);
    const update = (notify: string, ifVersion: number) => send('PATCH', `/api/databases/${db}/schema`, ali, { ops: [{ op: 'update', id: s, config: { notify } }], if_schema_version: ifVersion });
    let res = await update('users', sv0);
    expect(res.status, await res.clone().text()).toBe(200);
    const out = await json(res);
    expect(out.schema_version).toBe(sv0 + 1);
    expect(out.schema.properties.find((p: { id: string }) => p.id === s).config).toEqual({ limit: null, notify: 'users' });
    res = await update('none', sv0);
    expect(res.status).toBe(409);
    expect((await json(res)).code).toBe('schema_conflict');
    expect(await refusal(await update('groups', sv0 + 1))).toMatchObject({ status: 400 });
    // 'users' notifies as 'all' does until groups exist.
    expect(await during(bea, () => rows(ali, db, [{ title: 'Kullanıcılar', values: { [s]: [bea.id] } }]))).toHaveLength(1);
    const token = await mintToken(ali);
    const fetched = async () => (await mcpOk(token, 'fetch', { id: db })).properties.find((p: { name: string }) => p.name === 'Sorumlu');
    expect(await fetched()).toMatchObject({ type: 'people', notify: 'users' });
    // A schema stored before notify existed: read as all (and it notifies).
    const stored = JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema'))!) as Schema;
    for (const p of stored.properties) if (p.type === 'people') delete (p.config as { notify?: string }).notify;
    await e.DB.prepare('UPDATE databases SET schema = ?2 WHERE page_id = ?1').bind(db, JSON.stringify(stored)).run();
    // The Workspace DO reads the stored schema again (its cache starts empty).
    await evictDurableObject(ws());
    expect(await fetched()).toMatchObject({ type: 'people', notify: 'all' });
    expect(await during(bea, () => rows(ali, db, [{ title: 'Eski şema', values: { [s]: [bea.id] } }]))).toHaveLength(1);
  });
});
