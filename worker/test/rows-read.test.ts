import { env, runInDurableObject } from 'cloudflare:test';
import type { Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { dbHelpers, json, ops, refusal, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, newUser, send, type Who } from './helpers';

// POST /api/databases/:id/rows/read (Plan 5 Task 9, F19): rows of one database by id, each checked
// by its own visibility (the Workspace DO's readRows), for a relation shown as a table on a row
// page: a reader who sees related rows but not their database still gets them, without its name.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@satiroku.test');
  ali = await newUser(owner, 'ali@satiroku.test', 'member');
  bea = await newUser(owner, 'bea@satiroku.test', 'member');
  can = await newUser(owner, 'can@satiroku.test', 'member');
  ts = await createTeamspace(owner, 'Satır okuma alanı', 'closed');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));
const readRows = (who: Who, db: string, ids: unknown) => send('POST', `/api/databases/${db}/rows/read`, who, { ids });

async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

describe('POST /api/databases/:id/rows/read', () => {
  it('rows/read returns the visible rows of 3 ids and leaves out the hidden one', async () => {
    const { id: db } = await newDb(ali, 'Okunan satırlar', [{ name: 'Puan', type: 'number' }], [[bea, 'view']]);
    const [a, b, c, hidden] = await rows<{ id: string }>(ali, db, ['A', 'B', 'C', 'Gizli'].map((title) => ({ title })));
    await ownAcl(hidden!.id, [[ali, 'full']]);
    const res = await readRows(bea, db, [c!.id, hidden!.id, a!.id, b!.id, crypto.randomUUID()]);
    expect(res.status).toBe(200);
    const text = await res.clone().text();
    const body = await json(res);
    expect(body.database).toMatchObject({ id: db, title: 'Okunan satırlar' });
    expect(body.rows.map((r: { title: string }) => r.title)).toEqual(['C', 'A', 'B']);
    // The hidden row reads exactly as one that does not exist: neither is named.
    expect(text).not.toContain(hidden!.id);
    expect(text).not.toContain('Gizli');
    // A row of another database is not this database's.
    const { id: other } = await newDb(ali, 'Başka', [], [[bea, 'view']]);
    const [x] = await rows<{ id: string }>(ali, other, [{ title: 'Başkası' }]);
    expect((await json(await readRows(bea, db, [x!.id, a!.id]))).rows.map((r: { id: string }) => r.id)).toEqual([a!.id]);
    // Nothing to show: as an unknown database.
    expect(await refusal(await readRows(bea, db, [hidden!.id]))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await readRows(bea, db, [x!.id]))).toEqual({ status: 404, code: 'page_not_found' });
  });

  it('a reader who sees the rows but not their database gets them with database.title null', async () => {
    const { id: db } = await newDb(ali, 'Kapalı veritabanı', [{ name: 'Puan', type: 'number' }]);
    const [a, b] = await rows<{ id: string }>(ali, db, [{ title: 'Paylaşılan' }, { title: 'Paylaşılmayan' }]);
    await ownAcl(a!.id, [[ali, 'full'], [can, 'view']]);
    const res = await readRows(can, db, [a!.id, b!.id]);
    expect(res.status).toBe(200);
    const text = await res.clone().text();
    const body = await json(res);
    expect(body.database).toMatchObject({ id: db, title: null });
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({ id: a!.id, title: 'Paylaşılan', level: 'view' });
    expect(text).not.toContain('Kapalı veritabanı');
    expect(text).not.toContain(b!.id);
  });

  it('a row page names the hidden database of a relation only when the reader sees a row it relates to (relation_targets)', async () => {
    const { id: projects } = await newDb(ali, 'Gizli projeler');
    const [web, mobil] = await rows<{ id: string }>(ali, projects, [{ title: 'Web' }, { title: 'Mobil' }]);
    const { id: tasks } = await newDb(ali, 'Açık görevler', [], [[bea, 'view']]);
    const s = await ops(ali, tasks, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projects } } }]);
    const proje = s.properties.find((p) => p.name === 'Proje')!.id;
    const [seen, unseen] = await rows<{ id: string }>(ali, tasks, [
      { title: 'Görülen bağ', values: { [proje]: [web!.id, mobil!.id] } },
      { title: 'Görülmeyen bağ', values: { [proje]: [mobil!.id] } },
    ]);
    // Bea sees the tasks and the Web row, not the projects database.
    await ownAcl(web!.id, [[ali, 'full'], [bea, 'view']]);
    const a = await json(await send('GET', `/api/pages/${seen!.id}/properties`, bea));
    expect(a.database.schema.properties.find((p: { id: string }) => p.id === proje).config.target).toBeNull();
    expect(a.row.values[proje]).toEqual([web!.id, { hidden: 1 }]);
    expect(a.relation_targets).toEqual({ [proje]: projects });
    // The table of that relation reads the row from that database.
    const read = await json(await readRows(bea, projects, [web!.id]));
    expect(read.database).toMatchObject({ id: projects, title: null });
    expect(read.rows.map((r: { title: string }) => r.title)).toEqual(['Web']);
    // A row relating only to rows she cannot see names nothing.
    const b = await send('GET', `/api/pages/${unseen!.id}/properties`, bea);
    const text = await b.text();
    expect(text).not.toContain(projects);
    expect(JSON.parse(text).relation_targets).toBeUndefined();
    // Someone who sees the database too gets its id in the schema already, and no relation_targets.
    expect((await json(await send('GET', `/api/pages/${seen!.id}/properties`, ali))).relation_targets).toBeUndefined();
  });

  it('rows/read never loads the databases of ids that are not its own (review I1, spec §12)', async () => {
    const { id: db } = await newDb(ali, 'Kendi satırları', [], [[bea, 'view']]);
    const [mine] = await rows<{ id: string }>(ali, db, [{ title: 'Benim' }, { title: 'İkinci' }, { title: 'Üçüncü' }]);
    const { id: b } = await newDb(ali, 'Başka B', [], [[bea, 'view']]);
    const { id: c } = await newDb(ali, 'Başka C', [], [[bea, 'view']]);
    const others = [
      ...(await rows<{ id: string }>(ali, b, Array.from({ length: 49 }, (_, i) => ({ title: `B${i}` })))),
      ...(await rows<{ id: string }>(ali, c, Array.from({ length: 50 }, (_, i) => ({ title: `C${i}` })))),
    ].map((r) => r.id);
    const workspaceStub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
    const out = await runInDurableObject(workspaceStub(), async (inst: Workspace) => {
      // Cold: none of the three is cached.
      for (const id of [db, b, c]) inst.cache.evict(id);
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const counted = countingDb(real.DB);
      holder.env = { ...real, DB: counted.db };
      try {
        const r = await inst.rows({ id: bea.id, role: bea.role }, [...others, mine!.id], { db });
        return {
          ok: r.ok, text: r.ok ? r.value : '', read: counted.rowsRead(), calls: counted.calls(),
          cached: [db, b, c].map((id) => inst.cache.get(id) !== undefined),
        };
      } finally {
        holder.env = real;
      }
    });
    expect(out.ok).toBe(true);
    expect(JSON.parse(out.text).rows.map((r: { id: string }) => r.id)).toEqual([mine!.id]);
    // Only this database was loaded; the 99 other rows were read by id (one row each) and left.
    expect(out.cached).toEqual([true, false, false]);
    // Measured (spec §12): 3 D1 calls, 343 rows read: the 100 ids looked up (json_each and one
    // page row each), this database's cold load (its row, its 3 rows, the reader's ranks). Before
    // review I1 the other two databases were loaded as well, and the answer was B's (the first found).
    expect(out.calls).toBe(3);
    expect(out.read).toBeLessThanOrEqual(360);
  });

  it('101 ids → invalid_request', async () => {
    const { id: db } = await newDb(ali, 'Sınır', [], [[bea, 'view']]);
    const ids = Array.from({ length: 101 }, () => crypto.randomUUID());
    expect(await refusal(await readRows(bea, db, ids))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await readRows(bea, db, []))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await readRows(bea, db, 'x'))).toEqual({ status: 400, code: 'invalid_request' });
    // 100 is the most: unknown ids read as nothing to show.
    expect(await refusal(await readRows(bea, db, ids.slice(0, 100)))).toEqual({ status: 404, code: 'page_not_found' });
  });
});
