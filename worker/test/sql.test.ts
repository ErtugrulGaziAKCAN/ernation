import { env, runInDurableObject } from 'cloudflare:test';
import type { Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { runSql, SentKeys } from '../src/databases/sql';
import { splitSql, type SqlCall } from '../src/sql/runner';
import { SQL_RPC_VERSION } from '../src/sql/shared';
import type { SqlRunner as TestSqlRunner, SqlTestConfig } from './sql-entry';
import { SQL_MAX_ROWS, SQL_MAX_TABLE_BYTES, tableText } from '../src/sql/shared';
import type { Workspace } from '../src/databases/workspace-do';
import type { Caller } from '../src/databases/stub';
import type { Env } from '../src/env';
import { dbHelpers, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, newUser, ORIGIN, send, type Who } from './helpers';

// MCP `query` mode `sql` (Plan 7 Task 8): the Workspace DO builds a table per data source from the
// rows the caller can see and runs one read-only statement in the caller's SqlRunner.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let ts = '';
const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
/** The caller's runner, in the separate `ernation-sql` Worker (P7-R110): read and changed through its test RPCs. */
const runnerOf = (who: Who) => {
  // The tests' runner (test/sql-entry.ts): the production class plus `diagnostics` and `configure`.
  const ns = e.SQL_RUNNER as unknown as DurableObjectNamespace<TestSqlRunner>;
  return ns.get(ns.idFromName(`sql:${who.id}`));
};
/** A call as the Workspace DO makes it (review round 4 S5: versioned). */
const call = (sql: string, params: unknown[] = [], v = SQL_RPC_VERSION) => ({ v, keys: [], tables: [], sql, params });
const diag = (who: Who = ali) => runnerOf(who).diagnostics();
const configure = (c: SqlTestConfig, who: Who = ali) => runnerOf(who).configure(c);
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

  it('a table not listed → sql_invalid (no such table), naming the tables the call has (F6)', async () => {
    const r = await sql(ali, [fx.gorevler], `SELECT * FROM ${T(fx.projeler)}`);
    expect(r).toMatchObject({ status: 400, code: 'sql_invalid' });
    expect((r as Refusal).params?.message).toContain('no such table');
    expect((r as Refusal).params?.message).toContain(`(tables: "collection://${fx.gorevler}")`);
  });

  it('a database whose data source id differs is the table of its data source id (F6)', async () => {
    const ds = crypto.randomUUID();
    await e.DB.prepare('UPDATE databases SET data_source_id = ? WHERE page_id = ?').bind(ds, fx.projeler).run();
    try {
      // The DO reads the new column on its next catch-up of the database.
      await runInDurableObject(ws(), (inst: Workspace) => inst.cache.evict(fx.projeler));
      expect((await answer(ali, [fx.projeler], `SELECT count(*) FROM "collection://${ds}"`)).rows).toEqual([[2]]);
      const by = await sql(ali, [fx.projeler], `SELECT count(*) FROM "collection://${fx.projeler}"`);
      expect((by as Refusal).params?.message).toContain(`(tables: "collection://${ds}")`);
    } finally {
      await e.DB.prepare('UPDATE databases SET data_source_id = NULL WHERE page_id = ?').bind(fx.projeler).run();
      await runInDurableObject(ws(), (inst: Workspace) => inst.cache.evict(fx.projeler));
    }
  });

  it("a syntax error, a mistyped keyword included, → sql_invalid with SQLite's message (F7)", async () => {
    const r = await sql(ali, [fx.gorevler], 'SELEC 1');
    expect(r).toMatchObject({ status: 400, code: 'sql_invalid' });
    expect((r as Refusal).params?.message).toContain('syntax error');
    // EXPLAIN reads only: it is no write keyword.
    expect(code(await sql(ali, [fx.gorevler], `EXPLAIN QUERY PLAN SELECT * FROM ${T(fx.gorevler)}`))).toBe('ok');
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
    const r = await runSql(throwing as unknown as Env, callerOf(ali), [], new SentKeys(), 'SELECT 1', [], { origin: ORIGIN });
    expect(r).toMatchObject({ ok: false, status: 503, code: 'sql_timeout' });
  });

  it('a sql.js build whose layout differs runs nothing: every call sql_timeout, then a good layout loads again (F5)', async () => {
    const flip = (progress: number) => configure({ progress, dropEngine: true });
    await flip(384);
    try {
      expect(await sql(ali, [fx.gorevler], 'SELECT 1')).toMatchObject({ status: 503, code: 'sql_timeout' });
      expect(await sql(ali, [fx.gorevler], `SELECT count(*) FROM ${T(fx.gorevler)}`)).toMatchObject({ status: 503, code: 'sql_timeout' });
    } finally {
      await flip(380);
    }
    expect((await answer(ali, [fx.gorevler], `SELECT count(*) FROM ${T(fx.gorevler)}`)).rows).toEqual([[3]]);
    // A version the layout was not measured on is refused the same way.
    await configure({ version: '3.99.0', dropEngine: true });
    try {
      expect(await sql(ali, [fx.gorevler], 'SELECT 1')).toMatchObject({ status: 503, code: 'sql_timeout' });
    } finally {
      await configure({ version: '3.54.1', dropEngine: true });
    }
    expect((await answer(ali, [fx.gorevler], 'SELECT 1')).rows).toEqual([[1]]);
  });

  it('a repeated query sends keys only; a write, a new grant or another caller gets new tables (P7-R96)', async () => {
    const held = async () => (await diag()).cachedKeys;
    const seen: (string | null)[][] = [];
    const spy = () =>
      runInDurableObject(ws(), (inst: Workspace) => {
        const holder = inst as unknown as { env: Env };
        const real = holder.env.SQL_RUNNER;
        holder.env = {
          ...holder.env,
          SQL_RUNNER: {
            idFromName: (n: string) => real.idFromName(n),
            get: (id: DurableObjectId) => {
              const stub = real.get(id);
              return { run: (c: SqlCall) => (seen.push(c.tables.map((t) => (t === null ? null : 'table'))), stub.run(c)) };
            },
          } as never,
        };
        return () => {
          holder.env = { ...holder.env, SQL_RUNNER: real };
        };
      });
    const restore = await spy();
    const q = `SELECT count(*) FROM ${T(fx.gorevler)}`;
    try {
      await answer(ali, [fx.gorevler], q);
      await answer(ali, [fx.gorevler], q);
      await answer(ali, [fx.gorevler], 'SELECT 2');
      // First call: the table; then its key only.
      expect(seen.slice(-2)).toEqual([[null], [null]]);
      // The runner's isolate lost its tables: it answers `missing` and gets them again in the same call.
      await configure({ clearTables: true });
      seen.length = 0;
      expect((await answer(ali, [fx.gorevler], q)).rows).toEqual([[3]]);
      expect(seen).toEqual([[null], ['table']]);
      // A write moves the database's version: a new key, a new table.
      const before = await held();
      seen.length = 0;
      const [row] = await rows(ali, fx.gorevler, [{ title: 'Yeni' }]);
      expect((await answer(ali, [fx.gorevler], q)).rows).toEqual([[4]]);
      expect(seen).toEqual([['table']]);
      expect((await held()).filter((k) => !before.includes(k))).toHaveLength(1);
      await send('DELETE', `/api/pages/${row.id}`, ali);
      // A grant the version does not see (bea gets the hidden task): bea's key differs, the row shows.
      const bq = await answer(bea, [fx.gorevler], `SELECT count(*) FROM ${T(fx.gorevler)}`);
      expect(bq.rows).toEqual([[2]]);
      await e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${fx.gorevGizli}`, `u:${bea.id}`, 'view').run();
      try {
        expect((await answer(bea, [fx.gorevler], `SELECT count(*) FROM ${T(fx.gorevler)}`)).rows).toEqual([[3]]);
      } finally {
        await e.DB.prepare('DELETE FROM acl_grants WHERE acl_id = ? AND principal = ?').bind(`c:${fx.gorevGizli}`, `u:${bea.id}`).run();
      }
      expect((await answer(bea, [fx.gorevler], `SELECT count(*) FROM ${T(fx.gorevler)}`)).rows).toEqual([[2]]);
    } finally {
      await restore();
    }
  });

  it('tables over 2 MB of UTF-8 in one call → sql_too_large (P7-R106)', async () => {
    const runner = e.SQL_RUNNER.get(e.SQL_RUNNER.idFromName(`sql:${ali.id}`));
    // 700,000 'ğ': 700 K characters, 1.4 MB of UTF-8; three of them pass 2 MB in bytes (not in characters).
    const table = (i: number) => tableText({ name: `collection://x${i}`, create: `CREATE TABLE "collection://x${i}" (a)`, columns: 1 }, [['ğ'.repeat(350_000)]]);
    const out = JSON.parse(await runner.run({ v: SQL_RPC_VERSION, keys: [1, 2, 3].map((i) => `big-${i}-${crypto.randomUUID()}`), tables: [1, 2, 3].map(table), sql: 'SELECT 1', params: [] }));
    expect(out.error).toMatchObject({ code: 'sql_too_large', max: SQL_MAX_TABLE_BYTES });
    expect(SQL_MAX_TABLE_BYTES).toBe(2_000_000);
  });

  it('SQL tables are built outside the Workspace lock (N7)', async () => {
    const seen = await runInDurableObject(ws(), async (inst: Workspace) => {
      const during: number[] = [];
      inst.onSqlBuild = () => during.push(inst.locked);
      inst.sqlSent.forget([]);
      try {
        // A new key (another origin) is a table to build.
        const r = await inst.sql(callerOf(ali), [fx.gorevler, fx.projeler], `SELECT count(*) FROM ${T(fx.gorevler)}`, [], { levels: ['view', 'view'], origin: 'https://build.ernation.test' });
        expect(r.ok).toBe(true);
      } finally {
        inst.onSqlBuild = undefined;
      }
      return during;
    });
    expect(seen).toEqual([0, 0]);
  });

  it('an instance whose memory passes the recycle size is dropped after its call (N7)', async () => {
    await answer(ali, [fx.gorevler], 'SELECT 1');
    const before = (await diag()).loads;
    await configure({ recycleBytes: 1 });
    try {
      await answer(ali, [fx.gorevler], 'SELECT 1');
    } finally {
      await configure({ recycleBytes: 12 * 1024 * 1024 });
    }
    expect((await answer(ali, [fx.gorevler], 'SELECT 2')).rows).toEqual([[2]]);
    expect((await diag()).loads).toBe(before + 1);
  });

  it('a call waiting for the instance another call breaks runs on a fresh one (N4)', async () => {
    await configure({ dropEngine: true });
    const before = (await diag()).loads;
    const trap = `SELECT printf('%.*c', 999999, 'a') GLOB '*[${'b'.repeat(1990)}]'`;
    // On a cold isolate both runners (two callers, one isolate) wait for the same load: the first
    // traps, the second must not run on what it left. Called directly, so both are in flight at once.
    const [a, b] = await Promise.all([runnerOf(ali).run(call(trap)), runnerOf(bea).run(call('SELECT 2 + 2'))]);
    expect(JSON.parse(a)).toEqual({ error: { code: 'sql_timeout' } });
    expect(JSON.parse(b)).toEqual({ columns: ['2 + 2'], rows: [[4]], has_more: false });
    // Two loads: the cold one the trap broke, and a fresh one for the call that waited (R2: one load means it ran on the broken one).
    expect((await diag()).loads).toBe(before + 2);
  });

  it('a rejected WebAssembly instantiation fails that call clearly and the next call loads again (R4)', async () => {
    await configure({ dropEngine: true, failNextInstantiate: true });
    const before = (await diag()).loads;
    expect(await sql(ali, [fx.gorevler], 'SELECT 1')).toMatchObject({ status: 503, code: 'sql_timeout' });
    // The queue is not stuck: the next call (another caller's runner in the same isolate too) loads and answers.
    expect((await answer(bea, [fx.gorevler], 'SELECT 3')).rows).toEqual([[3]]);
    expect((await diag()).loads).toBe(before + 1);
  });

  it('a malloc that answers 0 is sql_too_large, never a write at address 0, and the instance stays whole (S2)', async () => {
    await answer(ali, [fx.gorevler], 'SELECT 1');
    const before = (await diag()).loads;
    const big = { status: 413, code: 'sql_too_large' };
    try {
      // prepare's statement text (stringToNewUTF8) and its 4-byte out-pointer (_malloc).
      await configure({ zeroMalloc: 'string' });
      expect(await sql(ali, [fx.gorevler], 'SELECT 1')).toMatchObject(big);
      await configure({ zeroMalloc: 'malloc' });
      expect(await sql(ali, [fx.gorevler], 'SELECT 1')).toMatchObject(big);
      // An override's result buffer (resultText): the statement prepares, the result cannot be stored.
      await configure({ zeroMalloc: 'result' });
      expect(await sql(ali, [fx.gorevler], "SELECT trim('  abcdefghijklmnop  ')")).toMatchObject({ ...big, params: { max: 1_000_000 } });
    } finally {
      await configure({ zeroMalloc: null });
    }
    // The same instance answers afterwards: nothing was written at address 0, nothing reloaded.
    expect((await answer(ali, [fx.gorevler], "SELECT trim('  a  '), count(*) FROM " + T(fx.gorevler))).rows).toEqual([['a', 3]]);
    expect((await diag()).loads).toBe(before);
  });

  it('at most 2 SQL calls are in flight per Workspace DO; the third is 429 sql_busy with Retry-After, before its snapshot (S3)', async () => {
    const slow = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c';
    // Three calls in one DO turn (as an agent's parallel tool calls arrive while the first ones wait on the runner).
    const answers = await runInDurableObject(ws(), (inst: Workspace) =>
      Promise.all([ali, bea, ali].map((who) => inst.sql(callerOf(who), [fx.gorevler], slow, [], { levels: ['view'], origin: ORIGIN }))),
    );
    expect(answers.slice(0, 2)).toMatchObject([{ code: 'sql_timeout' }, { code: 'sql_timeout' }]);
    expect(answers[2]).toMatchObject({ ok: false, status: 429, code: 'sql_busy', params: { seconds: 1 }, headers: { 'Retry-After': '1' } });
    // Refused before the snapshot: no table was built for it, and the next call answers.
    expect(await runInDurableObject(ws(), (inst: Workspace) => inst.sqlInFlight)).toBe(0);
    expect((await answer(ali, [fx.gorevler], 'SELECT 5')).rows).toEqual([[5]]);
  });

  it('the answer signs the file addresses of its tables at answer time; a made-up address stays unsigned (N8)', async () => {
    const s = await ops(ali, fx.gorevler, [{ op: 'add', property: { name: 'Dosyalar', type: 'files' } }]);
    const [row] = await rows(ali, fx.gorevler, [{ title: 'Dosyalı', values: { [pid(s, 'Dosyalar')]: [{ name: 'plan.pdf', url: `/api/files/${fx.acik}/${'f0000000-0000-4000-8000-000000000001'}` }] } }]);
    try {
      const plain = `${ORIGIN}/api/files/${fx.acik}/f0000000-0000-4000-8000-000000000001`;
      const other = `${ORIGIN}/api/files/${fx.acik}/f0000000-0000-4000-8000-000000000002`;
      const r = await answer(ali, [fx.gorevler], `SELECT "Dosyalar", ? FROM ${T(fx.gorevler)} WHERE "Ad" = 'Dosyalı'`, [other]);
      const [files, made] = r.rows[0] as [string, string];
      const url = (JSON.parse(files) as string[])[0]!;
      expect(url.startsWith(`${plain}?`)).toBe(true);
      expect(url).toMatch(/[?&]sig=/);
      expect(made).toBe(other);
      // The table kept the unsigned address: a later answer is signed afresh.
      const again = await answer(ali, [fx.gorevler], `SELECT "Dosyalar" FROM ${T(fx.gorevler)} WHERE "Ad" = 'Dosyalı'`);
      expect((JSON.parse(again.rows[0]![0] as string) as string[])[0]).toMatch(/[?&]sig=/);
      // A file under a page bea cannot see (the hidden project): its cell drops it, and the address a
      // query rebuilds stays unsigned (R2: the snapshot's unseenHref filter on signable files).
      const hiddenFile = `${ORIGIN}/api/files/${fx.gizli}/f0000000-0000-4000-8000-000000000003`;
      const [h] = await rows(ali, fx.gorevler, [{ title: 'Gizli dosyalı', values: { [pid(s, 'Dosyalar')]: [{ name: 'gizli.pdf', url: `/api/files/${fx.gizli}/f0000000-0000-4000-8000-000000000003` }] } }]);
      try {
        const b = await answer(bea, [fx.gorevler], `SELECT "Dosyalar", ? FROM ${T(fx.gorevler)} WHERE "Ad" = 'Gizli dosyalı'`, [hiddenFile]);
        expect(b.rows).toEqual([['[]', hiddenFile]]);
      } finally {
        await send('DELETE', `/api/pages/${h.id}`, ali);
      }
    } finally {
      await send('DELETE', `/api/pages/${row.id}`, ali);
      await ops(ali, fx.gorevler, [{ op: 'delete', id: pid(s, 'Dosyalar') }]);
    }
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
      expect(await sql(ali, [fx.gorevler], q), q).toMatchObject({ status: 413, code: 'sql_too_large', params: { max: 1_000_000 } });
    }
    // The runner keeps answering afterwards.
    expect((await answer(ali, [fx.gorevler], `SELECT count(*) FROM ${g}`)).rows).toEqual([[3]]);
  });

  it('work inside one opcode at the 1 MB cap is budgeted: each hostile query stops with sql_timeout in under 1 s (P7-R95)', async () => {
    const big = (k: number, c: string) => `printf('%.*c', ${k}, '${c}')`;
    // A 1 MB value read once per row: every opcode works on the whole value.
    const perRow = (expr: string) => `WITH o AS MATERIALIZED (SELECT ${big(999000, 'a')} j), n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(${expr}) FROM o, n`;
    const loads = async () => (await diag()).loads;
    const lastRunMs = async () => (await diag()).lastRunMs;
    for (const q of [
      perRow('trim(j, \'ab\')'),
      perRow('ltrim(j, \'a\')'),
      perRow('rtrim(j)'),
      perRow('instr(j, \'b\')'),
      perRow('replace(j, \'b\', \'c\')'),
      perRow('length(j)'),
      perRow('upper(j)'),
      perRow('j LIKE \'%b\''),
      perRow('hex(substr(j, 1, 400000))'),
      perRow('quote(j)'),
      perRow('json_valid(j)'),
      // Quadratic inside SQLite, stopped by the fuel: a GLOB class, json_patch.
      `SELECT ${big(999999, 'a')} GLOB '*[${'b'.repeat(1990)}]'`,
      `WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 40000), o AS (SELECT json_group_object('k' || x, x) j FROM n) SELECT length(json_patch(j, j)) FROM o`,
      `WITH n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n LIMIT 40000), o AS (SELECT json_group_object('k' || x, x) j FROM n), p(y) AS (SELECT 1 UNION ALL SELECT y + 1 FROM p) SELECT count(json_extract(j, ${Array.from({ length: 900 }, () => "'$.k39999'").join(', ')})) FROM o, p`,
      // The re-review's override cases (N1, N2), once per row.
      perRow("replace(j, 'a', '')"),
      // R1: the largest set allowed (1 KB: 204 malformed 5-byte characters, and 256 distinct 4-byte ones) once per row.
      `WITH s(v) AS MATERIALIZED (SELECT substr(replace(printf('%.*c', 204, 'x'), 'x', cast(X'F880808080' AS text)), 1, 1020)), o(j) AS MATERIALIZED (SELECT replace(printf('%.*c', 199999, 'x'), 'x', cast(X'C080808080' AS text))), p(y) AS (SELECT 1 UNION ALL SELECT y + 1 FROM p) SELECT count(trim(j, v)) FROM o, s, p`,
      `WITH s(v) AS MATERIALIZED (SELECT (WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 255) SELECT group_concat(char(0x10000 + i * 7), '') FROM n)), o(j) AS MATERIALIZED (SELECT printf('%.*c', 249000, char(0x10000))), p(y) AS (SELECT 1 UNION ALL SELECT y + 1 FROM p) SELECT count(trim(j, v)) FROM o, s, p`,
    ]) {
      expect(await sql(ali, [fx.gorevler], q), q.slice(0, 160)).toMatchObject({ status: 503, code: 'sql_timeout' });
      // The statement's time in the runner (N7; workerd's clock moves while code runs only locally).
      expect(await lastRunMs(), q.slice(0, 160)).toBeLessThan(1000);
    }
    // A fuel trap drops the instance: the next call loads a fresh one and answers.
    await answer(ali, [fx.gorevler], 'SELECT 1');
    const before = await loads();
    expect(await sql(ali, [fx.gorevler], `SELECT ${big(999999, 'a')} GLOB '*[${'b'.repeat(1990)}]'`)).toMatchObject({ code: 'sql_timeout' });
    expect((await answer(ali, [fx.gorevler], `SELECT count(*) FROM ${T(fx.gorevler)}`)).rows).toEqual([[3]]);
    expect(await loads()).toBe(before + 1);
  });

  it('trim, instr and replace at the 1 MB cap answer in linear time, as SQLite would (P7-R95, P7-R106)', async () => {
    const big = (k: number, c: string) => `printf('%.*c', ${k}, '${c}')`;
    const lastRunMs = async () => (await diag()).lastRunMs;
    for (const [q, want] of [
      [`SELECT length(trim(${big(999999, 'a')}, ${big(1023, 'b')} || 'a'))`, 0],
      [`SELECT instr(${big(999999, 'a')}, ${big(500000, 'a')} || 'b')`, 0],
      [`SELECT length(replace(${big(999999, 'a')}, ${big(500000, 'a')} || 'b', 'c'))`, 999999],
      [`SELECT instr(${big(999998, 'a')} || 'b', 'ab')`, 999998],
      // N2: a one-byte pattern over 990,000 bytes (one match a byte), emptied.
      [`SELECT length(replace(${big(990000, 'a')}, 'a', ''))`, 0],
      // N1 within R1's 1 KB: 199,999 malformed 5-byte characters against a set of 204 of them.
      [`SELECT length(trim(replace(printf('%.*c', 199999, 'x'), 'x', cast(X'C080808080' AS text)), replace(printf('%.*c', 204, 'x'), 'x', cast(X'C080808080' AS text))))`, 0],
      // A set of one malformed 1,000-byte character trims only that character.
      [`SELECT length(trim(cast(X'C0' AS text) || replace(printf('%.*c', 999, 'x'), 'x', cast(X'80' AS text)) || 'a', cast(X'C0' AS text) || replace(printf('%.*c', 999, 'x'), 'x', cast(X'80' AS text))))`, 1],
    ] as const) {
      expect((await answer(ali, [fx.gorevler], q)).rows, q.slice(0, 120)).toEqual([[want]]);
      expect(await lastRunMs(), q.slice(0, 120)).toBeLessThan(1000);
    }
    // A one-byte pattern growing past 1 MB stops at the cap.
    expect(await sql(ali, [fx.gorevler], `SELECT replace(${big(990000, 'a')}, 'a', 'bb')`)).toMatchObject({ status: 413, code: 'sql_too_large' });
    // One replace with a match a byte holds a handful of buffers, never one per match (R2: N2's memory).
    await answer(ali, [fx.gorevler], `SELECT length(replace(${big(990000, 'a')}, 'a', 'b'))`);
    const d = await diag();
    expect(d.overrideObjects).toBeLessThanOrEqual(6);
    expect(d.overrideBytes).toBeLessThan(4 * 990_000);
    // R1: a trim set over 1 KB is refused, at once, whatever its characters (the re-review's sets included).
    for (const q of [
      `SELECT trim('a', ${big(1025, 'b')})`,
      `SELECT length(trim(replace(printf('%.*c', 199999, 'x'), 'x', cast(X'C080808080' AS text)), (WITH RECURSIVE n(i) AS (SELECT 5 UNION ALL SELECT i + 1 FROM n WHERE i < 200) SELECT group_concat(cast(X'C0' AS text) || replace(printf('%.*c', i - 1, 'x'), 'x', cast(X'80' AS text)), '') FROM n)))`,
      `SELECT length(ltrim('a', cast(X'C0' AS text) || replace(printf('%.*c', 900000, 'x'), 'x', cast(X'80' AS text))))`,
    ]) {
      expect(await sql(ali, [fx.gorevler], q), q.slice(0, 100)).toMatchObject({ status: 413, code: 'sql_too_large', params: { max: 1024 } });
      expect(await lastRunMs()).toBeLessThan(1000);
    }
    expect((await answer(ali, [fx.gorevler], `SELECT length(trim(${big(10, 'b')} || 'a', ${big(1024, 'b')}))`)).rows).toEqual([[1]]);
    const same = await answer(
      ali,
      [fx.gorevler],
      "SELECT trim('xyxaxyx','xy'), ltrim('ééa','é'), rtrim('aé é',' é'), trim(NULL), trim('a', NULL), instr('ağğb','b'), instr(x'0102', x'02'), instr(NULL,'a'), instr('abc',''), replace('aaa','a','bb'), replace(5,'','x'), replace('abc','','x'), replace(NULL,'a','b'), trim(12300, '0'), typeof(replace(5,'','x')), instr(12345, 34), replace(x'616263', 'b', 'z')",
    );
    // Measured against sql.js's own SQLite 3.54.1 functions.
    expect(same.rows).toEqual([['a', 'a', 'a', null, null, 4, 2, null, 1, 'bbbbbb', '5', 'abc', null, '123', 'text', 3, 'azc']]);
  });

  it('a row is sized from its column byte lengths before any value is read: twelve 990 KB blobs → sql_too_large (N3)', async () => {
    const r = await sql(ali, [fx.gorevler], `WITH t(b) AS MATERIALIZED (SELECT randomblob(990000)) SELECT ${Array.from({ length: 12 }, () => 'b').join(', ')} FROM t`);
    expect(r).toMatchObject({ status: 413, code: 'sql_too_large', params: { max: 1_000_000 } });
    // Refused before any value was read into JS (R2: the exact check after a read would refuse too, after 24 MB of hex).
    const d = await diag();
    expect(d.columnReads).toBe(0);
    expect(d.lastRunMs).toBeLessThan(200);
    // Under the cap the values are read: one per text or blob column.
    await answer(ali, [fx.gorevler], "SELECT 'a', x'01', 2");
    expect((await diag()).columnReads).toBe(2);
    // A blob reads as hex, its size counted twice.
    const h = await answer(ali, [fx.gorevler], "SELECT x'00ff10'");
    expect(h.rows).toEqual([['00ff10']]);
    expect(code(await sql(ali, [fx.gorevler], 'SELECT randomblob(600000)'))).toBe('sql_too_large');
  });

  it('column names count toward the 1 MB answer (R3)', async () => {
    const name = 'x'.repeat(1200);
    const r = await sql(ali, [fx.gorevler], `WITH t("${name}") AS (SELECT 1) SELECT ${Array.from({ length: 900 }, () => '*').join(', ')} FROM t`);
    expect(r).toMatchObject({ status: 413, code: 'sql_too_large', params: { max: 1_000_000 } });
    expect((await diag()).columnReads).toBe(0);
  });

  it('a result larger than 1 MB stops early with has_more; the cap counts UTF-8 bytes (F8)', async () => {
    const r = await answer(ali, [fx.gorevler], "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 100) SELECT x, printf('%.*c', 20000, 'x') FROM c");
    expect(r.rows.length).toBeLessThan(100);
    expect(r.has_more).toBe(true);
    expect(JSON.stringify(r.rows).length).toBeLessThanOrEqual(1_000_000);
    // 30,000 'ğ' a row: 60 KB of UTF-8, 30,000 characters.
    const tr = await answer(ali, [fx.gorevler], "WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 100) SELECT printf('%.*c', 30000, 'ğ') FROM c");
    expect(tr.has_more).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(tr.rows)).length).toBeLessThanOrEqual(1_000_000);
    expect(tr.rows.length).toBe(16);
  });

  it('a query longer than 20,000 characters or with more than 100 params → invalid_request', async () => {
    expect(code(await sql(ali, [fx.gorevler], `SELECT 1 -- ${'x'.repeat(20_000)}`))).toBe('invalid_request');
    expect(code(await sql(ali, [fx.gorevler], 'SELECT ?', Array.from({ length: 101 }, () => 1)))).toBe('invalid_request');
    expect(code(await sql(ali, [fx.gorevler], 'SELECT ?', [{ a: 1 }]))).toBe('sql_invalid');
  });

  it('no storage row is written by a query', async () => {
    const size = async () => {
      const d = await diag();
      return { size: d.databaseSize, tables: d.storedTables };
    };
    await answer(ali, [fx.gorevler], 'SELECT 1');
    const before = await size();
    await answer(ali, [fx.gorevler, fx.projeler], `SELECT count(*) FROM ${T(fx.gorevler)}, ${T(fx.projeler)}`);
    await sql(ali, [fx.gorevler], 'WITH c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c');
    expect(await size()).toEqual(before);
    expect(before.tables).toEqual([]);
  });
});

