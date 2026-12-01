import { env, runInDurableObject } from 'cloudflare:test';
import type { Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { FORMULA_CALL_STEPS } from '../src/databases/compute';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { bootstrapOwner, createTeamspace, insertPage, newUser, send, type Who } from './helpers';

// The Workspace DO's formula budget per call (P4-R83 I1): one formula run is bounded by
// FORMULA_STEP_BUDGET, and every call of the DO (a schema save, a cold query, a write, the alarm)
// by FORMULA_CALL_STEPS across all its rows. Rows past it get the too_complex error value, so the
// table always loads and the formula can be fixed from the UI. Step counts, not wall time.

const e = env as unknown as Env;
let owner: Who;
let member: Who;
let ts = '';

/** The final review's probe (P2): every run ends too_complex after its whole 100k-step budget, regex-compile heavy. */
const PROBE = 'repeat("a",9999).split("").map(test("a", repeat("a",190) + index))';
const uuidSql = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;
const TOO_COMPLEX = { t: 'error', code: 'too_complex' };

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@butce.test');
  member = await newUser(owner, 'uye@butce.test', 'member');
  ts = await createTeamspace(owner, 'Bütçe', 'open');
});

const stub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
/** Steps the DO's formulas spent in its last call. */
const lastSteps = () => runInDurableObject(stub(), (inst: Workspace) => inst.computer.callSpent);

