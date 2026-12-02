import { env, runInDurableObject } from 'cloudflare:test';
import type { Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { runSql } from '../src/databases/sql';
import { splitSql, SQL_MAX_ROWS } from '../src/databases/sql-runner';
import type { Caller } from '../src/databases/stub';
import type { Env } from '../src/env';
import { dbHelpers, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, newUser, ORIGIN, type Who } from './helpers';

// MCP `query` mode `sql` (Plan 7 Task 8): the Workspace DO builds a table per data source from the
// rows the caller can see and runs one read-only statement in the caller's SqlRunner.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let ts = '';
const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

const callerOf = (who: Who, more: Partial<Caller> = {}): Caller => ({ id: who.id, role: who.role, ...more });
type Answer = { columns: string[]; rows: unknown[][]; has_more: boolean };
type Refusal = { ok: false; status: number; code: string; params?: Record<string, unknown> };

/** Workspace.sql as the MCP tool calls it: the caller's level on each data source (the Worker read it). */
async function sql(who: Who | Caller, dbIds: string[], query: string, params: unknown[] = [], level: Level = 'view'): Promise<Answer | Refusal> {
  const by = 'cookie' in who ? callerOf(who) : who;
  const r = await ws().sql(by, dbIds, query, params, { levels: dbIds.map(() => level), origin: ORIGIN });
  return r.ok ? (JSON.parse(r.value) as Answer) : (r as unknown as Refusal);
}
async function answer(who: Who | Caller, dbIds: string[], query: string, params: unknown[] = []): Promise<Answer> {
  const r = await sql(who, dbIds, query, params);
  expect(r, JSON.stringify(r)).toHaveProperty('columns');
  return r as Answer;
}
const code = (r: Answer | Refusal) => ('code' in r ? r.code : 'ok');

const fx = { projeler: '', gorevler: '', acik: '', gizli: '', gorevGizli: '', durum: { acik: '', kapali: '' } };
const T = (id: string) => `"collection://${id}"`;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@sql.test');
  ali = await newUser(owner, 'ali@sql.test', 'member');
  bea = await newUser(owner, 'bea@sql.test', 'member');
  ts = await createTeamspace(owner, 'SQL alanı', 'closed');
  // Projects (bea may view): one of them is ali's alone.
  const p = await newDb(ali, 'Projeler', [{ name: 'Bütçe', type: 'number' }], [[bea, 'view']]);
  fx.projeler = p.id;
  const [acik, gizli] = await rows(ali, p.id, [{ title: 'Açık Proje', values: { [pid(p.schema, 'Bütçe')]: 100 } }, { title: 'Gizli Proje', values: { [pid(p.schema, 'Bütçe')]: 900 } }]);
  fx.acik = acik.id;
  fx.gizli = gizli.id;
  await ownAcl(gizli.id, [[ali, 'full']]);
  // Tasks (bea may view): Durum, Puan, Kişi, a relation to the projects and an email() formula.
  const g = await newDb(ali, 'Görevler', [
    { name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'green' }, { name: 'Kapalı', color: 'red' }] } },
    { name: 'Puan', type: 'number' },
    { name: 'Kişi', type: 'people' },
    { name: 'Bitti', type: 'checkbox' },
  ], [[bea, 'view']]);
  fx.gorevler = g.id;
  const s = await ops(ali, g.id, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: p.id } } }]);
  const s2 = await ops(ali, g.id, [{ op: 'add', property: { name: 'Eposta', type: 'formula', config: { expression: 'prop("Kişi").map(current.email()).join(",")' } } }]);
  const opts = (s.properties.find((x) => x.name === 'Durum')!.config as { options: { id: string; name: string }[] }).options;
  fx.durum.acik = opts.find((o) => o.name === 'Açık')!.id;
  fx.durum.kapali = opts.find((o) => o.name === 'Kapalı')!.id;
  const v = (durum: string, puan: number, proje: string[], bitti = false) => ({
    [pid(s2, 'Durum')]: durum, [pid(s2, 'Puan')]: puan, [pid(s2, 'Proje')]: proje, [pid(s2, 'Kişi')]: [ali.id], [pid(s2, 'Bitti')]: bitti,
  });
  const made = await rows(ali, g.id, [
    { title: 'Yaz', values: v(fx.durum.acik, 3, [acik.id]) },
    { title: 'Oku', values: v(fx.durum.acik, 5, [acik.id, gizli.id], true) },
    { title: 'Sakla', values: v(fx.durum.kapali, 8, [gizli.id]) },
  ]);
  fx.gorevGizli = made[2].id;
  await ownAcl(fx.gorevGizli, [[ali, 'full']]);
});

