import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import type { Workspace } from '../src/databases/workspace-do';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { json } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, ORIGIN, send, type Who } from './helpers';

// The D1 cost of discarding a full-size run (Plan 8 Task 12, P8-R101 item 7, re-measured for P8-R105
// item 4 on a content-bearing fixture): the rehearsal's size (20 databases of 300 rows, 50 pages, ~200
// files) with what a real run holds besides the pages, as the load wrote it: an import item per object,
// file records, body containers (`block_index`), page links, versions, threads and comments, and
// searchable text. Each row holds a relation to another row of its database. Rooms are stubbed (a DO
// call, not D1 rows; the real drain is tested in import-discard.test.ts), so the count is D1's alone.
// The discard runs under its real daily caps: when a call answers `paused`, the next UTC day is
// simulated and it goes on; the days it took are reported.

const e = env as unknown as Env;
const DATABASES = 20;
const ROWS_EACH = 300;
const PAGES = 50;
let owner: Who;
let run = '';

/**
 * Measured 2026-12-04 for the whole discard of this fixture (6,070 pages and import items, 4,400
 * containers, 6,000 links, 100 versions, 200 files, 24 threads with 48 comments; DISCARD_COST in the
 * log): 149 calls, 753,828 rows read, 53,787 written (~9 a page), one UTC day under DISCARD_DAY_WRITES.
 * The round-2 fixture (no content) wrote 36,459. Pinned with a 25 % margin.
 */
const MEASURED = { read: 753_828, written: 53_787 };

