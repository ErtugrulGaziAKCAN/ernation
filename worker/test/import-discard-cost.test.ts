import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import type { Workspace } from '../src/databases/workspace-do';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { json } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, ORIGIN, send, type Who } from './helpers';

// The D1 cost of discarding a full-size run (Plan 8 Task 12, P8-R101 item 7): the rehearsal's size,
// ~6,000 rows and ~50 pages, with the real batch (1,000 pages a call). Each row holds a relation to
// another row of the run, so the purge cleanup's holder scan would rewrite rows the discard deletes
// anyway: it skips databases of a discarding run. Rooms are stubbed (a DO call, not D1 rows; the real
// drain is tested in import-discard.test.ts), so the count is D1's alone.

const e = env as unknown as Env;
const ROWS = 6_000;
const PAGES = 50;
let owner: Who;
let run = '';

/**
 * Measured 2026-12-04 for the whole discard (148 calls: 7 that delete 1,000 pages, the rest drain
 * ~42 rooms each): 677,514 rows read, 36,459 written (~6 a page: the page, its indexes and FTS rows,
 * its queue row in and out). Without the holder skip the cleanup read 1,471,116 and wrote 41,409;
 * without the tombstone skip it wrote ~60,500; with a full queue count each call, read ~1,040,000.
 * Pinned with a 25 % margin.
 */
const MEASURED = { read: 677_514, written: 36_459 };

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@atma-maliyet.test');
  const ts = await createTeamspace(owner, 'Maliyet', 'open');
  run = (await json(await send('POST', '/api/import/runs', owner, {}))).run.id;
  const res = await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Büyük', properties: [{ name: 'Puan', type: 'number' }] });
  const db = (await json(res)).page.id as string;
  // A relation of the database to itself (the run's rows name each other).
  const ops = await send('PATCH', `/api/databases/${db}/schema`, owner, { ops: [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: db } } }] });
  const rel = ((await json(ops)).schema.properties as { id: string; name: string }[]).find((p) => p.name === 'Bağ')!.id;
  const uuid = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;
  const now = Date.now();
  await e.DB.batch([
    e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, import_run)
       SELECT ${uuid}, d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Satır ' || i, 'satir ' || i, '', 'a0', ?3, ?4, ?3, ?4, ?5 FROM n, pages d WHERE d.id = ?2`,
    ).bind(ROWS, db, owner.id, now, run),
    e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, import_run)
       SELECT ${uuid}, ?2, 'teamspace', 'page', 'teamspace', ?2, 't:' || ?2, 'Sayfa ' || i, 'sayfa ' || i, '', 'a0', ?3, ?4, ?3, ?4, ?5 FROM n`,
    ).bind(PAGES, ts, owner.id, now, run),
    e.DB.prepare(`UPDATE pages SET import_run = ?2 WHERE id = ?1`).bind(db, run),
    // Each row names the next one in its relation.
    e.DB.prepare(
      `UPDATE pages SET props = json_object(?2, json_array((SELECT n.id FROM pages n WHERE n.parent_id = pages.parent_id AND n.kind = 'row' AND n.id > pages.id ORDER BY n.id LIMIT 1)))
       WHERE parent_id = ?1 AND kind = 'row'`,
    ).bind(db, rel),
  ]);
}, 120_000);

describe('the discard of a full-size run', () => {
  it(`deletes ${ROWS.toLocaleString('en')} rows and ${PAGES} pages within the measured D1 cost`, async () => {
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
    for (;;) {
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/import/runs/${run}/discard`, { method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' }, body: '{}' }),
        { ...e, DB: counting.db, PAGE_ROOM } as never,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status, await res.clone().text()).toBe(200);
      calls++;
      if (((await res.json()) as { done: boolean }).done) break;
      expect(calls).toBeLessThan(400);
    }
    await swap(e.DB);
    const out = { calls, read: counting.rowsRead(), written: counting.rowsWritten(), d1Calls: counting.calls() };
    console.log('DISCARD_COST', JSON.stringify(out));
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE import_run = ?1').bind(run).first('n')).toBe(0);
    if (MEASURED.read > 0) {
      expect(out.read).toBeLessThanOrEqual(Math.ceil(MEASURED.read * 1.25));
      expect(out.written).toBeLessThanOrEqual(Math.ceil(MEASURED.written * 1.25));
    }
  }, 300_000);
});
