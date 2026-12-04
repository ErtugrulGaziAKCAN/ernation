// `migrate rehearse-sql --run <name>` (Plan 8 Task 12, F23): the planner-trap audit on the full local
// rehearsal's own data. The local Worker of the rehearsal keeps its D1 under `<run>/local-state`
// (`wrangler dev --persist-to`, docs/TASIMA.md §2); this command copies that D1's tables, one JSON file
// each in foreign-key order, into `<run>/rehearsal-d1/` (the private run folder: it is the team's
// content), then runs the worker's audit (`npm run test:planner-audit -w worker`) with
// PLANNER_AUDIT_D1 pointing there. The audit seeds its D1 from the files, rebuilds the FTS index (as
// P6-R54) and prints one `PLANNER_AUDIT {json}` line a statement: its path, number, the SQL's start,
// rows read, the subtree it walked and its limit. Every line is printed here; any statement over its
// limit is named and the command exits 1. FTS tables (virtual, rebuilt by the audit), D1's and
// miniflare's own tables and tables of credential hashes (sessions, tokens, keys) are not copied.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { MigrateError } from './config';
import { writePrivate } from './extract/walk';

export const REHEARSAL_D1 = 'rehearsal-d1';
export const LOCAL_STATE = 'local-state';
export const AUDIT_REPORT = 'planner-audit.json';
const AUDIT_LINE = 'PLANNER_AUDIT ';

export type AuditLine = { path: string; statement: number; sql: string; rowsRead: number; subtree: number; limit: number; status?: number };
export type AuditRun = (folder: string) => Promise<{ code: number; output: string }>;

export type RehearseCtx = {
  dir: string;
  /** The rehearsal Worker's persisted state (`wrangler dev --persist-to`); default `<run>/local-state`. */
  state?: string;
  /** Runs the worker audit on the exported folder (tests stub it). */
  runAudit?: AuditRun;
  log: (line: string) => void;
};

export type RehearseResult = { exitCode: number; tables: string[]; lines: AuditLine[]; over: AuditLine[] };

