import { env, runInDurableObject } from 'cloudflare:test';
import type { Schema } from '@ernation/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { dbHelpers, json, ops, pid, refusal, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, newUser, send, type Who } from './helpers';

// Form views (Plan 5 Task 8, F11): POST /api/databases/:id/forms/:viewId/responses creates one row
// from a form's answers through the Workspace DO's row path. Anyone with `view` on the database may
// answer (spec §7, as Notion's internal forms); below `edit_content` an answer picks existing
// options only; people answers follow P4-R65/66; 20 a minute and 200 an hour per person.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
/** A guest: may list only the people on the grants of pages they can see (dan is not one). */
let misafir: Who;
let dan: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@form.test');
  ali = await newUser(owner, 'ali@form.test', 'member');
  bea = await newUser(owner, 'bea@form.test', 'member');
  can = await newUser(owner, 'can@form.test', 'member');
  misafir = await newUser(owner, 'misafir@form.test', 'guest');
  dan = await newUser(owner, 'dan@form.test', 'member');
  ts = await createTeamspace(owner, 'Form alanı', 'closed');
});

const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
// Every test starts with no submissions counted against anyone.
beforeEach(() => runInDurableObject(ws(), (_inst: Workspace, state) => void state.storage.sql.exec('DELETE FROM form_log')));

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

const submit = (who: Who, db: string, view: string, answers: unknown) => send('POST', `/api/databases/${db}/forms/${view}/responses`, who, { answers });
const text = (s: string) => [{ type: 'text', text: s, styles: {} }];
const optionsOf = (s: Schema, name: string) => (s.properties.find((p) => p.name === name) as { config: { options: { id: string; name: string }[] } }).config.options;
const rowsOf = async (db: string) =>
  (await e.DB.prepare(`SELECT id, title, props, created_by FROM pages WHERE parent_id = ? AND kind = 'row' ORDER BY created_at`).bind(db).all<{ id: string; title: string; props: string; created_by: string }>()).results;
const schemaOf = async (db: string) => JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema'))!) as Schema;

/**
 * "Talep" by ali: Durum (status, with Engelli), Neden? (text), Etiket (select), Sorumlu (people)
 * and Proje (a relation to "Projeler"), shared with bea (view), can (edit_content) and the guest
 * (view); a form view asking every one of them, Durum required and Neden? shown when Durum is
 * Engelli; and a table view.
 */
