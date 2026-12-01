import { env, runInDurableObject } from 'cloudflare:test';
import type { Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { connectLive, dbHelpers, json, ops, pid, refusal, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, mintToken, newUser, send, type Who } from './helpers';
import { refused as mcpRefused } from './mcp-helpers';
import { until } from './room-client';

// The row page layout (Plan 5 Task 9): PATCH /api/databases/:id/layout writes `databases.layout`
// in the Workspace DO (`edit`, unlocked), moving only `views_version` like a view write (F7); every
// row page reads it with its values from GET /api/pages/:id/properties (F18), a reader who sees
// only the row too; a deleted property leaves it.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let dan: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@duzen.test');
  ali = await newUser(owner, 'ali@duzen.test', 'member');
  bea = await newUser(owner, 'bea@duzen.test', 'member');
  can = await newUser(owner, 'can@duzen.test', 'member');
  dan = await newUser(owner, 'dan@duzen.test', 'member');
  ts = await createTeamspace(owner, 'Düzen alanı', 'closed');
});

const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));

const patchLayout = (who: Who, db: string, layout: unknown) => send('PATCH', `/api/databases/${db}/layout`, who, { layout });
const dbRow = (id: string) =>
  e.DB.prepare('SELECT layout, version, schema_version, views_version FROM databases WHERE page_id = ?').bind(id)
    .first<{ layout: string; version: number; schema_version: number; views_version: number }>();
const seq = async () => Number(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first<string>('value'));
const workspaceStub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));

async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

const PROPS = [
  { name: 'Durum', type: 'status' },
  { name: 'Metin', type: 'rich_text' },
  { name: 'Sayı', type: 'number' },
];