/** The rehearsal's D1: the miniflare SQLite file under `<state>/v3/d1/` that holds ErNation's tables (pages, databases). */
export function findD1File(state: string): string {
  const folder = join(state, 'v3', 'd1', 'miniflare-D1DatabaseObject');
  if (!existsSync(folder)) throw new MigrateError('rehearsal_d1_missing', `Yerel provanın D1'i yok: ${folder}. Yerel Worker'ı --persist-to "${state}" ile çalıştırıp yükleyin (docs/TASIMA.md §2).`);
  for (const f of readdirSync(folder).sort()) {
    if (!f.endsWith('.sqlite') || f === 'metadata.sqlite') continue;
    const db = new DatabaseSync(join(folder, f), { readOnly: true });
    try {
      const has = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('pages', 'databases')`).get() as { n: number };
      if (has.n === 2) return join(folder, f);
    } finally {
      db.close();
    }
  }
  throw new MigrateError('rehearsal_d1_missing', `${folder} içinde ErNation D1'i (pages, databases) yok.`);
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Tables the audit does not need and whose rows are credential hashes. */
const CREDENTIAL_COLUMNS = /^(token_hash|key_hash|code_hash|secret_hash)$/;

/**
 * Every ordinary table of the SQLite file into `<out>/<nnn>-<table>.json` (`{ table, columns, blob,
 * rows }`, rows as arrays, BLOB values as hex), parents before the tables that reference them.
 * Returns the tables written, in that order.
 */
export async function exportTables(sqlitePath: string, out: string): Promise<string[]> {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const all = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table'`).all() as { name: string; sql: string | null }[];
    const virtual = all.filter((t) => /^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(t.sql ?? '')).map((t) => t.name);
    const shadow = (name: string) => virtual.some((v) => name.startsWith(`${v}_`));
    const tables = all
      .map((t) => t.name)
      .filter((n) => !n.startsWith('sqlite_') && !n.startsWith('_cf_') && n !== 'd1_migrations' && !virtual.includes(n) && !shadow(n))
      .filter((n) => !(db.prepare(`SELECT name FROM pragma_table_info(?)`).all(n) as { name: string }[]).some((c) => CREDENTIAL_COLUMNS.test(c.name)))
      .sort();
    // Parents first (foreign keys); a cycle keeps the names' order.
    const deps = new Map(tables.map((t) => [t, new Set((db.prepare(`SELECT "table" AS t FROM pragma_foreign_key_list(?)`).all(t) as { t: string }[]).map((r) => r.t).filter((x) => x !== t && tables.includes(x)))]));
    const order: string[] = [];
    const placed = new Set<string>();
    while (order.length < tables.length) {
      const next = tables.find((t) => !placed.has(t) && [...deps.get(t)!].every((d) => placed.has(d))) ?? tables.find((t) => !placed.has(t))!;
      order.push(next);
      placed.add(next);
    }
    for (const [i, table] of order.entries()) {
      const columns = (db.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(table) as { name: string }[]).map((c) => c.name);
      const rows = db.prepare(`SELECT ${columns.map(quote).join(', ')} FROM ${quote(table)}`).all() as Record<string, unknown>[];
      const blob = columns.filter((c) => rows.some((r) => r[c] instanceof Uint8Array));
      const out_ = rows.map((r) => columns.map((c) => (r[c] instanceof Uint8Array ? Buffer.from(r[c] as Uint8Array).toString('hex') : r[c] ?? null)));
      await writePrivate(join(out, `${String(i).padStart(3, '0')}-${table}.json`), JSON.stringify({ table, columns, blob, rows: out_ }));
    }
    return order;
  } finally {
    db.close();
  }
}

/** The audit's lines from its output (vitest prints them as the test's stdout). */
export function parseAudit(output: string): AuditLine[] {
  const out: AuditLine[] = [];
  for (const raw of output.split('\n')) {
    const at = raw.indexOf(AUDIT_LINE);
    if (at < 0) continue;
    try {
      const v = JSON.parse(raw.slice(at + AUDIT_LINE.length)) as AuditLine;
      if (typeof v.path === 'string' && Number.isFinite(v.rowsRead) && Number.isFinite(v.limit)) out.push(v);
    } catch {
      // Not one of the audit's lines.
    }
  }
  return out;
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** `npm run test:planner-audit -w worker` with PLANNER_AUDIT_D1, its output collected (and shown as it comes). */
export const runWorkerAudit: AuditRun = (folder) =>
  new Promise((done, fail) => {
    const child = spawn('npm', ['run', 'test:planner-audit', '-w', 'worker'], { cwd: REPO_ROOT, env: { ...process.env, PLANNER_AUDIT_D1: folder }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (b: Buffer) => (output += b.toString('utf8')));
    child.stderr.on('data', (b: Buffer) => (output += b.toString('utf8')));
    child.on('error', fail);
    child.on('close', (code) => done({ code: code ?? 1, output }));
  });

const label = (l: AuditLine) => `${l.path} #${l.statement}: ${l.rowsRead} satır okundu, alt ağaç ${l.subtree}, sınır ${l.limit} — ${l.sql}`;

export async function rehearseSql(ctx: RehearseCtx): Promise<RehearseResult> {
  const state = ctx.state ?? join(ctx.dir, LOCAL_STATE);
  const out = join(ctx.dir, REHEARSAL_D1);
  const tables = await exportTables(findD1File(state), out);
  ctx.log(`${tables.length} tablo ${out} klasörüne yazıldı; denetim çalışıyor (npm run test:planner-audit -w worker)…`);
  const audit = await (ctx.runAudit ?? runWorkerAudit)(out);
  const lines = parseAudit(audit.output);
  for (const l of lines) ctx.log(label(l));
  const over = lines.filter((l) => l.rowsRead > l.limit);
  await mkdir(join(ctx.dir, 'report'), { recursive: true, mode: 0o700 });
  await writePrivate(join(ctx.dir, 'report', AUDIT_REPORT), `${JSON.stringify({ tables, lines, over, exit: audit.code }, null, 2)}\n`);
  if (lines.length === 0) {
    ctx.log(`Denetim satır yazmadı (çıkış ${audit.code}); çıktısı:\n${audit.output.slice(-4000)}`);
    return { exitCode: 1, tables, lines, over };
  }
  if (over.length > 0) {
    ctx.log(`Sınırı aşan ${over.length} ifade (planlayıcı tuzağı: yeni bir görevde \`+\` ipucuyla düzeltilir, canlı yüklemeden önce):`);
    for (const l of over) ctx.log(`  ${label(l)}`);
    return { exitCode: 1, tables, lines, over };
  }
  if (audit.code !== 0) {
    ctx.log(`Denetim ${audit.code} koduyla bitti; çıktısının sonu:\n${audit.output.slice(-4000)}`);
    return { exitCode: 1, tables, lines, over };
  }
  ctx.log(`${lines.length} ifadenin hepsi sınırının içinde.`);
  return { exitCode: 0, tables, lines, over };
}
