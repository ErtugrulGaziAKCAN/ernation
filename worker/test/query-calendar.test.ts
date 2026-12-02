import { env, runInDurableObject } from 'cloudflare:test';
import type { Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { connectLive, dbHelpers, json, ops, pid, query as dbQuery, queryRaw, refusal, rows } from './db-helpers';
import { until } from './room-client';
import { bootstrapOwner, countingDb, createTeamspace, newUser, send, type Who } from './helpers';

// The calendar's window queries (Plan 5 Task 13): `range` (a window of at most 62 days, up to 500
// rows in one call, F4) and `no_date` (the view's date property empty), both on the reader's
// masked rows (F5); and the formula result types GET /api/databases/:id gives for formulas that
// read another database, so the browser normalizes a calendar on such a formula as the server does.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@takvim-sorgu.test');
  ali = await newUser(owner, 'ali@takvim-sorgu.test', 'member');
  bea = await newUser(owner, 'bea@takvim-sorgu.test', 'member');
  ts = await createTeamspace(owner, 'Takvim sorgu alanı', 'closed');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

type Answer = { version: number; total: number; rows: { id: string; title: string; values: Record<string, any> }[]; next_cursor: string | null };
const query = (who: Who, db: string, body: Record<string, unknown> = {}) => dbQuery<Answer>(who, db, body);
const titles = (a: Answer) => a.rows.map((r) => r.title).sort();
const date = (start: string, end: string | null = null, tz: string | null = null) => ({ start, end, tz });

async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

/** The Workspace DO's D1 work while `fn` runs (its env's DB swapped for a counting one). */
async function inDo<T>(fn: (inst: Workspace) => Promise<T>) {
  return runInDurableObject(e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace')), async (inst: Workspace) => {
    const holder = inst as unknown as { env: Env };
    const real = holder.env;
    const counted = countingDb(real.DB);
    holder.env = { ...real, DB: counted.db };
    try {
      const value = await fn(inst);
      return { value, read: counted.rowsRead(), calls: counted.calls() };
    } finally {
      holder.env = real;
    }
  });
}

