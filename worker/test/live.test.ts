import { env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import type { Level, Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { bootstrapOwner, createTeamspace, insertPage, newUser, ORIGIN, send, type Who } from './helpers';
import { until } from './room-client';

// Live database notices (Plan 4 Task 7, spec §9): GET /api/databases/:id/live upgrades to a
// hibernating WebSocket of the Workspace DO, tagged with the database id. After a write that moved
// the database the DO sends {"t":"changed","db","v"} (after a schema op {"t":"schema"}); the
// message carries no data, the client re-queries with its own permissions. The DO closes every
// socket after DB_LIVE_MAX_MS and the client reconnects through the Worker's access check.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@canli.test');
  ali = await newUser(owner, 'ali@canli.test', 'member');
  bea = await newUser(owner, 'bea@canli.test', 'member');
  can = await newUser(owner, 'can@canli.test', 'member');
  ts = await createTeamspace(owner, 'Canlı alan', 'closed');
});

async function pageFor(grants: [Who, Level][]): Promise<string> {
  const id = await insertPage({ title: 'Üst', createdBy: owner.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}
async function newDb(who: Who, title: string, properties: unknown[] = [], others: [Who, Level][] = []): Promise<{ id: string; parent: string; schema: Schema }> {
  const parent = await pageFor([[who, 'full'], ...others]);
  const res = await send('POST', '/api/databases', who, { parent: { kind: 'page', id: parent }, title, properties });
  expect(res.status).toBe(201);
  const out = (await res.json()) as { page: { id: string }; database: { schema: Schema } };
  return { id: out.page.id, parent, schema: out.database.schema };
}
const pid = (s: Schema, name: string) => s.properties.find((p) => p.name === name)!.id;
async function addRow(who: Who, db: string, row: unknown): Promise<string> {
  const res = await send('POST', `/api/databases/${db}/rows`, who, { rows: [row] });
  expect(res.status).toBe(201);
  return ((await res.json()) as { rows: { id: string }[] }).rows[0]!.id;
}
const dbVersion = async (db: string) => (await e.DB.prepare('SELECT version FROM databases WHERE page_id = ?').bind(db).first<number>('version'))!;
const workspaceStub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));

type Live = { ws: WebSocket; messages: Record<string, unknown>[]; closed: { code: number } | null; close(): void };

