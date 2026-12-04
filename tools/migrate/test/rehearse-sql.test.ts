import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportTables, LOCAL_STATE, parseAudit, REHEARSAL_D1, rehearseSql, type AuditLine } from '../src/rehearse-sql';
import { runDir } from '../src/run-dir';

// Plan 8 Task 12 (F23): `migrate rehearse-sql` copies the local rehearsal's D1 table by table into the
// run folder and judges the worker audit's statements. The audit itself is stubbed here (its own test
// is worker/test/planner-audit.test.ts); the D1 is a small SQLite file made by the test.

const RUNS = join(import.meta.dirname, '..', '.runs');
let base: string;
let dir: string;

beforeEach(async () => {
  await mkdir(RUNS, { recursive: true });
  base = await mkdtemp(join(RUNS, 'rehearse-'));
  dir = runDir('r', base);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

/** A miniflare-shaped local state with a tiny ErNation-like D1. */
function localState(): string {
  const folder = join(dir, LOCAL_STATE, 'v3', 'd1', 'miniflare-D1DatabaseObject');
  mkdirSync(folder, { recursive: true });
  new DatabaseSync(join(folder, 'metadata.sqlite')).close();
  const db = new DatabaseSync(join(folder, 'abc123.sqlite'));
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT);
    CREATE TABLE pages (id TEXT PRIMARY KEY, parent_id TEXT, created_by TEXT REFERENCES users (id), title TEXT);
    CREATE TABLE databases (page_id TEXT PRIMARY KEY);
    CREATE TABLE history (id TEXT PRIMARY KEY, page_id TEXT REFERENCES pages (id), snapshot BLOB);
    CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, user_id TEXT);
    CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT);
    CREATE VIRTUAL TABLE pages_fts USING fts5(title);
    INSERT INTO users VALUES ('u1', 'ayse@ernation.test');
    INSERT INTO pages VALUES ('p1', NULL, 'u1', 'Kök'), ('p2', 'p1', 'u1', 'Alt');
    INSERT INTO history VALUES ('h1', 'p1', x'1f8b00ff');
    INSERT INTO sessions VALUES ('gizli-ozet', 'u1');
    INSERT INTO pages_fts (title) VALUES ('Kök');
  `);
  db.close();
  return join(dir, LOCAL_STATE);
}

const line = (l: Partial<AuditLine>) => `stdout | test/planner-audit.test.ts\nPLANNER_AUDIT ${JSON.stringify({ path: 'share', statement: 1, sql: 'SELECT 1', rowsRead: 10, subtree: 100, limit: 2400, status: 200, ...l })}`;

describe('rehearse-sql', () => {
  it('exports the rehearsal D1 table by table, parents first, without FTS, migration or credential tables', async () => {
    const state = localState();
    const out = join(dir, REHEARSAL_D1);
    const tables = await exportTables(join(state, 'v3', 'd1', 'miniflare-D1DatabaseObject', 'abc123.sqlite'), out);
    expect(tables).toEqual(['databases', 'users', 'pages', 'history']);
    expect(readdirSync(out).sort()).toEqual(['000-databases.json', '001-users.json', '002-pages.json', '003-history.json']);
    const history = JSON.parse(readFileSync(join(out, '003-history.json'), 'utf8')) as { columns: string[]; blob: string[]; rows: unknown[][] };
    expect(history).toEqual({ table: 'history', columns: ['id', 'page_id', 'snapshot'], blob: ['snapshot'], rows: [['h1', 'p1', '1f8b00ff']] });
    expect(readdirSync(out).join(' ')).not.toContain('session');
  });

  it('a statement reading more than its limit fails with its name', async () => {
    localState();
    const logged: string[] = [];
    const output = [line({}), line({ path: 'move', statement: 7, sql: 'WITH RECURSIVE sub(id) AS (…) UPDATE pages', rowsRead: 5000, subtree: 100, limit: 2400 })].join('\n');
    const r = await rehearseSql({ dir, runAudit: async (folder) => (expect(folder).toBe(join(dir, REHEARSAL_D1)), { code: 1, output }), log: (l) => logged.push(l) });
    expect(r.exitCode).toBe(1);
    expect(r.over.map((l) => `${l.path} #${l.statement}`)).toEqual(['move #7']);
    expect(logged.join('\n')).toContain('move #7: 5000 satır okundu, alt ağaç 100, sınır 2400 — WITH RECURSIVE sub(id) AS (…) UPDATE pages');
    // Each statement's rows read is printed against its subtree, and kept in the report.
    expect(logged.join('\n')).toContain('share #1: 10 satır okundu, alt ağaç 100');
    expect(JSON.parse(readFileSync(join(dir, 'report', 'planner-audit.json'), 'utf8')).over).toHaveLength(1);
  });

  it('every statement within its limit and a passing audit exit 0', async () => {
    localState();
    const r = await rehearseSql({ dir, runAudit: async () => ({ code: 0, output: line({}) }), log: () => {} });
    expect(r.exitCode).toBe(0);
  });

  it('an audit that printed nothing, or failed for another reason, exits 1', async () => {
    localState();
    expect((await rehearseSql({ dir, runAudit: async () => ({ code: 1, output: 'Error: boom' }), log: () => {} })).exitCode).toBe(1);
    expect((await rehearseSql({ dir, runAudit: async () => ({ code: 1, output: line({}) }), log: () => {} })).exitCode).toBe(1);
  });

  it('no local rehearsal state is a clear error', async () => {
    await expect(rehearseSql({ dir, runAudit: async () => ({ code: 0, output: '' }), log: () => {} })).rejects.toMatchObject({ code: 'rehearsal_d1_missing' });
  });

  it('parseAudit ignores lines that are not the audit’s', () => {
    expect(parseAudit(`x\nPLANNER_AUDIT {bad\n${line({ statement: 3 })}`).map((l) => l.statement)).toEqual([3]);
  });
});
