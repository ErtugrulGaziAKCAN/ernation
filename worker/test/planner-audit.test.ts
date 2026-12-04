import { pickAddressDb, pickSmallDb, pickSmallTree, type DbCandidate, type TreeCandidate } from './planner-audit-targets';
import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { ALL_CAPABILITIES, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AuthUser } from '../src/auth/session';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import worker from '../src/index';
import { runTool } from '../src/mcp/tools';
import { PURGE_MAX_PAGES } from '../src/pages/write';
import { b64url, bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';

// The planner-trap audit (Plan 8 Task 12, F23; P4-R83 I2): every path that runs a recursive statement
// is run once on the largest subtree, through countingDb, and every statement it runs must read at
// most 3 × the pages of the subtree it walks. A trap (SQLite leaving the walk for the acl_id or
// trashed_at index and reading thousands of rows a row, as P4-R83 found) reads far more and fails
// here; the fix is a unary `+` on the column that pulled the planner off the walk.
//
// The D1 is an invented 10,000-row, 60-page fixture (CI), or — with PLANNER_AUDIT_D1 set by
// `migrate rehearse-sql` — the full local rehearsal's tables (vitest.config.ts reads the folder into
// the PLANNER_AUDIT_SEED binding). Each statement is printed as one `PLANNER_AUDIT {json}` line
// (path, statement number, the SQL's start, rows read, subtree), which rehearse-sql reads.

const e = env as unknown as Env & { PLANNER_AUDIT_SEED?: string[] };
const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
/**
 * Rows a statement may read per page of the subtree its path walks. Measured on this fixture
 * (2026-12-04): a plain recursive walk reads 4–5 rows a page in D1's count (the parent index entry,
 * the row, the queue and UNION's dedupe), a walk that updates 7–8, the change rows it inserts ~10.
 * A planner trap reads hundreds to thousands a page (P4-R83 I2: ~5,000 a row of a 3,000-row database).
 * 16 leaves a correct path room on real data (review round 1: on the fixture the move reads 10 a
 * page, 63 % of this limit); a path that trips it is looked at per page before any hint is added.
 */
const FACTOR = 16;
/**
 * Rows any request may read whatever its subtree (session, the caller's ACLs, rank checks): the
 * limit of a small subtree. A statement that reads the whole workspace on a small subtree is a trap.
 */
const FLOOR = 200;
/** A statement over this limit is a trap: FACTOR × max(subtree, FLOOR) rows read. */
const limitFor = (subtree: number) => FACTOR * Math.max(subtree, FLOOR);
/**
 * Rows a whole path (all its statements) may read: PATH_FACTOR × max(subtree, FLOOR). Pinned from the
 * fixture (2026-12-04, review round 1): a move of the largest subtree under a page reads ~54 a page in
 * all (six walks of ~10), the heaviest; share, reset, trash and restore 15–18; copies ~22.
 */
const PATH_FACTOR = 80;
/** Databases with fewer rows say nothing about a scan: the small database has at least this many. */
const SMALL_DB_MIN_ROWS = 20;
/** Rows of the invented fixture: the big database's and the small one's (the small one fits a duplicate). */
const BIG_ROWS = 9_500;
const SMALL_ROWS = 500;
/** Plain pages of the invented fixture besides its two databases (60 pages in all). */
const PLAIN_PAGES = 58;
const DUPLICATE_LIMIT = 700;

type Measured = { path: string; subtree: number; status: number; expected: number[]; statements: { sql: string; rowsRead: number }[] };
const results: Measured[] = [];

let owner: Who;
let guest: Who;
let token: AuthUser;
/** What the audit runs on, found by the same SQL in both modes. */
const t = { hostPage: '', hostRow: '', root: '', subtree: 0, small: '', depth: 0, bigDb: '', bigRows: 0, smallDb: '', smallRows: 0, smallPage: '', smallPageSize: 0, deepest: '', address: '', moveTo: '' };

const uuidSql = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;

/** Pages in the subtree of `id`, itself included. */
async function subtreeSize(id: string): Promise<number> {
  return (await e.DB.prepare(
    `WITH RECURSIVE sub(id) AS (SELECT ?1 UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database'))
     SELECT COUNT(*) AS n FROM sub`,
  ).bind(id).first<number>('n'))!;
}

/** The invented fixture: a closed teamspace, 58 pages in a tree under one root, a 9,500-row and a 500-row database. */
async function seedFixture(): Promise<void> {
  owner = await bootstrapOwner('sahip@denetim.test');
  const ts = await createTeamspace(owner, 'Denetim', 'closed');
  const root = await insertPage({ title: 'Kök', createdBy: owner.id, teamspace: ts });
  // Five branches of eleven pages, two deep: 1 + 5 + 5 × 10 + 2 = 58.
  const plain = [root];
  let deep = root;
  for (let b = 0; b < 5; b++) {
    const branch = await insertPage({ title: `Dal ${b}`, createdBy: owner.id, parent: root });
    plain.push(branch);
    for (let i = 0; i < 10; i++) plain.push(await insertPage({ title: `Yaprak ${b}.${i}`, createdBy: owner.id, parent: branch }));
  }
  for (let d = 0; d < 2; d++) plain.push((deep = await insertPage({ title: `Derin ${d}`, createdBy: owner.id, parent: plain.at(-1)! })));
  expect(plain).toHaveLength(PLAIN_PAGES);
  const database = async (parent: string, title: string, prefix: string, n: number) => {
    const res = await send('POST', '/api/databases', owner, {
      parent: { kind: 'page', id: parent },
      title,
      properties: [{ name: 'Puan', type: 'number' }, { name: 'Kod', type: 'unique_id', config: { prefix } }],
    });
    expect(res.status).toBe(201);
    const out = (await res.json()) as { page: { id: string }; database: { schema: Schema } };
    const db = out.page.id;
    const puan = out.database.schema.properties.find((p) => p.name === 'Puan')!.id;
    const parent_ = await e.DB.prepare('SELECT space_kind, space_id, acl_id FROM pages WHERE id = ?').bind(db).first<{ space_kind: string; space_id: string; acl_id: string }>();
    await e.DB.batch([
      e.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, props, unique_num)
         SELECT ${uuidSql}, ?2, 'database', 'row', ?3, ?4, ?5, 'Satır ' || i, 'satir ' || i, '', ?6, ?7, ?6, ?7, json_object(?8, i % 97), i FROM n`,
      ).bind(n, db, parent_!.space_kind, parent_!.space_id, parent_!.acl_id, owner.id, Date.now(), puan),
      e.DB.prepare('UPDATE databases SET next_unique_id = ?2 WHERE page_id = ?1').bind(db, n + 1),
    ]);
    return { db, puan };
  };
  // The big one sits deep (its rows are the deepest pages), the small one under a branch.
  await database(deep, 'Büyük', 'DNT', BIG_ROWS);
  await database(plain[1]!, 'Küçük', 'KCK', SMALL_ROWS);
}

/**
 * The rehearsal's tables (PLANNER_AUDIT_SEED: `migrate rehearse-sql`'s files, one a table, parents
 * first) over the migrated empty D1, then the FTS index rebuilt (P6-R54).
 */
async function seedRehearsal(files: string[]): Promise<void> {
  for (const text of files) {
    const t = JSON.parse(text) as { table: string; columns: string[]; blob: string[]; rows: unknown[][] };
    if (t.rows.length === 0) continue;
    const cols = t.columns.map((c) => `"${c.replaceAll('"', '""')}"`).join(', ');
    // BLOB values travel as hex (rehearse-sql's export).
    const picks = t.columns.map((c, i) => (t.blob.includes(c) ? `unhex(j.value ->> '$[${i}]')` : `j.value ->> '$[${i}]'`)).join(', ');
    // ~512 KB of JSON a statement (D1 binds up to 1 MB a parameter).
    let part: unknown[][] = [];
    let bytes = 0;
    const flush = async () => {
      if (part.length === 0) return;
      await e.DB.prepare(`INSERT OR REPLACE INTO "${t.table}" (${cols}) SELECT ${picks} FROM json_each(?1) j`).bind(JSON.stringify(part)).run();
      part = [];
      bytes = 0;
    };
    for (const row of t.rows) {
      const size = JSON.stringify(row).length;
      if (bytes + size > 512_000) await flush();
      part.push(row);
      bytes += size;
    }
    await flush();
  }
  await e.DB.prepare(`INSERT INTO pages_fts (pages_fts) VALUES ('rebuild')`).run();
  // The run's lock is gone after close: the audit writes the imported pages as people will.
  await e.DB.prepare('UPDATE pages SET import_run = NULL WHERE import_run IS NOT NULL').run();
  const ownerId = await e.DB.prepare(`SELECT id FROM users WHERE role = 'owner' AND disabled_at IS NULL ORDER BY created_at LIMIT 1`).first<string>('id');
  if (!ownerId) throw new Error('the rehearsal has no owner');
  // A session token has the shape the cookie check wants (32 random bytes, base64url).
  const session = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  await e.DB.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen_at, client) VALUES (?1, ?2, ?3, ?4, ?3, ?5)')
    .bind(await sha256Hex(session), ownerId, now, now + 86_400_000, 'web').run();
  owner = { id: ownerId, role: 'owner', cookie: `ern_session=${session}` };
}

/** The largest top-level subtree and the targets inside it. */
async function findTargets(): Promise<void> {
  const tops = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_kind IN ('teamspace', 'private') AND trashed_at IS NULL AND kind <> 'row'`).all<{ id: string }>()).results;
  for (const { id } of tops) {
    const n = await subtreeSize(id);
    if (n > t.subtree) [t.root, t.subtree] = [id, n];
  }
  const inside = `WITH RECURSIVE sub(id, depth) AS (SELECT ?1, 0 UNION SELECT c.id, sub.depth + 1 FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database'))`;
  const dbs = (await e.DB.prepare(
    `${inside} SELECT d.page_id AS id, d.uid_prefix AS prefix, (SELECT COUNT(*) FROM pages r WHERE r.parent_id = d.page_id AND r.kind = 'row' AND r.trashed_at IS NULL) AS n
     FROM databases d WHERE d.page_id IN (SELECT id FROM sub) ORDER BY n DESC`,
  ).bind(t.root).all<{ id: string; prefix: string | null; n: number }>()).results;
  if (dbs[0]) [t.bigDb, t.bigRows] = [dbs[0].id, dbs[0].n];
  // The smallest database with enough rows: its limit stays far under the workspace, so a statement
  // that scans the workspace shows there (review round 1, finding 7). Real data may have none in range:
  // pickSmallDb falls back to the smallest other database.
  const small = pickSmallDb(dbs, t.bigDb, SMALL_DB_MIN_ROWS, DUPLICATE_LIMIT);
  if (small) [t.smallDb, t.smallRows] = [small.id, small.n];
  // One row by its address: the largest database with a unique-ID prefix, anywhere in the workspace when
  // the audited subtree has none (rehearsal 2026-12-04), else one the audit makes (below).
  const withPrefix = pickAddressDb(dbs) ?? pickAddressDb((await e.DB.prepare(
    `SELECT d.page_id AS id, d.uid_prefix AS prefix, (SELECT COUNT(*) FROM pages r WHERE r.parent_id = d.page_id AND r.kind = 'row' AND r.trashed_at IS NULL) AS n
     FROM databases d WHERE d.uid_prefix IS NOT NULL AND d.page_id <> ?1`,
  ).bind(t.bigDb).all<DbCandidate>()).results);
  if (withPrefix) {
    const num = await e.DB.prepare(`SELECT unique_num FROM pages WHERE parent_id = ?1 AND kind = 'row' AND unique_num IS NOT NULL AND trashed_at IS NULL ORDER BY unique_num DESC LIMIT 1`).bind(withPrefix.id).first<number>('unique_num');
    if (num !== null) t.address = `${withPrefix.prefix}-${num}`;
  }
  if (!t.address) t.address = await seedAddress();
  const deepest = (await e.DB.prepare(`${inside} SELECT id, depth FROM sub ORDER BY depth DESC LIMIT 1`).bind(t.root).first<{ id: string; depth: number }>())!;
  [t.deepest, t.depth] = [deepest.id, deepest.depth + 1];
  const pagesIn = (await e.DB.prepare(`${inside} SELECT s.id FROM sub s JOIN pages p ON p.id = s.id WHERE p.kind = 'page' AND s.id <> ?1`).bind(t.root).all<{ id: string }>()).results;
  const trees: TreeCandidate[] = [];
  for (const { id } of pagesIn) {
    const n = await subtreeSize(id);
    trees.push({ id, n });
    if (n > t.smallPageSize && n <= DUPLICATE_LIMIT) [t.smallPage, t.smallPageSize] = [id, n];
  }
  // The small tree: a page with a few pages under it, outside the largest database's way (the duplicate's
  // page is not it). Real data has fewer shapes than the fixture: pickSmallTree falls back, in order.
  const small_ = pickSmallTree(trees, FLOOR, t.smallPage);
  if (small_) t.small = small_.id;
}

/** A database with a unique-ID prefix and one row, made outside the audited subtree: the address the audit resolves. */
async function seedAddress(): Promise<string> {
  const taken = new Set((await e.DB.prepare('SELECT uid_prefix FROM databases WHERE uid_prefix IS NOT NULL').all<{ uid_prefix: string }>()).results.map((r) => r.uid_prefix));
  const prefix = [...Array(200).keys()].map((i) => `Z${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`).find((p) => !taken.has(p));
  expect(prefix, 'a free unique-ID prefix').toBeTruthy();
  const res = await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: t.moveTo }, title: 'Adres tablosu', properties: [{ name: 'Kod', type: 'unique_id', config: { prefix } }] });
  expect(res.status, await res.clone().text()).toBe(201);
  const db = ((await res.json()) as { page: { id: string } }).page.id;
  expect((await send('POST', `/api/databases/${db}/rows`, owner, { rows: [{ title: 'Adres satırı' }] })).status).toBe(201);
  const num = await e.DB.prepare(`SELECT unique_num FROM pages WHERE parent_id = ?1 AND kind = 'row' ORDER BY unique_num DESC LIMIT 1`).bind(db).first<number>('unique_num');
  expect(num, 'the seeded row has a unique id').not.toBeNull();
  return `${prefix}-${num}`;
}

