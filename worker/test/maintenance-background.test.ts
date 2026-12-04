import { createScheduledController, env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import type { Block, InlineContent } from '@ernation/shared';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { Files } from '../src/files/files-do';
import worker from '../src/index';
import { MAINTENANCE_RETRY_MS } from '../src/maintenance';
import { PageRoom } from '../src/rooms/page-room';
import { json } from './db-helpers';
import { bootstrapOwner, countingEnv, createTeamspace, insertPage, send, type Who } from './helpers';
import { workspaceStub } from './import-helpers';

// The background writers during the owner's maintenance (Plan 8 Task 12, P8-R105). Between the D1
// restore and the room reset, nothing that runs without a request may write the restored D1 from a
// state the restore made stale: a room's post-bookmark document, the Workspace DO's cache. Requests
// are refused at their door (maintenance.test.ts); these run on their own, so each skips by itself.
// The census lists every entry point that runs without a request (the Worker's handlers other than
// fetch, every Durable Object alarm) and every D1 write a room makes outside a request; a new one
// fails the first test until it is listed here with a check below.

const e = env as unknown as Env;
let owner: Who;
let ts = '';

const flag = (on: boolean) =>
  (on
    ? e.DB.prepare(`INSERT INTO meta (key, value) VALUES ('maintenance', '1') ON CONFLICT (key) DO UPDATE SET value = '1'`)
    : e.DB.prepare(`DELETE FROM meta WHERE key = 'maintenance'`)
  ).run();
const count = async (sql: string, ...binds: unknown[]) => Number(await e.DB.prepare(sql).bind(...binds).first('n'));
const roomOf = (id: string) => e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(id));

/** Every background writer, with how it skips (each has its test below). */
const BACKGROUND: Record<string, string> = {
  'worker.scheduled': 'the daily cron: one meta read first; while on, no job runs',
  'Workspace.alarm': 'due database versions, the relation cleanup, the backfills and the recompute retries: one meta read first; while on, it looks again in MAINTENANCE_RETRY_MS',
  'PageRoom.onAlarm/copy': 'the D1 copy of the body: its batch starts with the abort guard (flushStatements)',
  'PageRoom.onAlarm/snapshot': 'the auto version: its batch starts with the abort guard',
  'PageRoom.ensureIndexed': 'the block_index baseline a read of a room writes: its batch starts with the abort guard',
  'PageRoom.renameOwned': 'the comment ids of copied blocks: its batch starts with the abort guard',
};

const t = (text: string): InlineContent => ({ type: 'text', text, styles: {} });
const para = (text: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [t(text)], children: [] });
const toggle = (text: string, kids: Block[]): Block => ({ id: crypto.randomUUID(), type: 'toggleListItem', props: {}, content: [t(text)], children: kids });

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@arkaplan.test');
  ts = await createTeamspace(owner, 'Arka plan', 'open');
});

describe('the census of background writers', () => {
  it('lists every entry point that runs without a request: the Worker’s handlers but fetch, and every Durable Object alarm', () => {
    const handlers = Object.keys(worker).filter((k) => k !== 'fetch').map((k) => `worker.${k}`);
    const alarms = [['Workspace', Workspace], ['PageRoom', PageRoom], ['Files', Files]].flatMap(([name, cls]) =>
      ['alarm', 'onAlarm'].filter((m) => Object.getOwnPropertyNames((cls as { prototype: object }).prototype).includes(m)).map((m) => `${name as string}.${m}`),
    );
    const listed = new Set(Object.keys(BACKGROUND).map((k) => k.split('/')[0]!));
    expect([...handlers, ...alarms].filter((k) => !listed.has(k)), 'background entry points the census does not know').toEqual([]);
    expect(handlers.length + alarms.length).toBeGreaterThanOrEqual(3);
  });
});