describe('a calendar window', () => {
  it('a calendar window query over 500 rows reads ≤ 30 rows warm and answers in one call', async () => {
    const { id: db, schema } = await newDb(ali, 'Takvim (büyük)', [{ name: 'Tarih', type: 'date' }], [[bea, 'edit_content']]);
    const tarih = pid(schema, 'Tarih');
    // 540 rows over December, 20 a call; a few outside the window.
    const list = Array.from({ length: 540 }, (_, i) => ({ title: `Gün ${i}`, values: { [tarih]: date(`2026-12-${String((i % 31) + 1).padStart(2, '0')}`) } }));
    await rows(ali, db, [...list, { title: 'Ocak', values: { [tarih]: date('2027-02-01') } }]);
    const input = { range: { property: tarih, from: '2026-11-30', to: '2027-01-10' }, page_size: 500, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' };
    const caller = { id: bea.id, role: bea.role };
    await inDo((inst) => inst.query(caller, db, input, { level: 'edit_content' }));
    const warm = await inDo((inst) => inst.query(caller, db, input, { level: 'edit_content' }));
    expect(warm.value.ok).toBe(true);
    const answer = JSON.parse((warm.value as { ok: true; value: string }).value) as Answer;
    // Measured (spec §12): the window's 540 rows are counted, the first 500 answered in one call;
    // 5 rows read in 1 D1 call warm (the session-less DO read: the catch-up and the reader's ranks).
    expect(answer.total).toBe(540);
    expect(answer.rows).toHaveLength(500);
    expect(answer.next_cursor).not.toBeNull();
    expect(warm.read).toBeLessThanOrEqual(30);
    expect(warm.calls).toBeLessThanOrEqual(1);
  });

  // P5-R75 ("as written") replaces the brief's "range follows the viewer's tz for tz-bearing values only".
  it('range reads every date as written, zoned or floating, for every viewer (P5-R75); a created time is the viewer\'s day', async () => {
    const { id: db, schema } = await newDb(ali, 'Takvim (saat dilimi)', [{ name: 'Tarih', type: 'date' }]);
    const tarih = pid(schema, 'Tarih');
    await rows(ali, db, [
      { title: 'UTC', values: { [tarih]: date('2026-11-30T23:30', null, 'UTC') } },
      { title: 'Duvar', values: { [tarih]: date('2026-11-30T23:30') } },
      { title: 'Gün', values: { [tarih]: date('2026-12-01') } },
    ]);
    const window = (day: string, tz: string) => query(ali, db, { range: { property: tarih, from: day, to: day }, tz });
    for (const tz of ['Asia/Tokyo', 'America/Los_Angeles', 'Europe/Istanbul']) {
      expect(titles(await window('2026-12-01', tz))).toEqual(['Gün']);
      expect(titles(await window('2026-11-30', tz))).toEqual(['Duvar', 'UTC']);
    }
    expect(titles(await query(ali, db, { range: { property: tarih, from: '2026-11-30', to: '2026-11-30' } }))).toEqual(['Duvar', 'UTC']);
  });

  it('a calendar window projected to its date and colour carries no other value (review M14)', async () => {
    const { id: db, schema } = await newDb(ali, 'Takvim (uzun metin)', [{ name: 'Tarih', type: 'date' }, { name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'blue' }] } }, { name: 'Not', type: 'rich_text' }]);
    const [tarih, durum, not] = [pid(schema, 'Tarih'), pid(schema, 'Durum'), pid(schema, 'Not')];
    const long = [{ type: 'text', text: 'Uzun açıklama '.repeat(140), styles: {} }];
    await rows(ali, db, Array.from({ length: 40 }, (_, i) => ({ title: `Satır ${i}`, values: { [tarih]: date(`2026-12-${String((i % 28) + 1).padStart(2, '0')}`), [not]: long } })));
    const range = { property: tarih, from: '2026-11-30', to: '2027-01-10' };
    const whole = await (await queryRaw(ali, db, { range, page_size: 500 })).text();
    const projected = await (await queryRaw(ali, db, { range, page_size: 500, properties: [tarih, durum] })).text();
    // Measured (40 rows, 2 KB of text each): 97.7 KB with every value, 17.3 KB with the date and the colour only.
    expect(projected.length).toBeLessThan(whole.length / 5);
    expect(projected).not.toContain('Uzun açıklama');
    expect((JSON.parse(projected) as Answer).rows[0]!.values[tarih]).toBeDefined();
  });

  it('a range query with page_size 501 → invalid_request', async () => {
    const { id: db, schema } = await newDb(ali, 'Takvim (sınır)', [{ name: 'Tarih', type: 'date' }, { name: 'Metin', type: 'rich_text' }]);
    const tarih = pid(schema, 'Tarih');
    const range = { property: tarih, from: '2026-12-01', to: '2026-12-31' };
    expect(await refusal(await queryRaw(ali, db, { range, page_size: 501 }))).toEqual({ status: 400, code: 'invalid_request' });
    expect((await queryRaw(ali, db, { range, page_size: 500 })).status).toBe(200);
    // Without a window a page stays at most 100 rows.
    expect(await refusal(await queryRaw(ali, db, { page_size: 101 }))).toEqual({ status: 400, code: 'invalid_request' });
    // A window on a text property, over 62 days, or malformed; no_date without a calendar view.
    expect(await refusal(await queryRaw(ali, db, { range: { ...range, property: pid(schema, 'Metin') } }))).toEqual({ status: 400, code: 'invalid_range' });
    expect(await refusal(await queryRaw(ali, db, { range: { property: tarih, from: '2026-11-01', to: '2027-01-02' } }))).toEqual({ status: 400, code: 'invalid_range' });
    expect(await refusal(await queryRaw(ali, db, { range: { property: tarih, from: '2026-12-31' } }))).toEqual({ status: 400, code: 'invalid_range' });
    expect(await refusal(await queryRaw(ali, db, { no_date: true }))).toEqual({ status: 400, code: 'invalid_range' });
    expect(await refusal(await queryRaw(ali, db, { no_date: 'yes' }))).toEqual({ status: 400, code: 'invalid_range' });
  });

  it("range and no_date run on the reader's masked rows: a hidden row counts nowhere, a restricted date formula has no date (F5)", async () => {
    const { id: projeler, schema: ps } = await newDb(ali, 'Projeler (takvim)', [{ name: 'Teslim', type: 'date' }], [[bea, 'view']]);
    const teslim = pid(ps, 'Teslim');
    const [acik, gizli] = await rows(ali, projeler, [
      { title: 'Açık proje', values: { [teslim]: date('2026-12-04') } },
      { title: 'Gizli proje', values: { [teslim]: date('2026-12-05') } },
    ]);
    await ownAcl(gizli!.id, [[ali, 'full']]);
    const { id: db, schema } = await newDb(ali, 'Görevler (takvim)', [{ name: 'Tarih', type: 'date' }], [[bea, 'view']]);
    const tarih = pid(schema, 'Tarih');
    const proje = pid(await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]), 'Proje');
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Teslim günü', type: 'formula', config: { expression: 'prop("Proje").first().prop("Teslim")' } } }]);
    const gun = pid(s, 'Teslim günü');
    const made = await rows(ali, db, [
      { title: 'Açık iş', values: { [tarih]: date('2026-12-02'), [proje]: [acik!.id] } },
      { title: 'Gizli projeli iş', values: { [tarih]: date('2026-12-03'), [proje]: [gizli!.id] } },
      { title: 'Tarihsiz iş' },
      { title: 'Gizli iş', values: { [tarih]: date('2026-12-02'), [proje]: [acik!.id] } },
      { title: 'Gizli tarihsiz iş' },
    ]);
    await ownAcl(made[3]!.id, [[ali, 'full']]);
    await ownAcl(made[4]!.id, [[ali, 'full']]);
    const view = (await json(await send('PATCH', `/api/databases/${db}/views`, ali, { ops: [{ op: 'add', view: { type: 'calendar', name: 'Takvim', calendar: { date_property: gun, mode: 'month', show_weekends: true } } }] }))).views.at(-1).id as string;
    const window = { range: { property: gun, from: '2026-11-30', to: '2027-01-10' } };

    // The owner of everything sees both projects' days.
    expect(titles(await query(ali, db, window))).toEqual(['Açık iş', 'Gizli iş', 'Gizli projeli iş']);
    expect(titles(await query(ali, db, { view_id: view, no_date: true }))).toEqual(['Gizli tarihsiz iş', 'Tarihsiz iş']);

    // Bea cannot see the hidden project or the hidden rows: the formula over the hidden project is
    // restricted for her, so that row has no date; the hidden rows are counted nowhere.
    const res = await queryRaw(bea, db, window);
    const text = await res.text();
    for (const secret of ['Gizli iş', 'Gizli tarihsiz iş', made[3]!.id, made[4]!.id, gizli!.id, '2026-12-05']) expect(text).not.toContain(secret);
    const hers = JSON.parse(text) as Answer;
    expect(titles(hers)).toEqual(['Açık iş']);
    expect(hers.total).toBe(1);
    const undated = await query(bea, db, { view_id: view, no_date: true });
    expect(titles(undated)).toEqual(['Gizli projeli iş', 'Tarihsiz iş']);
    expect(undated.total).toBe(2);
    // The text property window stays the same for her: by Tarih, two rows she sees.
    expect(titles(await query(bea, db, { range: { property: tarih, from: '2026-12-01', to: '2026-12-31' } }))).toEqual(['Açık iş', 'Gizli projeli iş']);
  });
});