function liveRequest(db: string, who: Who, opts: { origin?: string; upgrade?: boolean } = {}): Promise<Response> {
  const headers: Record<string, string> = { cookie: who.cookie };
  if (opts.upgrade !== false) headers.upgrade = 'websocket';
  if (opts.origin) headers.origin = opts.origin;
  return SELF.fetch(`${ORIGIN}/api/databases/${db}/live`, { headers });
}
async function connect(db: string, who: Who): Promise<Live> {
  const res = await liveRequest(db, who, { origin: ORIGIN });
  if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade failed: ${res.status} ${await res.text()}`);
  const ws = res.webSocket;
  ws.accept();
  const live: Live = { ws, messages: [], closed: null, close: () => ws.close(1000, 'bitti') };
  ws.addEventListener('message', (m) => {
    live.messages.push(JSON.parse(String(m.data)) as Record<string, unknown>);
  });
  ws.addEventListener('close', (c) => {
    live.closed = { code: c.code };
  });
  return live;
}
async function refusal(res: Response) {
  const body = (await res.json()) as { code: string };
  return { status: res.status, code: body.code };
}

describe('live database notices', () => {
  it('a subscribed client gets {"t":"changed"} after another person\'s value write', async () => {
    const { id: db, schema } = await newDb(ali, 'Canlı', [{ name: 'Puan', type: 'number' }], [[bea, 'view']]);
    const row = await addRow(ali, db, { title: 'Bir' });
    const live = await connect(db, bea);
    const res = await send('PATCH', `/api/pages/${row}/properties`, ali, { values: { [pid(schema, 'Puan')]: 7 } });
    expect(res.status).toBe(200);
    await until(() => live.messages.length > 0, 3000, 'a changed notice');
    expect(live.messages).toEqual([{ t: 'changed', db, v: await dbVersion(db) }]);
    // A new row and a title PATCH (a write that bypasses the DO) are notices too.
    await addRow(ali, db, { title: 'İki' });
    await until(() => live.messages.length > 1, 3000, 'a second notice');
    expect((await send('PATCH', `/api/pages/${row}`, ali, { title: 'Bir (yeni)' })).status).toBe(200);
    await until(() => live.messages.length > 2, 3000, 'a notice after a bypass write');
    expect(live.messages.at(-1)).toEqual({ t: 'changed', db, v: await dbVersion(db) });
    live.close();
  });

  it('a schema op sends {"t":"schema"} with the schema_version to build the next edit on (P4-R82)', async () => {
    const { id: db } = await newDb(ali, 'Şemalı', [], [[bea, 'view']]);
    const live = await connect(db, bea);
    const res = await send('PATCH', `/api/databases/${db}/schema`, ali, { ops: [{ op: 'add', property: { name: 'Yeni', type: 'number' } }] });
    expect(res.status).toBe(200);
    await until(() => live.messages.length > 0, 3000, 'a schema notice');
    const sv = (await e.DB.prepare('SELECT schema_version FROM databases WHERE page_id = ?').bind(db).first<number>('schema_version'))!;
    expect(sv).toBeGreaterThan(0);
    expect(live.messages[0]).toEqual({ t: 'schema', db, v: await dbVersion(db), sv });
    live.close();
  });

  it('a write that recomputes another database notifies that database', async () => {
    const { id: a } = await newDb(ali, 'Kaynak', [{ name: 'N', type: 'number' }], [[bea, 'view']]);
    const { id: b } = await newDb(ali, 'Toplayan', [], [[bea, 'view']]);
    const sb = (await (await send('PATCH', `/api/databases/${b}/schema`, ali, { ops: [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: a } } }] })).json()) as { schema: Schema };
    const bag = pid(sb.schema, 'Bağ');
    const sa = (await (await send('GET', `/api/databases/${a}`, ali)).json()) as { database: { schema: Schema } };
    expect((await send('PATCH', `/api/databases/${b}/schema`, ali, { ops: [{ op: 'add', property: { name: 'Toplam', type: 'rollup', config: { relation: bag, target: pid(sa.database.schema, 'N'), function: 'sum' } } }] })).status).toBe(200);
    const src = await addRow(ali, a, { title: 'K', values: { [pid(sa.database.schema, 'N')]: 1 } });
    await addRow(ali, b, { title: 'T', values: { [bag]: [src] } });
    const live = await connect(b, bea);
    expect((await send('PATCH', `/api/pages/${src}/properties`, ali, { values: { [pid(sa.database.schema, 'N')]: 2 } })).status).toBe(200);
    await until(() => live.messages.length > 0, 3000, 'a notice for the recomputed database');
    expect(live.messages[0]).toEqual({ t: 'changed', db: b, v: await dbVersion(b) });
    live.close();
  });

  it('a foreign Origin → 403', async () => {
    const { id: db } = await newDb(ali, 'Köken');
    expect(await refusal(await liveRequest(db, ali, { origin: 'https://kotu.example' }))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await liveRequest(db, ali, { upgrade: false }))).toEqual({ status: 426, code: 'websocket_required' });
  });

  it('a viewer can subscribe; an invisible database → 404', async () => {
    const { id: db } = await newDb(ali, 'İzleme', [], [[bea, 'view']]);
    const live = await connect(db, bea);
    expect(live.ws.readyState).toBe(WebSocket.OPEN);
    live.close();
    expect(await refusal(await liveRequest(db, can, { origin: ORIGIN }))).toEqual({ status: 404, code: 'page_not_found' });
    const row = await addRow(ali, db, { title: 'Satır' });
    expect(await refusal(await liveRequest(row, ali, { origin: ORIGIN }))).toEqual({ status: 400, code: 'not_a_database' });
  });

  it('the DO holds no data in the messages', async () => {
    const { id: db, schema } = await newDb(ali, 'Verisiz', [{ name: 'Gizli not', type: 'rich_text' }], [[bea, 'view']]);
    const live = await connect(db, bea);
    const row = await addRow(ali, db, { title: 'Çok gizli başlık', values: { [pid(schema, 'Gizli not')]: [{ type: 'text', text: 'sır', styles: {} }] } });
    await send('PATCH', `/api/pages/${row}/properties`, ali, { values: { [pid(schema, 'Gizli not')]: [{ type: 'text', text: 'başka sır', styles: {} }] } });
    await until(() => live.messages.length >= 2, 3000, 'two notices');
    for (const m of live.messages) expect(Object.keys(m).sort()).toEqual(['db', 't', 'v']);
    expect(JSON.stringify(live.messages)).not.toMatch(/sır|gizli|Gizli/);
    live.close();
  });

  it('a live socket older than DB_LIVE_MAX_MS is closed by the alarm', async () => {
    const { id: db } = await newDb(ali, 'Eskiyen', [], [[bea, 'view']]);
    const old = await connect(db, bea);
    const fresh = await connect(db, ali);
    // The first socket was accepted long ago; the other one just now.
    await runInDurableObject(workspaceStub(), (_inst: Workspace, state: DurableObjectState) => {
      const sockets = state.getWebSockets(db);
      expect(sockets).toHaveLength(2);
      sockets[0]!.serializeAttachment({ at: Date.now() - 3_600_001 });
    });
    expect(await runDurableObjectAlarm(workspaceStub())).toBe(true);
    await until(() => old.closed !== null, 3000, 'the old socket to close');
    expect(old.closed).toEqual({ code: 4000 });
    expect(fresh.closed).toBeNull();
    // The alarm stays set for the fresh socket's expiry.
    expect(await runInDurableObject(workspaceStub(), (_inst: Workspace, state: DurableObjectState) => state.storage.getAlarm())).not.toBeNull();
    fresh.close();
  });

  it('an alarm for a socket leaves a pending recompute retry alone until it is due (P4-R62 M3)', async () => {
    const { id: db } = await newDb(ali, 'Erken', [], [[bea, 'view']]);
    const later = Date.now() + 10 * 60_000;
    // A retry 10 minutes away; the alarm comes now for a socket (which closed on its own meanwhile).
    await runInDurableObject(workspaceStub(), async (_inst: Workspace, state: DurableObjectState) => {
      await state.storage.put({ pending_recompute: [db], pending_recompute_tries: 2, pending_recompute_at: later });
      // Versions other tests' writes made due would set the alarm earlier (Task 9): not this test's.
      state.storage.sql.exec('DELETE FROM snapshot_due');
    });
    const live = await connect(db, bea);
    live.close();
    await until(() => live.closed !== null, 3000, 'the socket to close');
    // An alarm set for a socket's expiry, run before the retry's time.
    await runInDurableObject(workspaceStub(), (_inst: Workspace, state: DurableObjectState) => state.storage.setAlarm(Date.now() + 60_000));
    expect(await runDurableObjectAlarm(workspaceStub())).toBe(true);
    const left = await runInDurableObject(workspaceStub(), async (_inst: Workspace, state: DurableObjectState) => ({
      pending: await state.storage.get('pending_recompute'),
      tries: await state.storage.get('pending_recompute_tries'),
      at: await state.storage.get('pending_recompute_at'),
      alarm: await state.storage.getAlarm(),
    }));
    expect(left).toEqual({ pending: [db], tries: 2, at: later, alarm: later });
    await runInDurableObject(workspaceStub(), async (_inst: Workspace, state: DurableObjectState) => {
      await state.storage.delete(['pending_recompute', 'pending_recompute_tries', 'pending_recompute_at']);
      await state.storage.deleteAlarm();
    });
  });

  it('a reconnect after the person lost access → 404', async () => {
    const { id: db, parent } = await newDb(ali, 'Erişimi giden', [], [[bea, 'view']]);
    const live = await connect(db, bea);
    await e.DB.prepare('DELETE FROM acl_grants WHERE acl_id = ? AND principal = ?').bind(`c:${parent}`, `u:${bea.id}`).run();
    expect(await refusal(await liveRequest(db, bea, { origin: ORIGIN }))).toEqual({ status: 404, code: 'page_not_found' });
    live.close();
  });
});