describe('the ernation-sql Worker (P7-R110)', () => {
  it('is its own script: the SqlRunner class and a 404 fetch, nothing of the main Worker', async () => {
    const mod = await import('../src/sql/index');
    expect(Object.keys(mod).sort()).toEqual(['SqlRunner', 'default']);
    const res = await mod.default.fetch();
    expect(res.status).toBe(404);
    // The main Worker no longer exports it; its binding names the other script.
    const main = await import('../src/index');
    expect(Object.keys(main)).not.toContain('SqlRunner');
  });

  it('the deployed SqlRunner has no test methods, and no binding or variable adds them (S1)', async () => {
    const { SqlRunner } = await import('../src/sql/runner');
    // Only `run` is an RPC method of the production class; the tests' subclass adds the others.
    expect(Object.getOwnPropertyNames(SqlRunner.prototype).sort()).toEqual(['constructor', 'run']);
    const entry = await import('../src/sql/index');
    expect(entry.SqlRunner).toBe(SqlRunner);
    // Not inherited either, so no binding or variable can switch them on: they do not exist there.
    expect('diagnostics' in SqlRunner.prototype || 'configure' in SqlRunner.prototype).toBe(false);
    // The tests' subclass has them.
    expect(typeof (await diag()).loads).toBe('number');
  });

  it('a call of another RPC version is refused clearly (S5)', async () => {
    const r = JSON.parse(await runnerOf(ali).run(call('SELECT 1', [], SQL_RPC_VERSION + 1)));
    expect(r.error.code).toBe('sql_unavailable');
    expect(r.error.message).toContain(`version ${SQL_RPC_VERSION + 1}`);
    expect(r.error.message).toContain(`speaks ${SQL_RPC_VERSION}`);
    // The positional call of an older main Worker (no `v`) is refused the same way.
    const old = JSON.parse(await (runnerOf(ali).run as unknown as (...a: unknown[]) => Promise<string>)([], [], 'SELECT 1', []));
    expect(old.error.code).toBe('sql_unavailable');
    expect(JSON.parse(await runnerOf(ali).run(call('SELECT 1'))).rows).toEqual([[1]]);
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