async function talep() {
  const projeler = await newDb(ali, 'Projeler');
  const [proje] = await rows(ali, projeler.id, [{ title: 'Web sitesi' }]);
  const { id: db } = await newDb(ali, 'Talep', [
    { name: 'Durum', type: 'status' },
    { name: 'Neden?', type: 'rich_text' },
    { name: 'Etiket', type: 'select', config: { options: [{ name: 'Kırmızı', color: 'red' }] } },
    { name: 'Sorumlu', type: 'people' },
  ], [[bea, 'view'], [can, 'edit_content'], [misafir, 'view']]);
  const schema = await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler.id } } }]);
  const durum = pid(schema, 'Durum');
  const engelli = optionsOf(schema, 'Durum').find((o) => o.name !== 'Başlanmadı' && o.name !== 'Tamamlandı') ?? optionsOf(schema, 'Durum')[1]!;
  const q = (name: string, more: Record<string, unknown> = {}) => ({ property: name === 'title' ? 'title' : pid(schema, name), label: null, description: null, required: false, show_if: null, ...more });
  const res = await send('PATCH', `/api/databases/${db}/views`, ali, {
    ops: [{
      op: 'add',
      view: {
        type: 'form', name: 'Talep formu',
        form: {
          title: 'Talep formu', description: '', submit_label: null, confirmation: null,
          questions: [q('title'), q('Durum', { required: true }), q('Neden?', { required: true, show_if: { property: durum, any_of: [engelli.id] } }), q('Etiket'), q('Sorumlu'), q('Proje')],
        },
      },
    }],
  });
  expect(res.status, await res.clone().text()).toBe(200);
  const views = (await json(res)).views as { id: string; type: string }[];
  return {
    db, schema, projeler: projeler.id, proje: proje.id as string,
    /** Lets `who` see Projeler and its rows. */
    showProjects: (who: Who) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${projeler.parent}`, `u:${who.id}`, 'view').run(),
    form: views.find((v) => v.type === 'form')!.id, table: views.find((v) => v.type === 'table')!.id,
    p: (name: string) => pid(schema, name), engelli: engelli.id,
  };
}

describe('form submissions', () => {
  it('a member with view submits; the row has the answers and created_by = the member', async () => {
    const t = await talep();
    const kirmizi = optionsOf(t.schema, 'Etiket')[0]!.id;
    await t.showProjects(bea);
    const res = await submit(bea, t.db, t.form, { title: 'Yazıcı bozuk', [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('Toner yok'), [t.p('Etiket')]: kirmizi, [t.p('Sorumlu')]: [ali.id], [t.p('Proje')]: [t.proje] });
    expect(res.status, await res.clone().text()).toBe(201);
    const id = (await json(res)).row.id as string;
    const [row] = await rowsOf(t.db);
    expect(row).toMatchObject({ id, title: 'Yazıcı bozuk', created_by: bea.id });
    expect(JSON.parse(row!.props)).toEqual({ [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('Toner yok'), [t.p('Etiket')]: kirmizi, [t.p('Sorumlu')]: [ali.id], [t.p('Proje')]: [t.proje] });
    // The owner sees it in the table like any row.
    const q = await json(await send('POST', `/api/databases/${t.db}/query`, ali, { view_id: t.table }));
    expect(q.rows.map((r: { id: string }) => r.id)).toEqual([id]);
  });

  it('a hidden question\'s answer is dropped; a required one missing → 400 form_required', async () => {
    const t = await talep();
    const res = await submit(bea, t.db, t.form, { title: 'Bir', [t.p('Durum')]: optionsOf(t.schema, 'Durum')[0]!.id, [t.p('Neden?')]: text('gizli soru') });
    expect(res.status).toBe(201);
    expect(JSON.parse((await rowsOf(t.db))[0]!.props)).toEqual({ [t.p('Durum')]: optionsOf(t.schema, 'Durum')[0]!.id });
    expect(await refusal(await submit(bea, t.db, t.form, { title: 'İki' }))).toEqual({ status: 400, code: 'form_required', params: { property: 'Durum' } });
    expect(await refusal(await submit(bea, t.db, t.form, { [t.p('Durum')]: t.engelli }))).toEqual({ status: 400, code: 'form_required', params: { property: 'Neden?' } });
    expect(await refusal(await submit(bea, t.db, t.form, { [t.p('Durum')]: t.engelli, yok: 1 }))).toEqual({ status: 400, code: 'form_unknown_question', params: { property: 'yok' } });
    expect(await rowsOf(t.db)).toHaveLength(1);
  });

  it('a member with view cannot add a select option through a form', async () => {
    const t = await talep();
    const before = await schemaOf(t.db);
    const answers = { [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('x'), [t.p('Etiket')]: { name: 'Sarı' } };
    expect(await refusal(await submit(bea, t.db, t.form, answers))).toEqual({ status: 400, code: 'invalid_property_value', params: { property: 'Etiket' } });
    expect(await schemaOf(t.db)).toEqual(before);
    expect(await rowsOf(t.db)).toEqual([]);
    // With edit_content it creates the option, as a cell would.
    expect((await submit(can, t.db, t.form, answers)).status).toBe(201);
    expect(optionsOf(await schemaOf(t.db), 'Etiket').map((o) => o.name)).toEqual(['Kırmızı', 'Sarı']);
  });

  it('a person the answerer may not list → invalid_property_value; a relation target they cannot see reads as an unknown one', async () => {
    const t = await talep();
    const base = { [t.p('Durum')]: optionsOf(t.schema, 'Durum')[0]!.id };
    // The guest lists only the people on the grants of the pages they see (ali is, dan is not).
    expect(await refusal(await submit(misafir, t.db, t.form, { ...base, [t.p('Sorumlu')]: [dan.id] }))).toEqual({ status: 400, code: 'invalid_property_value', params: { property: 'Sorumlu' } });
    expect((await submit(misafir, t.db, t.form, { ...base, [t.p('Sorumlu')]: [ali.id] })).status).toBe(201);
    // Projeler is ali's alone: its row is hidden from bea, and refused exactly like an id of nothing.
    const hidden = await refusal(await submit(bea, t.db, t.form, { ...base, [t.p('Proje')]: [t.proje] }));
    const unknown = await refusal(await submit(bea, t.db, t.form, { ...base, [t.p('Proje')]: [crypto.randomUUID()] }));
    expect(hidden).toEqual({ status: 404, code: 'relation_target_not_found' });
    expect(unknown).toEqual(hidden);
    expect(await rowsOf(t.db)).toHaveLength(1);
  });

  it('a non-form view → not_a_form; an unknown view → view_not_found', async () => {
    const t = await talep();
    expect(await refusal(await submit(bea, t.db, t.table, { title: 'x' }))).toEqual({ status: 400, code: 'not_a_form' });
    expect(await refusal(await submit(bea, t.db, crypto.randomUUID(), { title: 'x' }))).toEqual({ status: 404, code: 'view_not_found' });
    expect(await refusal(await submit(bea, t.db, t.form, 'yanıt'))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await rowsOf(t.db)).toEqual([]);
  });

  it('the 21st submission in a minute → 429 form_rate_limited with Retry-After', async () => {
    const t = await talep();
    const answers = { [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('x') };
    for (let i = 0; i < 20; i++) expect((await submit(bea, t.db, t.form, { ...answers, title: `Yanıt ${i}` })).status).toBe(201);
    const res = await submit(bea, t.db, t.form, answers);
    expect(res.status).toBe(429);
    expect((await json(res)).code).toBe('form_rate_limited');
    const wait = Number(res.headers.get('retry-after'));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(60);
    expect(await rowsOf(t.db)).toHaveLength(20);
    // Another person still may; refused submissions count for nothing.
    expect((await submit(can, t.db, t.form, answers)).status).toBe(201);
  });

  it('the 201st submission in an hour → 429 form_rate_limited', async () => {
    const t = await talep();
    // 200 submissions spread over the last hour, none in the last minute, each with its rows written.
    await runInDurableObject(ws(), (_inst: Workspace, state) => {
      const now = Date.now();
      for (let i = 0; i < 200; i++) state.storage.sql.exec('INSERT INTO form_log (actor, at, rows) VALUES (?, ?, ?)', bea.id, now - 3_500_000 + i * 17_000, 9);
    });
    const res = await submit(bea, t.db, t.form, { [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('x') });
    expect(res.status).toBe(429);
    expect((await json(res)).code).toBe('form_rate_limited');
    // The oldest leaves the hour ~100 s from now.
    const wait = Number(res.headers.get('retry-after'));
    expect(wait).toBeGreaterThan(90);
    expect(wait).toBeLessThanOrEqual(101);
    expect(await rowsOf(t.db)).toEqual([]);
  });

  it('a trashed database refuses the submission and writes nothing', async () => {
    const t = await talep();
    expect((await send('DELETE', `/api/pages/${t.db}`, ali)).status).toBe(200);
    const version = await e.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(t.db).first<number>('version');
    expect(await refusal(await submit(bea, t.db, t.form, { [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('x') }))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await rowsOf(t.db)).toEqual([]);
    expect(await e.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(t.db).first<number>('version')).toBe(version);
  });

  it('an invisible database → 404, the same as no database', async () => {
    const t = await talep();
    const hidden = await refusal(await submit(dan, t.db, t.form, { title: 'x' }));
    expect(hidden).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await submit(dan, crypto.randomUUID(), t.form, { title: 'x' }))).toEqual(hidden);
    // A view id of a database dan cannot see says nothing about the view either.
    expect(await refusal(await submit(dan, t.db, t.table, { title: 'x' }))).toEqual(hidden);
    expect(await refusal(await submit(dan, t.db, 'not-an-id', { title: 'x' }))).toEqual(hidden);
    expect(await rowsOf(t.db)).toEqual([]);
  });

  it('the response holds only the row id', async () => {
    const t = await talep();
    const res = await submit(bea, t.db, t.form, { title: 'Sadece kimlik', [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('x') });
    expect(res.status).toBe(201);
    const body = await json(res);
    expect(Object.keys(body)).toEqual(['row']);
    expect(Object.keys(body.row)).toEqual(['id']);
    expect(body.row.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('the hourly rows budget (2,500) → 429 even under 200 submissions', async () => {
    const t = await talep();
    const now = Date.now();
    // 50 submissions of the last hour (none in the last minute) that wrote 50 rows each: the budget is spent.
    await runInDurableObject(ws(), (_inst: Workspace, state) => {
      for (let i = 0; i < 50; i++) state.storage.sql.exec('INSERT INTO form_log (actor, at, rows) VALUES (?, ?, ?)', bea.id, now - 3_500_000 + i * 60_000, 50);
    });
    const answers = { [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('x') };
    const res = await submit(bea, t.db, t.form, answers);
    expect(res.status).toBe(429);
    expect((await json(res)).code).toBe('form_rate_limited');
    // The oldest entry's leaving brings the hour under the budget: ~100 s from now.
    const wait = Number(res.headers.get('retry-after'));
    expect(wait).toBeGreaterThan(90);
    expect(wait).toBeLessThanOrEqual(101);
    expect(await rowsOf(t.db)).toEqual([]);
    // One entry fewer: an ordinary submission passes again.
    await runInDurableObject(ws(), (_inst: Workspace, state) => void state.storage.sql.exec('DELETE FROM form_log WHERE at = (SELECT MIN(at) FROM form_log WHERE actor = ?)', bea.id));
    expect((await submit(bea, t.db, t.form, answers)).status).toBe(201);
  });

  it('a two-way relation answer linking more than 25 rows is refused and writes nothing; 25 pass with their mirrors', async () => {
    const t = await talep();
    const kayitlar = await newDb(ali, 'Kayıtlar', [], [[bea, 'view']]);
    const targets = (await rows(ali, kayitlar.id, Array.from({ length: 26 }, (_, i) => ({ title: `Kayıt ${i + 1}` })))).map((r) => r.id as string);
    const schema = await ops(ali, t.db, [{ op: 'add', property: { name: 'Bağlı', type: 'relation', config: { target: kayitlar.id }, two_way: true, partner_name: 'Talepler' } }]);
    const bagli = pid(schema, 'Bağlı');
    const form = await json(await send('GET', `/api/databases/${t.db}`, ali));
    const view = (form.database.views as { id: string; form: { questions: unknown[] } }[]).find((v) => v.id === t.form)!;
    expect((await send('PATCH', `/api/databases/${t.db}/views`, ali, { ops: [{ op: 'update', id: t.form, patch: { form: { ...view.form, questions: [...view.form.questions, { property: bagli, label: null, description: null, required: false, show_if: null }] } } }] })).status).toBe(200);
    const partner = pid(await schemaOf(kayitlar.id), 'Talepler');
    const partnerValues = async () => (await rowsOf(kayitlar.id)).filter((r) => JSON.parse(r.props ?? '{}')[partner]).length;
    const base = { [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('x') };
    const version = await e.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(kayitlar.id).first<number>('version');
    expect(await refusal(await submit(bea, t.db, t.form, { ...base, [bagli]: targets }))).toEqual({ status: 400, code: 'invalid_property_value', params: { property: 'Bağlı' } });
    expect(await rowsOf(t.db)).toEqual([]);
    expect(await partnerValues()).toBe(0);
    expect(await e.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(kayitlar.id).first<number>('version')).toBe(version);
    // 25 pass: each partner row gets the new row; the log holds the rows D1 reported.
    const measured = await runInDurableObject(ws(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const counted = countingDb(real.DB);
      holder.env = { ...real, DB: counted.db };
      try {
        const r = await inst.submitForm({ id: bea.id, role: bea.role }, t.db, t.form, { ...base, [bagli]: targets.slice(0, 25) });
        return { ok: r.ok, written: counted.rowsWritten() };
      } finally {
        holder.env = real;
      }
    });
    expect(measured.ok).toBe(true);
    expect(await partnerValues()).toBe(25);
    const logged = await runInDurableObject(ws(), (_inst: Workspace, state) => state.storage.sql.exec<{ rows: number }>('SELECT rows FROM form_log WHERE actor = ? ORDER BY at DESC LIMIT 1', bea.id).one().rows);
    expect(logged).toBe(measured.written);
    // Recorded in spec §12: 25 partners write ≤ 11 + 25 × 7 rows.
    expect(measured.written).toBeLessThanOrEqual(11 + 25 * 7);
  });

  it('a locked database takes answers but no new option', async () => {
    const t = await talep();
    expect((await send('PATCH', `/api/pages/${t.db}`, ali, { locked: true })).status).toBe(200);
    const before = await schemaOf(t.db);
    const base = { [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('x') };
    // edit_content may add options to an unlocked database, never to a locked one.
    expect(await refusal(await submit(can, t.db, t.form, { ...base, [t.p('Etiket')]: { name: 'Sarı' } }))).toEqual({ status: 409, code: 'page_locked' });
    expect(await schemaOf(t.db)).toEqual(before);
    expect(await rowsOf(t.db)).toEqual([]);
    // Rows come in as in Notion (the lock covers schema and views).
    expect((await submit(bea, t.db, t.form, { ...base, [t.p('Etiket')]: optionsOf(t.schema, 'Etiket')[0]!.id })).status).toBe(201);
    expect(await rowsOf(t.db)).toHaveLength(1);
  });

  it('a guest with view cannot add an option either', async () => {
    const t = await talep();
    const answers = { [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('x'), [t.p('Etiket')]: { name: 'Misafir seçeneği' } };
    expect(await refusal(await submit(misafir, t.db, t.form, answers))).toEqual({ status: 400, code: 'invalid_property_value', params: { property: 'Etiket' } });
    expect(optionsOf(await schemaOf(t.db), 'Etiket').map((o) => o.name)).toEqual(['Kırmızı']);
  });

  it('a rank that drops below edit_content between the read and the write adds no option (the SQL guard)', async () => {
    const t = await talep();
    const answers = { [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('x'), [t.p('Etiket')]: { name: 'Yarış' } };
    const parent = (await e.DB.prepare('SELECT parent_id FROM pages WHERE id = ?').bind(t.db).first<string>('parent_id'))!;
    const out = await runInDurableObject(ws(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      let batches = 0;
      // Just before the write batch (the read is the first), can drops to view.
      const db = new Proxy(real.DB, {
        get(target, prop) {
          if (prop === 'batch') {
            return async (stmts: D1PreparedStatement[]) => {
              if (++batches === 2) await target.prepare(`UPDATE acl_grants SET level = 'view' WHERE acl_id = ? AND principal = ?`).bind(`c:${parent}`, `u:${can.id}`).run();
              return target.batch(stmts);
            };
          }
          const v = Reflect.get(target, prop);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      holder.env = { ...real, DB: db };
      try {
        const r = await inst.submitForm({ id: can.id, role: can.role }, t.db, t.form, answers);
        return { ok: r.ok, batches };
      } finally {
        holder.env = real;
      }
    });
    expect(out.ok).toBe(false);
    expect(out.batches).toBeGreaterThanOrEqual(2);
    expect(optionsOf(await schemaOf(t.db), 'Etiket').map((o) => o.name)).toEqual(['Kırmızı']);
    expect(await rowsOf(t.db)).toEqual([]);
  });

  it('rows read/written per submission (record)', async () => {
    const t = await talep();
    const answers = { title: 'Ölçüm', [t.p('Durum')]: t.engelli, [t.p('Neden?')]: text('x'), [t.p('Sorumlu')]: [ali.id] };
    // Warm: the DO has read the database.
    expect((await submit(bea, t.db, t.form, answers)).status).toBe(201);
    const measured = await runInDurableObject(ws(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const counted = countingDb(real.DB);
      holder.env = { ...real, DB: counted.db };
      try {
        const r = await inst.submitForm({ id: bea.id, role: bea.role }, t.db, t.form, answers);
        return { ok: r.ok, read: counted.rowsRead(), written: counted.rowsWritten(), calls: counted.calls() };
      } finally {
        holder.env = real;
      }
    });
    // Recorded in spec §12 (measured warm: 2 D1 calls, 58 rows read, 11 written): the read batch
    // (access, references, catch-up) and the write batch (the row, its change, the version). Plan 6
    // Task 6: Sorumlu names Ali, who is told (kind `assigned`): the notification row with its index
    // entries (notifications_actor too, fix round 1) and the `inbox_seq` move write 6 rows more; the
    // rank check, the unread check and the hourly budget read more (measured: see FORM_SUBMISSION_ROWS).
    // Plan 6 Task 7: the unread notification's notifications_unread entry (0027) writes one more (18).
    console.log('FORM_SUBMISSION_ROWS', JSON.stringify(measured));
    expect(measured.ok).toBe(true);
    expect(measured.calls).toBe(2);
    expect(measured.written).toBeLessThanOrEqual(18);
    // 0042's relation_refs and Plan 5b's 0036 row_access triggers together (96 measured in CI).
    expect(measured.read).toBeLessThanOrEqual(105);
    // The log holds what D1 reported for it.
    const logged = await runInDurableObject(ws(), (_inst: Workspace, state) => state.storage.sql.exec<{ rows: number }>('SELECT rows FROM form_log WHERE actor = ? ORDER BY at DESC LIMIT 1', bea.id).one().rows);
    expect(logged).toBe(measured.written);
  });
});