describe('each background writer skips while maintenance is on', () => {
  afterEach(() => flag(false));

  it('worker.scheduled: no job runs (one D1 read), the next run after maintenance does', async () => {
    const old = await insertPage({ title: 'Eski çöp', createdBy: owner.id, teamspace: ts });
    await e.DB.prepare('UPDATE pages SET trashed_at = ?2 WHERE id = ?1').bind(old, Date.now() - 40 * 86_400_000).run();
    await flag(true);
    const { counted, n } = countingEnv(e as never);
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), counted as never);
    expect(n.d1).toBe(1);
    expect(await count('SELECT COUNT(*) AS n FROM pages WHERE id = ?1', old)).toBe(1);
    await flag(false);
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), e as never);
    expect(await count('SELECT COUNT(*) AS n FROM pages WHERE id = ?1', old)).toBe(0);
  });

  it('Workspace.alarm: a due database version waits and the alarm looks again later; after maintenance it is written', async () => {
    const db = (await json(await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Sürümlü', properties: [] }))).page.id as string;
    expect((await send('PATCH', `/api/databases/${db}/schema`, owner, { ops: [{ op: 'add', property: { name: 'Not', type: 'rich_text' } }] })).status).toBe(200);
    const versions = () => count(`SELECT COUNT(*) AS n FROM history WHERE page_id = ?1 AND format = 'database'`, db);
    const before = await versions();
    // Due now (its idle time is over), with the flag on.
    await flag(true);
    const at = Date.now();
    await runInDurableObject(workspaceStub(), async (_i: Workspace, state: DurableObjectState) => {
      state.storage.sql.exec('UPDATE snapshot_due SET first_at = 0, last_at = 0 WHERE db_id = ?', db);
      // Far ahead, so it never fires by itself mid-test; runDurableObjectAlarm runs it now.
      await state.storage.setAlarm(Date.now() + 3_600_000);
    });
    expect(await runDurableObjectAlarm(workspaceStub())).toBe(true);
    expect(await versions()).toBe(before);
    const next = await runInDurableObject(workspaceStub(), async (_i: Workspace, state: DurableObjectState) => ({
      due: state.storage.sql.exec('SELECT COUNT(*) AS n FROM snapshot_due WHERE db_id = ?', db).one().n,
      alarm: await state.storage.getAlarm(),
    }));
    expect(next.due).toBe(1);
    expect(next.alarm).toBeGreaterThanOrEqual(at + MAINTENANCE_RETRY_MS);
    await flag(false);
    expect(await runDurableObjectAlarm(workspaceStub())).toBe(true);
    expect(await versions()).toBe(before + 1);
  });

  it('PageRoom.onAlarm: neither the D1 copy nor the auto version lands; after maintenance both do', async () => {
    const page = await insertPage({ title: 'Kopyalanan', createdBy: owner.id, teamspace: ts });
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', markdown: 'İlk metin.' })).status).toBe(200);
    const history = () => count('SELECT COUNT(*) AS n FROM history WHERE page_id = ?1', page);
    const body = () => e.DB.prepare('SELECT content_text FROM pages WHERE id = ?1').bind(page).first<string>('content_text');
    const before = await history();
    // An edit in the room after the flag went on (a socket the room had not closed yet).
    await flag(true);
    await runInDurableObject(roomOf(page), async (inst: PageRoom) => {
      const d = new Y.Doc();
      Y.applyUpdate(d, Y.encodeStateAsUpdate(inst.document));
      const sv = Y.encodeStateVector(d);
      const { writeBlocks } = await import('@ernation/shared');
      writeBlocks(d, [para('Bakımda yazılan')], 'replace');
      const conn = { id: 'c-arka', state: { uid: owner.id, write: true }, readyState: 1, send() {}, close() {}, setState(this: { state: unknown }, v: unknown) { this.state = v; } };
      const update = Y.encodeStateAsUpdate(d, sv);
      const head = [0, 2];
      let len = update.length;
      while (len > 0x7f) {
        head.push((len & 0x7f) | 0x80);
        len >>>= 7;
      }
      head.push(len);
      const m = new Uint8Array(head.length + update.length);
      m.set(head);
      m.set(update, head.length);
      inst.handleMessage(conn as never, m);
      await inst.runDue(Date.now() + 3_600_000, { snapshot: true });
    });
    expect(await body()).not.toContain('Bakımda');
    expect(await history()).toBe(before);
    await flag(false);
    await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now() + 7_200_000, { snapshot: true }));
    expect(await body()).toContain('Bakımda yazılan');
    expect(await history()).toBeGreaterThan(before);
  });

  it('PageRoom.ensureIndexed: a read of a room writes no block_index baseline; after maintenance the next read does', async () => {
    const page = await insertPage({ title: 'İndekssiz', createdBy: owner.id, teamspace: ts });
    await e.DB.prepare('UPDATE pages SET content_json = ?2 WHERE id = ?1').bind(page, JSON.stringify([toggle('Aç', [para('iç')])])).run();
    const view = { pageId: page, uid: owner.id, agent: false, origin: 'https://ernation.test', lang: 'tr' as const, tz: 'UTC', times: { created_at: 1, edited_at: 1, created_by: owner.id, edited_by: owner.id } };
    const indexed = () => count('SELECT COUNT(*) AS n FROM block_index WHERE page_id = ?1', page);
    await flag(true);
    expect((await roomOf(page).blockChildren(null, null, 100, view)).ok).toBe(true);
    expect(await indexed()).toBe(0);
    await flag(false);
    expect((await roomOf(page).blockChildren(null, null, 100, view)).ok).toBe(true);
    expect(await indexed()).toBe(1);
  });

  it('PageRoom.renameOwned: the comment ids of copied blocks stay; after maintenance they move', async () => {
    const page = await insertPage({ title: 'Yeniden adlandırılan', createdBy: owner.id, teamspace: ts });
    const block = crypto.randomUUID();
    const thread = crypto.randomUUID();
    await e.DB.prepare(
      `INSERT INTO comment_threads (id, page_id, anchor, block_id, created_by, created_at, updated_at) VALUES (?1, ?2, 'block', ?3, ?4, 1, 1)`,
    ).bind(thread, page, block, owner.id).run();
    const blockOf = () => e.DB.prepare('SELECT block_id FROM comment_threads WHERE id = ?1').bind(thread).first<string>('block_id');
    await flag(true);
    const renamed = await runInDurableObject(roomOf(page), (inst: PageRoom) => (inst as unknown as { renameOwned(ids: string[]): Promise<boolean> }).renameOwned([block]));
    expect(renamed).toBe(false);
    expect(await blockOf()).toBe(block);
    await flag(false);
    await runInDurableObject(roomOf(page), (inst: PageRoom) => (inst as unknown as { renameOwned(ids: string[]): Promise<boolean> }).renameOwned([block]));
    expect(await blockOf()).not.toBe(block);
  });
});