describe('PATCH /api/databases/:id/layout', () => {
  it('PATCH layout saves and GET /api/databases/:id returns it', async () => {
    const { id: db, schema } = await newDb(ali, 'Düzenli', PROPS);
    const [durum, metin, sayi] = ['Durum', 'Metin', 'Sayı'].map((n) => pid(schema, n));
    const res = await patchLayout(ali, db, {
      pinned: [durum, 'yok'],
      sections: [{ id: 'ayr', name: 'Ayrıntılar', properties: [sayi] }],
      visibility: { [metin!]: 'hide_empty' },
      relations: {},
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const want = { pinned: [durum], sections: [{ id: 'ayr', name: 'Ayrıntılar', properties: [sayi] }], visibility: { [metin!]: 'hide_empty' }, relations: {} };
    const out = await json(res);
    expect(out).toEqual({ layout: want, views_version: 1 });
    expect((await json(await send('GET', `/api/databases/${db}`, ali))).database.layout).toEqual(want);
    // Not a layout at all: refused; too large a body: refused before the DO.
    expect(await refusal(await patchLayout(ali, db, 'düzen'))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await patchLayout(ali, db, { pinned: [], sections: [{ id: 'x', name: 'y'.repeat(40_000), properties: [] }] }))).toEqual({
      status: 413, code: 'request_too_large',
    });
  });

  it('GET /api/pages/:row/properties returns the layout to a row-only reader', async () => {
    const { id: db, schema } = await newDb(ali, 'Satır düzeni', PROPS);
    const durum = pid(schema, 'Durum');
    expect((await patchLayout(ali, db, { pinned: [durum] })).status).toBe(200);
    const [own] = await rows(ali, db, [{ title: 'Yalnız satır' }]);
    await ownAcl(own!.id, [[ali, 'full'], [can, 'view']]);
    const alone = await json(await send('GET', `/api/pages/${own!.id}/properties`, can));
    expect(alone.database).toMatchObject({ id: db, title: null, layout: { pinned: [durum], sections: [], visibility: {}, relations: {} } });
    // The database itself stays closed to them.
    expect(await refusal(await send('GET', `/api/databases/${db}`, can))).toEqual({ status: 404, code: 'page_not_found' });
  });

  it('a layout write updates the DO cache: the next properties read has it without a cold load', async () => {
    const { id: db, schema } = await newDb(ali, 'Önbellek düzeni', PROPS);
    const [r] = await rows(ali, db, [{ title: 'Bir' }]);
    // The DO holds the database now.
    expect((await send('GET', `/api/pages/${r!.id}/properties`, ali)).status).toBe(200);
    const before = await runInDurableObject(workspaceStub(), (inst: Workspace) => inst.cache.get(db));
    expect(before).toBeDefined();
    const sayi = pid(schema, 'Sayı');
    expect((await patchLayout(ali, db, { pinned: [sayi] })).status).toBe(200);
    await runInDurableObject(workspaceStub(), (inst: Workspace) => {
      const c = inst.cache.get(db)!;
      expect(c.layout).toEqual({ pinned: [sayi], sections: [], visibility: {}, relations: {} });
      // The same entry (no eviction, no fresh read): the write put the layout in place.
      expect(c.version).toBe(before!.version);
      expect(c.rows.has(r!.id)).toBe(true);
    });
    const read = await json(await send('GET', `/api/pages/${r!.id}/properties`, ali));
    expect(read.database.layout.pinned).toEqual([sayi]);
  });

  it('a layout write moves views_version, not version or meta.seq, and sends a views notice', async () => {
    const { id: db, schema } = await newDb(ali, 'Sayaçlı düzen', PROPS, [[bea, 'view']]);
    await rows(ali, db, [{ title: 'Bir' }]);
    const before = (await dbRow(db))!;
    const seqBefore = await seq();
    const top = (await e.DB.prepare('SELECT MAX(seq) AS s FROM changes').first<number>('s')) ?? 0;
    const live = await connectLive(db, bea);
    try {
      const out = await json(await patchLayout(ali, db, { pinned: [pid(schema, 'Durum')] }));
      const after = (await dbRow(db))!;
      expect([after.version, after.schema_version, after.views_version]).toEqual([before.version, before.schema_version, before.views_version + 1]);
      expect(out.views_version).toBe(after.views_version);
      expect(await seq()).toBe(seqBefore);
      const logged = await e.DB.prepare('SELECT page_id, kind, actor_id FROM changes WHERE seq > ?').bind(top).all();
      expect(logged.results).toEqual([{ page_id: db, kind: 'schema', actor_id: ali.id }]);
      await until(() => live.messages.length > 0, 3000, 'a views notice');
      expect(live.messages).toEqual([{ t: 'views', db, v: after.views_version }]);
    } finally {
      live.close();
    }
  });

  it('edit_content → 403; locked → page_locked', async () => {
    const { id: db, schema } = await newDb(ali, 'Kilitli düzen', PROPS, [[bea, 'edit_content'], [can, 'view']]);
    const layout = { pinned: [pid(schema, 'Durum')] };
    expect(await refusal(await patchLayout(bea, db, layout))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await patchLayout(can, db, layout))).toEqual({ status: 403, code: 'forbidden' });
    // Someone who cannot see it: as a database that does not exist.
    expect(await refusal(await patchLayout(dan, db, layout))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await patchLayout(ali, crypto.randomUUID(), layout))).toEqual({ status: 404, code: 'page_not_found' });
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: true })).status).toBe(200);
    expect(await refusal(await patchLayout(ali, db, layout))).toEqual({ status: 409, code: 'page_locked' });
    expect(await dbRow(db)).toMatchObject({ layout: '{}', views_version: 0 });
  });

  it('rows read and written per PATCH layout (spec §12)', async () => {
    const { id: db, schema } = await newDb(ali, 'Ölçülen düzen', PROPS);
    await rows(ali, db, Array.from({ length: 40 }, (_, i) => ({ title: `Satır ${i}` })));
    const out = await runInDurableObject(workspaceStub(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const counted = countingDb(real.DB);
      holder.env = { ...real, DB: counted.db };
      try {
        const r = await inst.setLayout({ id: ali.id, role: ali.role }, db, { pinned: [pid(schema, 'Durum')] });
        return { ok: r.ok, read: counted.rowsRead(), written: counted.rowsWritten(), calls: counted.calls() };
      } finally {
        holder.env = real;
      }
    });
    // Measured (spec §12), 2 D1 calls: the read batch 6 (the database page, the caller's rank, the
    // databases row) and the guarded write batch 18 (UPDATE 6, the change row 11 as every change-log
    // insert, views_version 1), a view write without its hidden-id reads; written: the databases row,
    // the change row with its index. No row of the database is read.
    expect(out).toEqual({ ok: true, read: 24, written: 4, calls: 2 });
  });

  it('deleting a property removes it from the layout', async () => {
    const { id: db, schema } = await newDb(ali, 'Silinen alan', PROPS);
    const [durum, metin, sayi] = ['Durum', 'Metin', 'Sayı'].map((n) => pid(schema, n));
    expect(
      (await patchLayout(ali, db, { pinned: [durum, sayi], sections: [{ id: 's', name: 'Bölüm', properties: [metin] }], visibility: { [sayi!]: 'hidden', [metin!]: 'hide_empty' } })).status,
    ).toBe(200);
    const vBefore = (await dbRow(db))!.views_version;
    await ops(ali, db, [{ op: 'delete', id: sayi }, { op: 'delete', id: metin }]);
    const stored = JSON.parse((await dbRow(db))!.layout);
    expect(stored).toEqual({ pinned: [durum], sections: [{ id: 's', name: 'Bölüm', properties: [] }], visibility: {}, relations: {} });
    // The layout moved: the views notice's counter moved with it.
    expect((await dbRow(db))!.views_version).toBe(vBefore + 1);
    expect((await json(await send('GET', `/api/databases/${db}`, ali))).database.layout).toEqual(stored);
  });
});

