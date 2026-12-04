import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { json } from './db-helpers';
import { bootstrapOwner, ORIGIN, send, type Who } from './helpers';
import { workspaceStub } from './import-helpers';

// The close of a large run (Plan 8 Task 4 review round 2): relation ids that never arrived are dropped
// in chunks whose bound parameters stay under D1's limit, the report is kept on the run row (a retry
// answers it again) and the owner's status shows it after close.

const e = env as unknown as Env;
let owner: Who;
let run = '';
let key = '';
const DB = crypto.randomUUID();
const OTHER = crypto.randomUUID();
const ROWS = 3_000;
const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const meta = (id: string, title: string) => ({ id, title, icon: null, cover: null, position: 'a0', created_by: owner.id, created_at: 1, edited_by: owner.id, edited_at: 2, locked: false, hash: hex(32) });
const batch = async (records: unknown[]) => {
  const res = await SELF.fetch(`${ORIGIN}/api/import/batch`, {
    method: 'POST', headers: { 'content-type': 'application/x-ndjson', authorization: `Bearer ${key}` }, body: records.map((r) => JSON.stringify(r)).join('\n') + '\n',
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as { applied: number; results: unknown[] };
};

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@kapanis.test');
  const o = await json(await send('POST', '/api/import/runs', owner, {}));
  [run, key] = [o.run.id, o.key];
  await SELF.fetch(`${ORIGIN}/api/import/users`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ users: [{ notion_id: crypto.randomUUID(), email: 'sahip@kapanis.test', name: 'Sahip', avatar_url: null, bot: false }] }),
  });
  const dbRec = (id: string, title: string) => ({
    kind: 'database', ...meta(id, title), parent: { kind: 'private', owner: owner.id }, acl: 'inherit', data_source_id: id, inline: false,
    schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'not', type: 'rich_text', name: 'Not' }], sub_items: null },
    views: [{ id: crypto.randomUUID(), name: '', type: 'table' }], uid_prefix: null, next_unique_id: 1, content: null,
  });
  expect((await batch([dbRec(DB, 'Büyük'), dbRec(OTHER, 'Hedef')])).applied).toBe(2);
  const schemas = {
    kind: 'schemas', id: `schemas:${[DB, OTHER].sort()[0]}`, hash: hex(32), schemas: [
      { db: DB, views: [{ id: crypto.randomUUID(), name: '', type: 'table' }], schema: { sub_items: null, properties: [
        { id: 'title', type: 'title', name: 'Ad' }, { id: 'not', type: 'rich_text', name: 'Not' }, { id: 'rel', type: 'relation', name: 'Bağ', config: { target: OTHER } },
      ] } },
      { db: OTHER, views: [{ id: crypto.randomUUID(), name: '', type: 'table' }], schema: { sub_items: null, properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'not', type: 'rich_text', name: 'Not' }] } },
    ],
  };
  expect((await batch([schemas])).applied).toBe(1);
  // 3,000 rows of the run, each with ~600 bytes of values and two relation ids that never arrive
  // (written as the import writes rows; the batch route is too slow for this many in a test).
  await e.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
     INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, props, dbv, import_run)
     SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
            d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Satır ' || i, 'satir ' || i, '', 'a0', ?3, 1, ?3, 2,
            json_object('not', json_array(json_object('type', 'text', 'text', printf('%.600c', 'x'), 'styles', json_object())),
                        'rel', json_array(lower(hex(randomblob(16))), lower(hex(randomblob(16))))),
            1, ?4
     FROM n, pages d WHERE d.id = ?2`,
  ).bind(ROWS, DB, owner.id, run).run();
  await e.DB.prepare(
    `INSERT INTO import_items (source_id, kind, target_id, hash, run_id, at) SELECT id, 'row', id, 'h', ?2, 0 FROM pages WHERE parent_id = ?1 AND kind = 'row'`,
  ).bind(DB, run).run();
});

describe('a large close (review round 2)', () => {
  it('drops thousands of never-arrived relation ids in bounded chunks, keeps the report on the run and answers it again on a retry', async () => {
    // The close's first step ran (the run is closing); the DO's step drops the ids.
    await e.DB.prepare(`UPDATE import_runs SET state = 'closing' WHERE id = ?1`).bind(run).run();
    await e.DB.prepare(`UPDATE pages SET import_run = NULL WHERE import_run = ?1`).bind(run).run();
    const maxParam = { bytes: 0 };
    await runInDurableObject(workspaceStub(), (w: Workspace) => {
      const self = w as unknown as { env: Env };
      const real = self.env.DB;
      self.env = { ...self.env, DB: new Proxy(real, { get: (t, k) => {
        if (k === 'prepare') return (sql: string) => {
          const st = t.prepare(sql);
          const bind = st.bind.bind(st);
          return Object.assign(st, { bind: (...v: unknown[]) => {
            for (const x of v) if (typeof x === 'string') maxParam.bytes = Math.max(maxParam.bytes, new TextEncoder().encode(x).byteLength);
            return bind(...v);
          } });
        };
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      } }) };
    });
    try {
      const first = await runInDurableObject(workspaceStub(), (w: Workspace) => w.importClose(run));
      expect(first.relations_dropped.count).toBe(ROWS * 2);
      expect(first.relations_dropped.items).toHaveLength(200);
      expect(maxParam.bytes).toBeLessThanOrEqual(900_000);
      const kept = await e.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?1 AND kind = 'row' AND json_type(props, '$.rel') IS NOT NULL`).bind(DB).first<{ n: number }>();
      expect(kept!.n).toBe(0);
      // A retry (the epoch batch failed, say) finds nothing left to drop and answers the same report.
      const again = await runInDurableObject(workspaceStub(), (w: Workspace) => w.importClose(run));
      expect(again.relations_dropped).toEqual(first.relations_dropped);
    } finally {
      await runInDurableObject(workspaceStub(), (w: Workspace) => void ((w as unknown as { env: Env }).env = { ...(w as unknown as { env: Env }).env, DB: e.DB }));
    }
    // The owner's close finishes (no run stuck in closing), and the owner's status shows the report.
    const closed = await send('POST', `/api/import/runs/${run}/close`, owner, {});
    expect(closed.status, await closed.clone().text()).toBe(200);
    expect(((await closed.json()) as { relations_dropped: { count: number } }).relations_dropped.count).toBe(ROWS * 2);
    expect((await e.DB.prepare('SELECT state FROM import_runs WHERE id = ?1').bind(run).first<{ state: string }>())!.state).toBe('closed');
    const status = await json(await send('GET', '/api/import/status', owner));
    expect(status.run.state).toBe('closed');
    expect(status.relations_dropped.count).toBe(ROWS * 2);
    expect(status.relations_dropped.items[0]).toMatchObject({ property: 'rel' });
  }, 120_000);
});