const uuid = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;
const TEXT = `'Taşınan içerik: toplantı notları, görevler ve kararlar; ayrıntılar satırın gövdesinde. ' || i`;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@atma-maliyet.test');
  const ts = await createTeamspace(owner, 'Maliyet', 'open');
  run = (await json(await send('POST', '/api/import/runs', owner, {}))).run.id;
  const now = Date.now();
  for (let d = 0; d < DATABASES; d++) {
    const res = await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: ts }, title: `Büyük ${d}`, properties: [{ name: 'Puan', type: 'number' }] });
    const db = (await json(res)).page.id as string;
    // A relation of the database to itself (the run's rows name each other).
    const ops = await send('PATCH', `/api/databases/${db}/schema`, owner, { ops: [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: db } } }] });
    const rel = ((await json(ops)).schema.properties as { id: string; name: string }[]).find((p) => p.name === 'Bağ')!.id;
    await e.DB.batch([
      e.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
         INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, import_run)
         SELECT ${uuid}, d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Satır ' || i, 'satir ' || i, ${TEXT}, 'a0', ?3, ?4, ?3, ?4, ?5 FROM n, pages d WHERE d.id = ?2`,
      ).bind(ROWS_EACH, db, owner.id, now, run),
      e.DB.prepare(`UPDATE pages SET import_run = ?2 WHERE id = ?1`).bind(db, run),
      // Each row names the next one in its relation.
      e.DB.prepare(
        `UPDATE pages SET props = json_object(?2, json_array((SELECT n.id FROM pages n WHERE n.parent_id = pages.parent_id AND n.kind = 'row' AND n.id > pages.id ORDER BY n.id LIMIT 1)))
         WHERE parent_id = ?1 AND kind = 'row'`,
      ).bind(db, rel),
      e.DB.prepare(`INSERT INTO import_items (source_id, kind, target_id, hash, run_id, at) VALUES ('notion-db-' || ?1, 'database', ?1, 'h', ?2, ?3)`).bind(db, run, now),
    ]);
  }
  await e.DB.batch([
    e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, import_run)
       SELECT ${uuid}, ?2, 'teamspace', 'page', 'teamspace', ?2, 't:' || ?2, 'Sayfa ' || i, 'sayfa ' || i, ${TEXT}, 'a0', ?3, ?4, ?3, ?4, ?5 FROM n`,
    ).bind(PAGES, ts, owner.id, now, run),
    // An import item per row and page (the load's ledger of what it made).
    e.DB.prepare(`INSERT INTO import_items (source_id, kind, target_id, hash, run_id, at) SELECT 'notion-' || id, CASE kind WHEN 'row' THEN 'row' ELSE 'page' END, id, 'h', ?1, ?2 FROM pages WHERE import_run = ?1 AND kind <> 'database'`).bind(run, now),
    // Bodies: every page 8 containers, every third row 2.
    e.DB.prepare(
      `WITH RECURSIVE k(j) AS (SELECT 1 UNION ALL SELECT j + 1 FROM k WHERE j < 8)
       INSERT INTO block_index (block_id, page_id) SELECT ${uuid}, p.id FROM pages p, k WHERE p.import_run = ?1 AND p.kind = 'page'`,
    ).bind(run),
    e.DB.prepare(
      `WITH k(j) AS (VALUES (1), (2))
       INSERT INTO block_index (block_id, page_id) SELECT ${uuid}, p.id FROM pages p, k WHERE p.import_run = ?1 AND p.kind = 'row' AND p.rowid % 3 = 0`,
    ).bind(run),
    // Page links: every page links 4 rows, every third row one page.
    e.DB.prepare(
      `INSERT OR IGNORE INTO page_links (from_id, to_id)
       SELECT p.id, r.id FROM pages p JOIN pages r ON r.import_run = ?1 AND r.kind = 'row' AND r.rowid % 75 = p.rowid % 75
       WHERE p.import_run = ?1 AND p.kind = 'page'`,
    ).bind(run),
    e.DB.prepare(
      `INSERT OR IGNORE INTO page_links (from_id, to_id)
       SELECT r.id, (SELECT p.id FROM pages p WHERE p.import_run = ?1 AND p.kind = 'page' ORDER BY p.id LIMIT 1) FROM pages r WHERE r.import_run = ?1 AND r.kind = 'row' AND r.rowid % 3 = 1`,
    ).bind(run),
    // Versions: two per page.
    e.DB.prepare(
      `WITH k(j) AS (VALUES (1), (2))
       INSERT INTO history (id, page_id, at, actors, kind, restored_from, snapshot, bytes) SELECT ${uuid}, p.id, ?2 + j, '[]', 'auto', NULL, randomblob(1500), 1500 FROM pages p, k WHERE p.import_run = ?1 AND p.kind = 'page'`,
    ).bind(run, now),
    // Files: four per page (~1 MB each), with the import's file records.
    e.DB.prepare(
      `WITH k(j) AS (VALUES (1), (2), (3), (4))
       INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at, shard) SELECT ${uuid}, p.id, 'dosya-' || j || '.pdf', 'application/pdf', 950000, 1, ?2, ?3, 0 FROM pages p, k WHERE p.import_run = ?1 AND p.kind = 'page'`,
    ).bind(run, owner.id, now),
    e.DB.prepare(`INSERT INTO import_files (page_id, source_key, file_id, size, done, at) SELECT f.page_id, 'notion-file-' || f.id, f.id, f.size, 1, ?2 FROM files f JOIN pages p ON p.id = f.page_id WHERE p.import_run = ?1`).bind(run, now),
    // Threads: 24 (on the first pages), two comments each.
    e.DB.prepare(
      `INSERT INTO comment_threads (id, page_id, anchor, created_by, created_at, updated_at)
       SELECT ${uuid}, p.id, 'page', ?2, ?3, ?3 FROM (SELECT id FROM pages WHERE import_run = ?1 AND kind = 'page' ORDER BY id LIMIT 24) p`,
    ).bind(run, owner.id, now),
    e.DB.prepare(
      `WITH k(j) AS (VALUES (1), (2))
       INSERT INTO comments (id, page_id, thread_id, author_id, body, body_text, created_at)
       SELECT ${uuid}, t.page_id, t.id, ?2, '[]', 'Yorum ' || j, ?3 + j FROM comment_threads t, k WHERE t.page_id IN (SELECT id FROM pages WHERE import_run = ?1)`,
    ).bind(run, owner.id, now),
  ]);
}, 300_000);

describe('the discard of a full-size run', () => {
  it(`deletes ${(DATABASES * ROWS_EACH).toLocaleString('en')} rows, ${DATABASES} databases and ${PAGES} pages with their content within the measured D1 cost, a day's budget at a time`, async () => {
    const census = await e.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM pages WHERE import_run = ?1) AS pages, (SELECT COUNT(*) FROM import_items WHERE run_id = ?1) AS items,
              (SELECT COUNT(*) FROM block_index) AS containers, (SELECT COUNT(*) FROM page_links) AS links, (SELECT COUNT(*) FROM history) AS versions,
              (SELECT COUNT(*) FROM files) AS files, (SELECT COUNT(*) FROM comments) AS comments`,
    ).bind(run).first();
    console.log('DISCARD_FIXTURE', JSON.stringify(census));
    const counting = countingDb(e.DB);
    const PAGE_ROOM = new Proxy(e.PAGE_ROOM, {
      get(t, k) {
        if (k === 'get') return () => ({ purge: async () => {} });
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    // The Workspace DO's relation cleanup reads D1 too: its reads are counted with the route's.
    const swap = (db: D1Database) =>
      runInDurableObject(e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace')), (inst: Workspace) => {
        const holder = inst as unknown as { env: Env };
        holder.env = { ...holder.env, DB: db };
      });
    await swap(counting.db);
    let calls = 0;
    let days = 1;
    let perDay = { read: 0, written: 0 };
    const daysSeen: { read: number; written: number }[] = [];
    for (;;) {
      const ctx = createExecutionContext();
      const before = { read: counting.rowsRead(), written: counting.rowsWritten() };
      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/import/runs/${run}/discard`, { method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' }, body: '{}' }),
        { ...e, DB: counting.db, PAGE_ROOM } as never,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status, await res.clone().text()).toBe(200);
      calls++;
      perDay = { read: perDay.read + counting.rowsRead() - before.read, written: perDay.written + counting.rowsWritten() - before.written };
      const out = (await res.json()) as { done: boolean; paused?: boolean };
      if (out.done) break;
      if (out.paused) {
        // The next UTC day: D1's limits are reset; the discard goes on where it stopped.
        daysSeen.push(perDay);
        perDay = { read: 0, written: 0 };
        days++;
        await e.DB.prepare(`UPDATE meta SET value = json_set(value, '$.day', '2000-01-01') WHERE key = 'discard_day'`).run();
      }
      expect(calls).toBeLessThan(600);
    }
    daysSeen.push(perDay);
    await swap(e.DB);
    const out = { calls, days, read: counting.rowsRead(), written: counting.rowsWritten(), d1Calls: counting.calls(), perDay: daysSeen };
    console.log('DISCARD_COST', JSON.stringify(out));
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE import_run = ?1').bind(run).first('n')).toBe(0);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM import_items WHERE run_id = ?1').bind(run).first('n')).toBe(0);
    // No day passed D1's free plan (100,000 written, 5,000,000 read), the team's share kept.
    for (const d of daysSeen) {
      expect(d.written).toBeLessThanOrEqual(80_000);
      expect(d.read).toBeLessThanOrEqual(5_000_000);
    }
    if (MEASURED.read > 0) {
      expect(out.read).toBeLessThanOrEqual(Math.ceil(MEASURED.read * 1.25));
      expect(out.written).toBeLessThanOrEqual(Math.ceil(MEASURED.written * 1.25));
    }
  }, 600_000);
});
