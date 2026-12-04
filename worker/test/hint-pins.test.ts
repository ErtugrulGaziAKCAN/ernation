import { env } from 'cloudflare:test';
import { ALL_CAPABILITIES } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AuthUser } from '../src/auth/session';
import { visiblePagesStmt } from '../src/comments/agent';
import { TRASHED_ROWS_SQL } from '../src/databases/rows';
import type { Env } from '../src/env';
import { CREATED_TREE_PAGES_SQL, MOVED_ROWS_DBV_SQL } from '../src/import/apply';
import { EXTERNAL_ROWS_SQL } from '../src/pages/duplicate';
import { bootstrapOwner, createTeamspace, type Who } from './helpers';

// The planner hints of Plan 8 Task 12's review rounds that no path of the audit reaches (P8-R101
// item 5): each statement runs over a workspace with thousands of live, trashed and imported pages
// and must read rows for the ids it is given only. Without its hint SQLite takes the trashed_at or
// pages_import_run index and reads every page that index holds: each test then fails.

const e = env as unknown as Env;
const MANY = 3_000;
/** Rows a statement over a handful of ids may read (the ids, their pages, the reader's ACLs). */
const FEW = 200;
let owner: Who;
let run = '';
const ids = { live: [] as string[], imported: [] as string[], importedPages: [] as string[] };

const uuid = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;
const read = async (stmt: D1PreparedStatement) => (await stmt.all()).meta.rows_read;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@ipucu.test');
  const ts = await createTeamspace(owner, 'İpucu', 'open');
  // Statistics as D1's own `PRAGMA optimize` may have written them while the workspace was new (no
  // rows, no trash, no import), then the workspace grows: SQLite keeps judging those indexes small.
  // Without statistics it never takes the trash index for `IS NOT NULL`, and that hint would go untested.
  await e.DB.prepare('ANALYZE').run();
  run = crypto.randomUUID();
  const now = Date.now();
  await e.DB.prepare(`INSERT INTO import_runs (id, state, created_by, created_at) VALUES (?1, 'open', ?2, ?3)`).bind(run, owner.id, now).run();
  // A database whose rows are live, trashed and imported, and imported tree pages: MANY of each.
  const db = crypto.randomUUID();
  await e.DB.batch([
    e.DB.prepare(
      `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
       VALUES (?1, ?2, 'teamspace', 'database', 'teamspace', ?2, 't:' || ?2, 'Tablo', 'tablo', '', ?3, ?4, ?3, ?4)`,
    ).bind(db, ts, owner.id, now),
    e.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?1, '{"properties":[{"id":"title","name":"Ad","type":"title","config":{}}],"sub_items":null}')`).bind(db),
  ]);
  const rows = (what: string, extra: string) =>
    e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, trashed_at, import_run)
       SELECT ${uuid}, ${extra}, ?6, 's', '', ?3, ?4, ?3, ?4, ?7, ?8 FROM n`,
    );
  await e.DB.batch([
    rows('live', `?2, 'database', 'row', 'teamspace', ?5, 't:' || ?5`).bind(MANY, db, owner.id, now, ts, 'x', null, null),
    // No trashed rows yet: the trashedRows test adds them after the statistics.
    rows('imported', `?2, 'database', 'row', 'teamspace', ?5, 't:' || ?5`).bind(MANY, db, owner.id, now, ts, 'x', null, run),
    rows('importedPages', `?5, 'teamspace', 'page', 'teamspace', ?5, 't:' || ?5`).bind(MANY, db, owner.id, now, ts, 'x', null, run),
  ].map((s) => s));
  const pick = async (where: string) => ((await e.DB.prepare(`SELECT id FROM pages WHERE ${where} LIMIT 3`).bind(run).all<{ id: string }>()).results).map((r) => r.id);
  ids.live = await pick(`kind = 'row' AND trashed_at IS NULL AND import_run IS NULL AND ?1 IS NOT NULL`);
  ids.imported = await pick(`kind = 'row' AND import_run = ?1`);
  ids.importedPages = await pick(`kind = 'page' AND import_run = ?1`);
}, 120_000);

describe('planner hints pinned (P8-R101 item 5)', () => {
  it('the workspace is large enough that a scan of any of these indexes shows', async () => {
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE trashed_at IS NULL').first<number>('n')).toBeGreaterThan(3 * MANY);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE import_run = ?1').bind(run).first<number>('n')).toBe(2 * MANY);
  });

  it('visiblePagesStmt (the agent comment visibility read) reads its ids only', async () => {
    const me: AuthUser = { id: owner.id, email: 'sahip@ipucu.test', name: 'Sahip', role: 'owner', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'session' };
    expect(await read(visiblePagesStmt(e.DB, me, ids.live))).toBeLessThan(FEW);
  });

  it('planSubtreeCopy’s external rows read reads its ids only', async () => {
    expect(await read(e.DB.prepare(EXTERNAL_ROWS_SQL()).bind(JSON.stringify(ids.live), owner.id))).toBeLessThan(FEW);
  });


  it('the import’s moved-rows version and created-pages change rows read their ids only', async () => {
    expect(await read(e.DB.prepare(MOVED_ROWS_DBV_SQL('1')).bind(JSON.stringify(ids.imported), run))).toBeLessThan(FEW);
    expect(await read(e.DB.prepare(CREATED_TREE_PAGES_SQL).bind(JSON.stringify(ids.importedPages), run, owner.id, Date.now()))).toBeLessThan(FEW);
  });
  it('trashedRows (the mirrors of a write) reads its ids only, also with statistics taken while the trash was small', async () => {
    // Statistics as D1's own `PRAGMA optimize` may write them, taken while the trash was empty, then the
    // trash grows: SQLite still judges the trash index small and would read every trashed page through it (without statistics
    // it never takes that index here, and the hint would go untested). Last: the others ran without.
    const db = (await e.DB.prepare(`SELECT id FROM pages WHERE kind = 'database' LIMIT 1`).first<string>('id'))!;
    const ts = (await e.DB.prepare(`SELECT space_id FROM pages WHERE id = ?1`).bind(db).first<string>('space_id'))!;
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, trashed_at)
       SELECT ${uuid}, ?2, 'database', 'row', 'teamspace', ?3, 't:' || ?3, 'S', 's', '', ?4, 1, ?4, 1, 2 FROM n`,
    ).bind(MANY, db, ts, owner.id).run();
    const trashed = ((await e.DB.prepare(`SELECT id FROM pages WHERE trashed_at IS NOT NULL LIMIT 3`).all<{ id: string }>()).results).map((r) => r.id);
    expect(await read(e.DB.prepare(TRASHED_ROWS_SQL).bind(JSON.stringify(trashed)))).toBeLessThan(FEW);
  });
});