describe('cross-database formula types (Task 3 M4, Task 7 carry)', () => {
  it('GET /api/databases/:id types the formulas that read another database, so a calendar on one keeps its date property', async () => {
    const { id: projeler, schema: ps } = await newDb(ali, 'Projeler (tip)', [{ name: 'Teslim', type: 'date' }, { name: 'Bütçe', type: 'number' }], [[bea, 'view']]);
    const { id: db } = await newDb(ali, 'Görevler (tip)', [], [[bea, 'view']]);
    const proje = pid(await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]), 'Proje');
    const s = await ops(ali, db, [
      { op: 'add', property: { name: 'Teslim günü', type: 'formula', config: { expression: 'prop("Proje").first().prop("Teslim")' } } },
      { op: 'add', property: { name: 'Bütçe toplamı', type: 'formula', config: { expression: 'prop("Proje").map(current.prop("Bütçe")).sum()' } } },
      { op: 'add', property: { name: 'Yerel', type: 'formula', config: { expression: '1 + 1' } } },
      { op: 'add', property: { name: 'İlk proje', type: 'formula', config: { expression: 'prop("Proje").first()' } } },
    ]);
    void ps;
    const got = (await json(await send('GET', `/api/databases/${db}`, bea))).database as { formula_types?: Record<string, unknown> };
    expect(got.formula_types).toEqual({
      [pid(s, 'Teslim günü')]: 'date',
      [pid(s, 'Bütçe toplamı')]: 'number',
      [pid(s, 'Yerel')]: 'number',
      // A page result names no database: the browser needs only that it is a page.
      [pid(s, 'İlk proje')]: { page: '' },
    });
    expect(JSON.stringify(got.formula_types)).not.toContain(projeler);
  });

  it("a change of a related database's schema tells the readers of a database whose formulas read it to read it again (review M9)", async () => {
    const { id: projeler, schema: ps } = await newDb(ali, 'Projeler (bayat tip)', [{ name: 'Teslim', type: 'date' }]);
    const { id: db } = await newDb(ali, 'Görevler (bayat tip)');
    const proje = pid(await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]), 'Proje');
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Teslim günü', type: 'formula', config: { expression: 'prop("Proje").first().prop("Teslim")' } } }]);
    void proje;
    await query(ali, db, {});
    const live = await connectLive(db, ali);
    try {
      await ops(ali, projeler, [{ op: 'change_type', id: pid(ps, 'Teslim'), type: 'rich_text' }]);
      await until(() => live.messages.some((m) => m.t === 'schema' && m.db === db), 3000, 'a schema notice to the dependant');
      const got = (await json(await send('GET', `/api/databases/${db}`, ali))).database as { formula_types: Record<string, unknown> };
      expect(got.formula_types[pid(s, 'Teslim günü')]).not.toBe('date');
    } finally {
      live.close();
    }
  });

  it('a schema change of a related database that changes no formula type tells the dependant nothing (P5-R79, re-review N5)', async () => {
    const { id: projeler } = await newDb(ali, 'Projeler (aynı tip)', [{ name: 'Teslim', type: 'date' }]);
    const { id: db } = await newDb(ali, 'Görevler (aynı tip)');
    await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]);
    await ops(ali, db, [{ op: 'add', property: { name: 'Teslim günü', type: 'formula', config: { expression: 'prop("Proje").first().prop("Teslim")' } } }]);
    await query(ali, db, {});
    const watch = await connectLive(projeler, ali);
    const live = await connectLive(db, ali);
    try {
      await ops(ali, projeler, [{ op: 'add', property: { name: 'Not', type: 'rich_text' } }]);
      // The related database's own socket hears its schema change; the dependant's hears nothing.
      await until(() => watch.messages.some((m) => m.t === 'schema' && m.db === projeler), 3000, 'the related schema notice');
      await new Promise((r) => setTimeout(r, 300));
      expect(live.messages.filter((m) => m.t === 'schema')).toEqual([]);
    } finally {
      live.close();
      watch.close();
    }
  });

  it('a database without a formula over a relation answers as before (no types, D1 JSON untouched)', async () => {
    const { id: db } = await newDb(ali, 'Görevler (tipsiz)', [{ name: 'Tarih', type: 'date' }]);
    await ops(ali, db, [{ op: 'add', property: { name: 'Yerel', type: 'formula', config: { expression: '1 + 1' } } }]);
    const got = (await json(await send('GET', `/api/databases/${db}`, ali))).database as Record<string, unknown>;
    expect('formula_types' in got).toBe(false);
  });
});