/** One request through the real Worker with every D1 statement it and the Workspace DO run counted. */
async function measured(path: string, subtree: number, method: string, url: string, body?: unknown, expected: number[] = [200, 201]): Promise<Measured> {
  const counting = countingDb(e.DB);
  const swap = (db: D1Database) =>
    runInDurableObject(ws(), (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      holder.env = { ...holder.env, DB: db };
    });
  await swap(counting.db);
  let status = 0;
  try {
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(ORIGIN + url, {
        method,
        headers: { cookie: owner.cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      { ...e, DB: counting.db } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    status = res.status;
    await res.arrayBuffer();
  } finally {
    await swap(e.DB);
  }
  return record(path, subtree, status, counting.statements(), expected);
}

function record(path: string, subtree: number, status: number, statements: { sql: string; rowsRead: number }[], expected: number[] = [200, 201]): Measured {
  const m: Measured = { path, subtree, status, expected, statements: statements.map((s) => ({ sql: s.sql, rowsRead: s.rowsRead })) };
  m.statements.forEach((s, i) => {
    console.log(`PLANNER_AUDIT ${JSON.stringify({ path, statement: i + 1, sql: s.sql.replace(/\s+/g, ' ').trim().slice(0, 160), rowsRead: s.rowsRead, subtree, limit: limitFor(subtree), status })}`);
  });
  results.push(m);
  return m;
}

/** A version of database `db` to restore: a value written through the DO and snapshotted. */
async function versionOf(db: string): Promise<string | null> {
  const schema = JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema'))!) as Schema;
  const numberProp = schema.properties.find((p) => p.type === 'number')?.id;
  const row = await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ?1 AND kind = 'row' AND trashed_at IS NULL LIMIT 1`).bind(db).first<string>('id');
  if (!row || !numberProp) return null;
  const res = await send('PATCH', `/api/pages/${row}/properties`, owner, { values: { [numberProp]: 4242 } });
  expect(res.status, await res.clone().text()).toBe(200);
  await runInDurableObject(ws(), async (inst: Workspace, state) => {
    state.storage.sql.exec('UPDATE snapshot_due SET first_at = 0, last_at = 0');
    await inst.alarm();
  });
  const list = (await (await send('GET', `/api/pages/${db}/history`, owner)).json()) as { versions: { id: string }[] };
  return list.versions[0]?.id ?? null;
}

/** The database paths on `db` (its rows + 1 the subtree): schema-ops reach, then a version restore with rows trashed and added since. */
async function databasePaths(label: string, db: string, rows: number): Promise<void> {
  const schema = JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(db).first<string>('schema'))!) as Schema;
  const prop = schema.properties.find((p) => p.type !== 'title')?.id ?? 'title';
  await measured(`${label}: schema-ops reach`, rows + 1, 'PATCH', `/api/databases/${db}/schema`, { ops: [{ op: 'update', id: prop, name: `Denetim ${crypto.randomUUID().slice(0, 8)}` }] });
  const vid = await versionOf(db);
  if (!vid) return;
  const live = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ?1 AND kind = 'row' AND trashed_at IS NULL LIMIT 3`).bind(db).all<{ id: string }>()).results;
  for (const r of live) expect((await send('DELETE', `/api/pages/${r.id}`, owner)).status).toBe(200);
  expect((await send('POST', `/api/databases/${db}/rows`, owner, { rows: [{ title: 'Sonradan 1' }, { title: 'Sonradan 2' }] })).status).toBe(201);
  await measured(`${label}: version restore`, rows + 1, 'POST', `/api/pages/${db}/history/${vid}/restore`, {});
}

beforeAll(async () => {
  if (e.PLANNER_AUDIT_SEED?.length) await seedRehearsal(e.PLANNER_AUDIT_SEED);
  else await seedFixture();
  guest = await newUser(owner, `misafir-${crypto.randomUUID().slice(0, 8)}@denetim.test`, 'member');
  t.moveTo = await createTeamspace(owner, `Taşıma hedefi ${crypto.randomUUID().slice(0, 8)}`, 'closed');
  // Hosts outside every audited subtree: a page and a database row to move subtrees under.
  t.hostPage = (await (await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: t.moveTo }, title: 'Taşıma evi' })).json() as { page: { id: string } }).page.id;
  const hostDb = (await (await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: t.moveTo }, title: 'Taşıma tablosu', properties: [] })).json() as { page: { id: string } }).page.id;
  t.hostRow = (await (await send('POST', `/api/databases/${hostDb}/rows`, owner, { rows: [{ title: 'Ev satırı' }] })).json() as { rows: { id: string }[] }).rows[0]!.id;
  await findTargets();
  token = { id: owner.id, email: 'sahip@denetim.test', name: 'Sahip', role: 'owner', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: 't:denetim', label: 'Denetim' } };
}, 600_000);