/** Gives page `id` its own ACL with exactly these grants. */
async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

describe('SQL mode', () => {
  it('SELECT count(*) with a bound parameter counts the rows', async () => {
    const r = await answer(ali, [fx.gorevler], `SELECT count(*) AS n FROM ${T(fx.gorevler)} WHERE "Durum" = ?`, ['Açık']);
    expect(r).toEqual({ columns: ['n'], rows: [[2]], has_more: false });
    // A boolean parameter is a checkbox value.
    expect((await answer(ali, [fx.gorevler], `SELECT "Ad" FROM ${T(fx.gorevler)} WHERE "Bitti" = ?`, [true])).rows).toEqual([['Oku']]);
    expect((await answer(ali, [fx.gorevler], `SELECT sum("Puan") FROM ${T(fx.gorevler)}`)).rows).toEqual([[16]]);
  });

  it('a join of two data sources by relation URL', async () => {
    const r = await answer(
      ali,
      [fx.gorevler, `${fx.projeler}`],
      `SELECT g."Ad" AS gorev, p."Ad" AS proje, p."Bütçe" FROM ${T(fx.gorevler)} g, json_each(g."Proje") j JOIN ${T(fx.projeler)} p ON p.url = j.value ORDER BY gorev, proje`,
    );
    expect(r.columns).toEqual(['gorev', 'proje', 'Bütçe']);
    expect(r.rows).toEqual([
      ['Oku', 'Açık Proje', 100],
      ['Oku', 'Gizli Proje', 900],
      ['Sakla', 'Gizli Proje', 900],
      ['Yaz', 'Açık Proje', 100],
    ]);
  });

  it('a SQL table holds only the caller\'s visible rows, masked like query (Review Focus 1)', async () => {
    const all = await answer(bea, [fx.gorevler, fx.projeler], `SELECT * FROM ${T(fx.gorevler)} ORDER BY "Ad"`);
    const text = JSON.stringify(all);
    expect(all.rows.map((r) => r[all.columns.indexOf('Ad')])).toEqual(['Oku', 'Yaz']);
    for (const hidden of [fx.gorevGizli, fx.gizli, 'Sakla', 'Gizli Proje']) expect(text, hidden).not.toContain(hidden);
    // The relation lists the visible project only; the hidden one is neither named nor counted.
    const oku = all.rows.find((r) => r[all.columns.indexOf('Ad')] === 'Oku')!;
    expect(JSON.parse(oku[all.columns.indexOf('Proje')] as string)).toEqual([`${ORIGIN}/p/${fx.acik}`]);
    // Counting and aggregates cannot probe what is hidden either.
    expect((await answer(bea, [fx.gorevler], `SELECT count(*), sum("Puan") FROM ${T(fx.gorevler)}`)).rows).toEqual([[2, 8]]);
    expect((await answer(bea, [fx.projeler], `SELECT count(*) FROM ${T(fx.projeler)}`)).rows).toEqual([[1]]);
    // People are ids, never emails; an email a formula read is there only for a reader who may read it.
    for (const r of all.rows) expect(r[all.columns.indexOf('Kişi')]).toBe(JSON.stringify([ali.id]));
    const eposta = (who: Who | Caller) => answer(who, [fx.gorevler], `SELECT DISTINCT "Eposta", "Kişi" FROM ${T(fx.gorevler)}`);
    expect((await eposta(bea)).rows).toEqual([['ali@sql.test', JSON.stringify([ali.id])]]);
    // An access token without read_user_email (P7-R51) reads no email at all.
    expect((await eposta(callerOf(bea, { emails: false }))).rows).toEqual([[null, JSON.stringify([ali.id])]]);
  });

  it('INSERT, UPDATE, DROP, ATTACH, PRAGMA and a WITH … DELETE → sql_read_only', async () => {
    for (const q of [
      `INSERT INTO ${T(fx.gorevler)} (url) VALUES ('x')`,
      `UPDATE ${T(fx.gorevler)} SET "Puan" = 0`,
      `DROP TABLE ${T(fx.gorevler)}`,
      `ATTACH ':memory:' AS y`,
      'PRAGMA query_only = 0',
      `/* yorum */ -- satır\n  delete FROM ${T(fx.gorevler)}`,
      `WITH x AS (SELECT 1) DELETE FROM ${T(fx.gorevler)}`,
      `CREATE TABLE t (a)`,
    ]) {
      expect(code(await sql(ali, [fx.gorevler], q)), q).toBe('sql_read_only');
    }
    // Nothing changed.
    expect((await answer(ali, [fx.gorevler], `SELECT count(*) FROM ${T(fx.gorevler)}`)).rows).toEqual([[3]]);
  });

  it('two statements → sql_invalid; a trailing semicolon or comment is one statement', async () => {
    const two = await sql(ali, [fx.gorevler], `SELECT 1; SELECT 2`);
    expect(two).toMatchObject({ status: 400, code: 'sql_invalid' });
    expect(code(await sql(ali, [fx.gorevler], `SELECT 1; DROP TABLE ${T(fx.gorevler)}`))).toBe('sql_invalid');
    expect((await answer(ali, [fx.gorevler], `SELECT ';' AS "a;b"; -- son\n;`)).rows).toEqual([[';']]);
  });

  it('a table not listed → sql_invalid (no such table)', async () => {
    const r = await sql(ali, [fx.gorevler], `SELECT * FROM ${T(fx.projeler)}`);
    expect(r).toMatchObject({ status: 400, code: 'sql_invalid' });
    expect((r as Refusal).params?.message).toContain('no such table');
  });

  it("a syntax error → sql_invalid with SQLite's message", async () => {
    const r = await sql(ali, [fx.gorevler], 'SELEC 1');
    expect(r).toMatchObject({ status: 400, code: 'sql_read_only' });
    const s = await sql(ali, [fx.gorevler], 'SELECT FROM WHERE');
    expect(s).toMatchObject({ status: 400, code: 'sql_invalid' });
    expect((s as Refusal).params?.message).toContain('syntax error');
  });

  it('150 result rows → 100 rows and has_more', async () => {
    const r = await answer(ali, [fx.gorevler], 'WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 150) SELECT x FROM c');
    expect(r.rows).toHaveLength(SQL_MAX_ROWS);
    expect(r.rows[99]).toEqual([100]);
    expect(r.has_more).toBe(true);
    const exact = await answer(ali, [fx.gorevler], 'WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 100) SELECT x FROM c');
    expect([exact.rows.length, exact.has_more]).toEqual([100, false]);
  });

  it('eleven data sources → sql_too_many_tables {max: 10}', async () => {
    const r = await sql(ali, Array.from({ length: 11 }, () => crypto.randomUUID()), 'SELECT 1');
    expect(r).toMatchObject({ status: 400, code: 'sql_too_many_tables', params: { max: 10 } });
  });

  it('a runner that throws → sql_timeout', async () => {
    const throwing = { SQL_RUNNER: { idFromName: (n: string) => n, get: () => ({ run: async () => { throw new Error('Durable Object reset because its code was updated.'); } }) } };
    const r = await runSql(throwing as unknown as Env, callerOf(ali), '{"tables":[]}', 'SELECT 1', []);
    expect(r).toMatchObject({ ok: false, status: 503, code: 'sql_timeout' });
  });

  it('hostile queries stop on their budgets: recursive CTE bombs, huge cartesian joins, randomblob, big sorts', async () => {
    const g = T(fx.gorevler);
    const n = (k: number) => `n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT ${k})`;
    // Time: the VM step budget.
    for (const q of [
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c',
      'WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT max(x) FROM c',
      `WITH m AS MATERIALIZED (SELECT * FROM ${g}), ${n(2000)} SELECT count(*) FROM m, n a, n b, n c`,
      `WITH ${n(1000)} SELECT count(*) FROM n a, n b, n c, n d`,
      `SELECT count(*) FROM ${g} a, ${g} b, ${g} c, ${g} d, ${g} e, ${g} f, ${g} h, ${g} i, ${g} j, ${g} k, ${g} l, ${g} m, ${g} o, ${g} p, ${g} q, ${g} r, ${g} s, ${g} t, ${g} u, ${g} v, ${g} w`,
    ]) {
      expect(await sql(ali, [fx.gorevler], q), q).toMatchObject({ status: 503, code: 'sql_timeout' });
    }
    // Memory: SQLite's heap limit (a sort kept in memory counts too).
    expect(await sql(ali, [fx.gorevler], `WITH ${n(200)} SELECT hex(randomblob(400000)) FROM n a ORDER BY 1`)).toMatchObject({ status: 503, code: 'sql_timeout' });
    // Size: no string or blob over 1 MB, a lazy zeroblob included.
    for (const q of ['SELECT length(randomblob(1000000000))', "SELECT length(printf('%.*c', 900000000, 'x'))", 'SELECT zeroblob(900000000)', `WITH ${n(100)} SELECT length(group_concat(hex(randomblob(100)))) FROM n a, n b`]) {
      const r = await sql(ali, [fx.gorevler], q);
      expect(r, q).toMatchObject({ status: 400, code: 'sql_invalid' });
      expect((r as Refusal).params?.message, q).toContain('too big');
    }
    // The runner keeps answering afterwards.
    expect((await answer(ali, [fx.gorevler], `SELECT count(*) FROM ${g}`)).rows).toEqual([[3]]);
  });

  it('a result larger than 1 MB stops early with has_more', async () => {
    const r = await answer(ali, [fx.gorevler], "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 100) SELECT x, printf('%.*c', 20000, 'x') FROM c");
    expect(r.rows.length).toBeLessThan(100);
    expect(r.has_more).toBe(true);
    expect(JSON.stringify(r.rows).length).toBeLessThanOrEqual(1_000_000);
  });

  it('a query longer than 20,000 characters or with more than 100 params → invalid_request', async () => {
    expect(code(await sql(ali, [fx.gorevler], `SELECT 1 -- ${'x'.repeat(20_000)}`))).toBe('invalid_request');
    expect(code(await sql(ali, [fx.gorevler], 'SELECT ?', Array.from({ length: 101 }, () => 1)))).toBe('invalid_request');
    expect(code(await sql(ali, [fx.gorevler], 'SELECT ?', [{ a: 1 }]))).toBe('sql_invalid');
  });

  it('no storage row is written by a query', async () => {
    const runner = e.SQL_RUNNER.get(e.SQL_RUNNER.idFromName(`sql:${ali.id}`));
    const size = () => runInDurableObject(runner, (_inst, state) => ({ size: state.storage.sql.databaseSize, tables: state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '\\_%' ESCAPE '\\'").toArray() }));
    await answer(ali, [fx.gorevler], 'SELECT 1');
    const before = await size();
    await answer(ali, [fx.gorevler, fx.projeler], `SELECT count(*) FROM ${T(fx.gorevler)}, ${T(fx.projeler)}`);
    await sql(ali, [fx.gorevler], 'WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c');
    expect(await size()).toEqual(before);
    expect(before.tables).toEqual([]);
  });
});

describe('splitSql', () => {
  it('finds the first statement outside strings, quoted names and comments', () => {
    expect(splitSql('SELECT 1')).toEqual({ first: 'SELECT 1', more: false, keyword: 'select' });
    expect(splitSql("SELECT ';' ; -- x\n /* y */ ;")).toEqual({ first: "SELECT ';' ", more: false, keyword: 'select' });
    expect(splitSql('SELECT "a;""b", [c;d], `e;f`; SELECT 2').more).toBe(true);
    expect(splitSql('/* SELECT */ -- x\n wItH a AS (SELECT 1) SELECT * FROM a').keyword).toBe('with');
    expect(splitSql('-- yalnız yorum').keyword).toBe('');
    expect(splitSql("SELECT 'it''s; fine'").more).toBe(false);
  });
});