/** A database with `n` rows (inserted in D1 as the bench fixtures are) and a number property. */
async function bulkDb(n: number): Promise<{ id: string; puan: string }> {
  const page = await insertPage({ title: 'Kök', createdBy: owner.id, teamspace: ts });
  const res = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: page }, title: `Tablo ${n}`, properties: [{ name: 'Puan', type: 'number' }] });
  expect(res.status).toBe(201);
  const out = (await res.json()) as { page: { id: string }; database: { schema: Schema } };
  const db = out.page.id;
  const puan = out.database.schema.properties.find((p) => p.name === 'Puan')!.id;
  await e.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
     INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, props)
     SELECT ${uuidSql}, d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Satır ' || i, 'satir ' || i, '', ?3, ?4, ?3, ?4, json_object(?5, i)
     FROM n, pages d WHERE d.id = ?2`,
  ).bind(n, db, owner.id, Date.now(), puan).run();
  return { id: db, puan };
}

async function addFormula(db: string, expression: string, name = 'F'): Promise<{ res: Response; id: string | null }> {
  const res = await send('PATCH', `/api/databases/${db}/schema`, owner, { ops: [{ op: 'add', property: { name, type: 'formula', config: { expression } } }] });
  const body = (await res.clone().json()) as { schema?: Schema };
  return { res, id: body.schema?.properties.find((p) => p.name === name)?.id ?? null };
}

const storedComputed = async (db: string, prop: string) =>
  (await e.DB.prepare(`SELECT computed ->> ('$.' || ?2) AS c FROM pages WHERE parent_id = ?1 AND kind = 'row' AND trashed_at IS NULL`).bind(db, prop).all<{ c: string | null }>())
    .results.map((r) => (r.c === null ? null : (JSON.parse(r.c) as unknown)));

async function coldQuery(db: string, who: Who) {
  await runInDurableObject(stub(), (inst: Workspace) => inst.cache.evict(db));
  const res = await send('POST', `/api/databases/${db}/query`, who, { page_size: 100, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' });
  return { status: res.status, body: (await res.json()) as { total: number; rows: { values: Record<string, unknown> }[] }, steps: await lastSteps() };
}

describe('the formula budget of one Workspace DO call (P4-R83 I1)', () => {
  it('the review’s 200-row probe: the save commits, every call stays inside FORMULA_CALL_STEPS, the table loads and the formula is fixed from the UI', async () => {
    const { id: db } = await bulkDb(200);
    const added = await addFormula(db, PROBE);
    // Saved: the schema commits even though every row is too complex.
    expect(added.res.status).toBe(200);
    const f = added.id!;
    const saveSteps = await lastSteps();
    // Without the call budget: 200 rows × 100,000 steps = 20 M.
    expect(saveSteps).toBeLessThanOrEqual(FORMULA_CALL_STEPS);
    expect(saveSteps).toBeGreaterThan(FORMULA_CALL_STEPS - 100_000);
    expect(new Set((await storedComputed(db, f)).map((c) => JSON.stringify(c)))).toEqual(new Set([JSON.stringify(TOO_COMPLEX)]));

    // A cold query (after an eviction or a deploy) loads the table within the budget.
    const cold = await coldQuery(db, owner);
    expect(cold.status).toBe(200);
    expect(cold.body.total).toBe(200);
    expect(cold.steps).toBeLessThanOrEqual(FORMULA_CALL_STEPS);
    expect(cold.body.rows.every((r) => JSON.stringify(r.values[f]) === JSON.stringify(TOO_COMPLEX))).toBe(true);

    // Fixable from the property menu: a cheap expression replaces it on every row.
    const fixed = await send('PATCH', `/api/databases/${db}/schema`, owner, { ops: [{ op: 'update', id: f, config: { expression: 'prop("Puan") * 2' } }] });
    expect(fixed.status).toBe(200);
    const values = (await storedComputed(db, f)) as { t: string; v: number }[];
    expect(values).toHaveLength(200);
    expect(values.every((c) => c.t === 'number')).toBe(true);
  }, 60_000);

  it('rows past the call budget get too_complex; the rest keep their values, and a cut value is never shown with a stale touched set', async () => {
    const { id: db, puan } = await bulkDb(60);
    // About a thousand steps a row.
    const added = await addFormula(db, 'repeat("a", 250).split("").map(current + "b").length() + prop("Puan")');
    expect(added.res.status).toBe(200);
    const f = added.id!;
    const full = (await storedComputed(db, f)) as { t: string }[];
    expect(full, JSON.stringify(full.slice(0, 3))).toSatisfy((l: { t: string }[]) => l.every((c) => c.t === "number"));
    // A cold load with the whole budget evaluates every row once (touched sets, P4-R24).
    const whole = await coldQuery(db, member);
    expect(whole.status).toBe(200);
    const perRow = whole.steps / 60;
    expect(perRow).toBeGreaterThan(500);

    // A call budget for ~20 rows: a cold load evaluates 20 and cuts the rest, which then read as
    // too_complex (their stored values stay in D1, but what they read is not known this time).
    await runInDurableObject(stub(), (inst: Workspace) => {
      inst.callSteps = Math.round(perRow * 20);
    });
    try {
      const cold = await coldQuery(db, member);
      expect(cold.status).toBe(200);
      expect(cold.steps).toBeLessThanOrEqual(Math.round(perRow * 20));
      const shown = cold.body.rows.map((r) => r.values[f] as { t: string });
      const cut = shown.filter((v) => v.t === 'error').length;
      expect(cut).toBeGreaterThanOrEqual(39);
      expect(cut).toBeLessThanOrEqual(41);
      expect(shown.filter((v) => v.t === 'number').length).toBe(60 - cut);
      expect(shown.filter((v) => v.t === 'error').every((v) => JSON.stringify(v) === JSON.stringify(TOO_COMPLEX))).toBe(true);
      // A write in a warm call starts with a fresh budget: its row is computed again.
      const anyRow = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' LIMIT 1`).bind(db).first<string>('id'))!;
      const w = await send('PATCH', `/api/pages/${anyRow}/properties`, owner, { values: { [puan]: 1000 } });
      expect(w.status).toBe(200);
      const row = ((await w.json()) as { row: { values: Record<string, { t: string; v: number }> } }).row;
      expect(row.values[f]).toEqual({ t: 'number', v: 250 + 1000 });
    } finally {
      await runInDurableObject(stub(), (inst: Workspace) => {
        inst.callSteps = FORMULA_CALL_STEPS;
      });
    }
  });

  it('a value that read a value the budget cut reads as too_complex too, never with a partial touched set', async () => {
    const { id: a } = await bulkDb(30);
    const f = (await addFormula(a, 'repeat("a", 250).split("").map(current + "b").length() + prop("Puan")')).id!;
    // Projeler: one row relating to every row of A, a rollup summing the formula.
    const page = await insertPage({ title: 'Kök', createdBy: owner.id, teamspace: ts });
    const made = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: page }, title: 'Toplamlar' });
    const b = ((await made.json()) as { page: { id: string } }).page.id;
    const relRes = await send('PATCH', `/api/databases/${b}/schema`, owner, { ops: [{ op: 'add', property: { name: 'İşler', type: 'relation', config: { target: a } } }] });
    const rel = ((await relRes.json()) as { schema: Schema }).schema.properties.find((p) => p.name === 'İşler')!.id;
    const rollRes = await send('PATCH', `/api/databases/${b}/schema`, owner, { ops: [{ op: 'add', property: { name: 'Toplam', type: 'rollup', config: { relation: rel, target: f, function: 'sum' } } }] });
    expect(rollRes.status).toBe(200);
    const roll = ((await rollRes.json()) as { schema: Schema }).schema.properties.find((p) => p.name === 'Toplam')!.id;
    const ids = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row'`).bind(a).all<{ id: string }>()).results.map((r) => r.id);
    const row = await send('POST', `/api/databases/${b}/rows`, owner, { rows: [{ title: 'Hepsi', values: { [rel]: ids } }] });
    expect(row.status).toBe(201);
    const sum = 30 * 250 + (30 * 31) / 2;
    const query = async () => {
      const res = await send('POST', `/api/databases/${b}/query`, owner, { page_size: 10, tz: 'Europe/Istanbul', locale: 'tr', week_start: 'monday' });
      return ((await res.json()) as { rows: { values: Record<string, unknown> }[] }).rows[0]!.values[roll];
    };
    expect(await query()).toEqual({ t: 'number', v: sum });
    await runInDurableObject(stub(), (inst: Workspace) => {
      inst.cache.evict(a);
      inst.cache.evict(b);
      inst.callSteps = 5_000;
    });
    try {
      expect(await query()).toEqual(TOO_COMPLEX);
    } finally {
      await runInDurableObject(stub(), (inst: Workspace) => {
        inst.callSteps = FORMULA_CALL_STEPS;
      });
    }
  });
});