/**
 * A row's own paths on database `db` (review round 1, finding 1): trash, restore, and trash then the
 * delete for good (its sub-items walk, the `backAgain` read). The row has a page under it.
 */
async function rowPaths(label: string, db: string): Promise<void> {
  const row = await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ?1 AND kind = 'row' AND trashed_at IS NULL LIMIT 1`).bind(db).first<string>('id');
  expect(row, `${label}: no row`).toBeTruthy();
  await insertPage({ title: 'Satırın alt sayfası', createdBy: owner.id, parent: row! });
  const n = await subtreeSize(row!);
  await measured(`${label}: row trash`, n, 'DELETE', `/api/pages/${row}`);
  await measured(`${label}: row restore`, n, 'POST', `/api/pages/${row}/restore`, {});
  expect((await send('DELETE', `/api/pages/${row}`, owner)).status).toBe(200);
  await measured(`${label}: row permanent delete`, n, 'DELETE', `/api/trash/${row}`);
}

/** The page under the audited root with the largest subtree a duplicate takes, measured now. */
async function duplicable(): Promise<{ id: string; n: number } | null> {
  const inside = `WITH RECURSIVE sub(id) AS (SELECT ?1 UNION SELECT c.id FROM pages c JOIN sub ON c.parent_id = sub.id AND c.parent_kind IN ('page', 'database'))`;
  const pagesIn = (await e.DB.prepare(`${inside} SELECT s.id FROM sub s JOIN pages p ON p.id = s.id WHERE p.kind = 'page' AND p.trashed_at IS NULL AND s.id <> ?1`).bind(t.root).all<{ id: string }>()).results;
  let best: { id: string; n: number } | null = null;
  for (const { id } of pagesIn) {
    const n = await subtreeSize(id);
    if (n <= DUPLICATE_LIMIT && n > (best?.n ?? 1)) best = { id, n };
  }
  return best;
}

/** Search, export, the share and its reset, a move, trash and restore, then the delete for good, of `root`'s subtree. */
async function treePaths(label: string, root: string): Promise<void> {
  expect(root, `${label}: no subtree to audit`).not.toBe('');
  const n = await subtreeSize(root);
  await measured(`${label}: search in`, n, 'POST', '/api/search', { q: 'satir', in: [root] });
  await measured(`${label}: export walk`, n, 'POST', '/api/export/plan', { root, subpages: true });
  await measured(`${label}: share`, n, 'PUT', `/api/pages/${root}/share`, { principal: `u:${guest.id}`, level: 'view' });
  await measured(`${label}: share reset`, n, 'POST', `/api/pages/${root}/share/reset`, {});
  const big = n > DUPLICATE_LIMIT;
  await measured(`${label}: duplicate page${big ? ' (too large)' : ''}`, n, 'POST', `/api/pages/${root}/duplicate`, {}, big ? [413] : [200, 201]);
  // Moves under a page and under a row (the under_row walk with rows below, the template-room count), then to a teamspace.
  await measured(`${label}: move under a page`, n, 'POST', `/api/pages/${root}/move`, { parent: { kind: 'page', id: t.hostPage } });
  await measured(`${label}: move under a row`, n, 'POST', `/api/pages/${root}/move`, { parent: { kind: 'page', id: t.hostRow } });
  await measured(`${label}: move`, n, 'POST', `/api/pages/${root}/move`, { parent: { kind: 'teamspace', id: t.moveTo } });
  await measured(`${label}: trash`, n, 'DELETE', `/api/pages/${root}`);
  await measured(`${label}: restore`, n, 'POST', `/api/pages/${root}/restore`, {});
  expect((await send('DELETE', `/api/pages/${root}`, owner)).status).toBe(200);
  // Over PURGE_MAX_PAGES the delete for good is refused by size after its walk (the cron takes it).
  await measured(`${label}: permanent delete${n > PURGE_MAX_PAGES ? ' (too large)' : ''}`, n, 'DELETE', `/api/trash/${root}`, undefined, n > PURGE_MAX_PAGES ? [413] : [200]);
}

describe('planner-trap audit (F23, P4-R83)', () => {
  it('every recursive path stays within its limit per statement and in all, on the largest subtree and on small ones', async () => {
    if (!e.PLANNER_AUDIT_SEED?.length) {
      expect(t.subtree).toBe(PLAIN_PAGES + 2 + BIG_ROWS + SMALL_ROWS);
      expect([t.bigRows, t.smallRows]).toEqual([BIG_ROWS, SMALL_ROWS]);
    }
    // Every target, in both modes (review round 1: a missing one was skipped in rehearsal mode).
    for (const [name, v] of Object.entries({ root: t.root, small: t.small, bigDb: t.bigDb, smallDb: t.smallDb, deepest: t.deepest, address: t.address })) expect(v, `target ${name}`).not.toBe('');
    // One row by its address: a lookup, not a walk.
    await measured('resolve', 1, 'GET', `/api/resolve/${t.address}`);
    {
      const counting = countingDb(e.DB);
      const out = await runTool({ db: counting.db, me: token, origin: ORIGIN, env: { ...e, DB: counting.db } as Env, waitUntil: () => {} }, 'fetch', { id: t.deepest });
      // The walk up reads the page's ancestors.
      record('mcp ancestors', t.depth, out.isError ? 400 : 200, counting.statements());
    }
    // A row's trash, restore and delete for good, on the small database (a workspace scan shows there).
    await rowPaths('small database', t.smallDb);
    // Schema-ops reach (a rename reaches every database related to this one) and a version restore, on
    // the small database and the big one.
    await databasePaths('small database', t.smallDb, t.smallRows);
    await databasePaths('big database', t.bigDb, t.bigRows);
    // Page duplicates: the largest subtree that fits (measured now, with rows below it), and below the
    // database duplicates, whose copies change sizes.
    const dup = await duplicable();
    expect(dup, 'a page subtree a duplicate takes').not.toBeNull();
    await measured('duplicate page', dup!.n, 'POST', `/api/pages/${dup!.id}/duplicate`, {});
    await measured('duplicate database', t.smallRows + 1, 'POST', `/api/databases/${t.smallDb}/duplicate`, {});
    await measured('duplicate database (too large)', t.bigRows + 1, 'POST', `/api/databases/${t.bigDb}/duplicate`, {}, t.bigRows + 1 > DUPLICATE_LIMIT ? [413] : [200, 201]);
    // The tree paths on a small subtree first (a statement that reads the whole workspace shows there),
    // then on the largest (a statement that reads per page more than a walk does shows there).
    await treePaths('small', t.small);
    await treePaths('largest', t.root);

    // Every path answered as intended (a refusal only where the size refuses it) and ran statements.
    for (const m of results) {
      expect(m.expected, `${m.path}: HTTP ${m.status}`).toContain(m.status);
      expect(m.statements.length, m.path).toBeGreaterThan(0);
    }
    const over = results.flatMap((m) =>
      m.statements.map((s, i) => ({ path: m.path, statement: i + 1, sql: s.sql.replace(/\s+/g, ' ').trim().slice(0, 160), rowsRead: s.rowsRead, limit: limitFor(m.subtree) })).filter((s) => s.rowsRead > s.limit),
    );
    expect(over).toEqual([]);
    // Each path in all (review round 1: pinned).
    const paths = results.map((m) => ({ path: m.path, read: m.statements.reduce((n, s) => n + s.rowsRead, 0), limit: PATH_FACTOR * Math.max(m.subtree, FLOOR) }));
    expect(paths.filter((p) => p.read > p.limit)).toEqual([]);
  }, 600_000);
});