describe('the database lock (P5-R71)', () => {
  const lockedOf = async (id: string) => (await e.DB.prepare('SELECT locked FROM pages WHERE id = ?').bind(id).first<{ locked: number }>())!.locked;

  it('locking or unlocking a database needs full access; an edit member may still lock a page', async () => {
    const { id: db, parent } = await newDb(ali, 'Kilit yetkisi', [], [[bea, 'edit']]);
    // Bea edits the database (inherited from its page): she may not lock it, nor unlock it.
    expect(await refusal(await send('PATCH', `/api/pages/${db}`, bea, { locked: true }))).toEqual({ status: 403, code: 'forbidden' });
    expect(await lockedOf(db)).toBe(0);
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: true })).status).toBe(200);
    expect(await lockedOf(db)).toBe(1);
    expect(await refusal(await send('PATCH', `/api/pages/${db}`, bea, { locked: false }))).toEqual({ status: 403, code: 'forbidden' });
    expect(await lockedOf(db)).toBe(1);
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: false })).status).toBe(200);
    expect(await lockedOf(db)).toBe(0);
    // A plain page keeps Plan 3's rule: edit locks and unlocks it.
    expect((await send('PATCH', `/api/pages/${parent}`, bea, { locked: true })).status).toBe(200);
    expect(await lockedOf(parent)).toBe(1);
    expect((await send('PATCH', `/api/pages/${parent}`, bea, { locked: false })).status).toBe(200);
    // Other fields of the database stay theirs to write.
    expect((await send('PATCH', `/api/pages/${db}`, bea, { title: 'Yeni ad' })).status).toBe(200);
  });

  it('the MCP update-page tool refuses an edit caller locking a database', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'edit']]);
    const { id: db } = await newDb(ali, 'Ajanın kilidi', [], [], { parent });
    const token = await mintToken(bea);
    expect(await mcpRefused(token, 'update-page', { id: db, locked: true })).toBe('forbidden');
    expect(await lockedOf(db)).toBe(0);
  });
});
