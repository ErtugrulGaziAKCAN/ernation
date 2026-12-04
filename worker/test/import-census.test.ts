import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/auth/crypto';
import type { DbResult } from '../src/databases/result';
import type { Caller } from '../src/databases/stub';
import { Workspace } from '../src/databases/workspace-do';
import { TOOLS } from '../src/mcp/tools';
import { PageRoom } from '../src/rooms/page-room';
import type { Env } from '../src/env';
import { checkRoomAccess } from '../src/rooms/access';
import { json } from './db-helpers';
import { bootstrapOwner, mintToken, ORIGIN, send, type Who } from './helpers';
import { call as mcpCall, initialize } from './mcp-helpers';
import { codeOf, importFixture, LOCKED, stampImported, workspaceStub, type ImportFixture } from './import-helpers';

// The route census of the import lock (Plan 8 Task 1, F6, Review Focus 5): every write route of the
// app and every public write method of the Workspace DO, fired at the import fixture (P, D, R),
// must answer 409 import_locked (403 restricted_resource on /v1). A route or method that is in none
// of the lists below fails the suite with its name: a new write path is either refused by the lock
// (through requireLive / checkLevel, guardWritable or checkRoomAccess) or listed here with the
// reason it never writes imported content. Ruling: "every new write path goes through one of the
// three choke points" (AGENTS.md).

const e = env as unknown as Env;
let owner: Who;
let fx: ImportFixture;
let linkOnP: string;
let caller: Caller;
/** Plan 7: the owner's access token, and a discussion on P with its first comment (made before P is imported). */
let token = '';
const onP = { thread: '', comment: '', block: '' };
const random = () => crypto.randomUUID();

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@sayim.test');
  caller = { id: owner.id, role: 'owner' };
  fx = await importFixture(owner, 'Takım', { stamp: false });
  const link = await send('POST', '/api/linked-views', owner, { host: fx.P, block: 'blok-p', database: fx.D });
  expect(link.status).toBe(201);
  linkOnP = (await json(link)).link.id;
  const th = await send('POST', `/api/pages/${fx.P}/threads`, owner, {
    initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Önceden', styles: {} }] }] }, metadata: { anchor: 'page' },
  });
  expect(th.status, await th.clone().text()).toBe(200);
  const thread = (await json(th)) as { id: string; comments: { id: string }[] };
  onP.thread = thread.id;
  onP.comment = thread.comments[0]!.id;
  token = await mintToken(owner);
  // Plan 7 Task 5: a container block on P (indexed: it has children), so block writes are fired at a block id as well as at P.
  const added = await v1('PATCH', `/v1/blocks/${fx.P}/children`, { children: [{ type: 'toggle', toggle: { rich_text: richText('Önceden'), children: [{ type: 'paragraph', paragraph: { rich_text: richText('İçinde') } }] } }] });
  expect(added.status, await added.clone().text()).toBe(200);
  onP.block = ((await added.json()) as { results: { id: string }[] }).results[0]!.id;
  await stampImported(fx);
});

type Fire = () => Promise<Response>;
const raw = (method: string, path: string, body: BodyInit, headers: Record<string, string>) =>
  SELF.fetch(ORIGIN + path, { method, headers: { cookie: owner.cookie, ...headers }, body });
/** A /v1 call with the owner's token (Plan 7). */
const v1 = (method: string, path: string, body?: unknown) =>
  SELF.fetch(ORIGIN + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
const richText = (content: string) => [{ type: 'text', text: { content } }];

/** Every write route that can reach a page, database or row: how to fire it at the fixture. */
const WRITES: Record<string, Fire> = {
  'POST /api/pages': () => send('POST', '/api/pages', owner, { parent: { kind: 'page', id: fx.P }, title: 'Alt' }),
  'PATCH /api/pages/:id': () => send('PATCH', `/api/pages/${fx.P}`, owner, { title: 'x' }),
  'DELETE /api/pages/:id': () => send('DELETE', `/api/pages/${fx.P}`, owner),
  'PUT /api/pages/:id/content': () => send('PUT', `/api/pages/${fx.P}/content`, owner, { mode: 'append', markdown: 'x' }),
  'PATCH /api/pages/:id/properties': () => send('PATCH', `/api/pages/${fx.R}/properties`, owner, { values: { [fx.puan]: 1 } }),
  'POST /api/pages/:id/move': () => send('POST', `/api/pages/${fx.P}/move`, owner, { parent: { kind: 'teamspace', id: fx.teamspace } }),
  'POST /api/pages/:id/restore': () => send('POST', `/api/pages/${fx.P}/restore`, owner, {}),
  'POST /api/pages/:id/duplicate': () => send('POST', `/api/pages/${fx.P}/duplicate`, owner, {}),
  'POST /api/pages/:id/apply-template': () => send('POST', `/api/pages/${fx.R}/apply-template`, owner, { template: random(), tz: 'Europe/Istanbul' }),
  'POST /api/pages/:id/history/:vid/restore': () => send('POST', `/api/pages/${fx.P}/history/${random()}/restore`, owner, {}),
  'PUT /api/pages/:id/share': () => send('PUT', `/api/pages/${fx.P}/share`, owner, { principal: 'w', level: 'edit' }),
  'DELETE /api/pages/:id/share/:principal': () => send('DELETE', `/api/pages/${fx.P}/share/w`, owner),
  'POST /api/pages/:id/share/reset': () => send('POST', `/api/pages/${fx.P}/share/reset`, owner, {}),
  'POST /api/pages/:id/threads': () =>
    send('POST', `/api/pages/${fx.P}/threads`, owner, { initialComment: { body: [{ type: 'paragraph', content: [] }] }, metadata: { anchor: 'page' } }),
  'POST /api/pages/:id/threads/:t/addToDocument': () =>
    send('POST', `/api/pages/${fx.P}/threads/${random()}/addToDocument`, owner, { selection: { yjs: { anchor: 1, head: 2 } } }),
  'POST /api/pages/:id/threads/:t/comments': () => send('POST', `/api/pages/${fx.P}/threads/${random()}/comments`, owner, { comment: { body: [] } }),
  'PUT /api/pages/:id/threads/:t/comments/:c': () => send('PUT', `/api/pages/${fx.P}/threads/${random()}/comments/${random()}`, owner, { comment: { body: [] } }),
  'DELETE /api/pages/:id/threads/:t/comments/:c': () => send('DELETE', `/api/pages/${fx.P}/threads/${random()}/comments/${random()}`, owner),
  'DELETE /api/pages/:id/threads/:t': () => send('DELETE', `/api/pages/${fx.P}/threads/${random()}`, owner),
  'POST /api/pages/:id/threads/:t/resolve': () => send('POST', `/api/pages/${fx.P}/threads/${random()}/resolve`, owner, {}),
  'POST /api/pages/:id/threads/:t/unresolve': () => send('POST', `/api/pages/${fx.P}/threads/${random()}/unresolve`, owner, {}),
  'POST /api/pages/:id/threads/:t/comments/:c/reactions': () =>
    send('POST', `/api/pages/${fx.P}/threads/${random()}/comments/${random()}/reactions`, owner, { emoji: '👍' }),
  'DELETE /api/pages/:id/threads/:t/comments/:c/reactions/:emoji': () =>
    send('DELETE', `/api/pages/${fx.P}/threads/${random()}/comments/${random()}/reactions/${encodeURIComponent('👍')}`, owner),
  'DELETE /api/trash/:id': () => send('DELETE', `/api/trash/${fx.P}`, owner),
  'POST /api/files': () => raw('POST', `/api/files?page=${fx.P}&name=a.txt`, 'abc', { 'content-type': 'text/plain' }),
  'POST /api/files/copy': () => send('POST', '/api/files/copy', owner, { url: `/api/files/${fx.Q}/${fx.file}`, page: fx.P }),
  'POST /api/databases': () => send('POST', '/api/databases', owner, { parent: { kind: 'page', id: fx.P }, title: 'Alt tablo' }),
  'POST /api/databases/:id/duplicate': () => send('POST', `/api/databases/${fx.D}/duplicate`, owner, {}),
  'POST /api/databases/:id/forms/:viewId/responses': () => send('POST', `/api/databases/${fx.D}/forms/${fx.view}/responses`, owner, { answers: {} }),
  'POST /api/databases/:id/placement': () => send('POST', `/api/databases/${fx.D}/placement`, owner, { inline: true }),
  'POST /api/databases/:id/rows': () => send('POST', `/api/databases/${fx.D}/rows`, owner, { rows: [{ title: 'x' }] }),
  'POST /api/databases/:id/rows/:rowId/duplicate': () => send('POST', `/api/databases/${fx.D}/rows/${fx.R}/duplicate`, owner, {}),
  'POST /api/databases/:id/rows/from-template': () => send('POST', `/api/databases/${fx.D}/rows/from-template`, owner, { tz: 'Europe/Istanbul' }),
  'POST /api/databases/:id/rows/import': () => send('POST', `/api/databases/${fx.D}/rows/import`, owner, { rows: [{ title: 'x' }] }),
  'POST /api/databases/:id/rows/move': () => send('POST', `/api/databases/${fx.D}/rows/move`, owner, { moves: [{ id: fx.R, after: null }] }),
  'POST /api/databases/:id/templates': () => send('POST', `/api/databases/${fx.D}/templates`, owner, {}),
  'PUT /api/databases/:id/default-template': () => send('PUT', `/api/databases/${fx.D}/default-template`, owner, { template: null }),
  'PATCH /api/databases/:id/schema': () => send('PATCH', `/api/databases/${fx.D}/schema`, owner, { ops: [{ op: 'add', property: { name: 'Yeni', type: 'rich_text' } }] }),
  'PATCH /api/databases/:id/views': () => send('PATCH', `/api/databases/${fx.D}/views`, owner, { ops: [{ op: 'add', view: { type: 'board', name: 'Pano' } }] }),
  'PATCH /api/databases/:id/layout': () => send('PATCH', `/api/databases/${fx.D}/layout`, owner, { layout: {} }),
  'POST /api/linked-views': () => send('POST', '/api/linked-views', owner, { host: fx.P, block: 'blok-yeni', database: fx.E }),
  'PATCH /api/linked-views/:id': () => send('PATCH', `/api/linked-views/${linkOnP}`, owner, { ops: [{ op: 'add', view: { type: 'list', name: 'L' } }] }),
  'DELETE /api/linked-views/:id': () => send('DELETE', `/api/linked-views/${linkOnP}?block=blok-p&host=${fx.P}`, owner),
  // Plan 7: the Notion-shaped API writes (/v1 answers 403 restricted_resource, ernation_code import_locked).
  'POST /v1/pages': () => v1('POST', '/v1/pages', { parent: { page_id: fx.P }, properties: { title: { title: richText('Ajan') } } }),
  'PATCH /v1/pages/:id': () => v1('PATCH', `/v1/pages/${fx.P}`, { icon: { type: 'emoji', emoji: '🤖' } }),
  'PATCH /v1/pages/:id/markdown': () => v1('PATCH', `/v1/pages/${fx.P}/markdown`, { type: 'insert_content', insert_content: { content: 'ajan' } }),
  'POST /v1/pages/:id/move': () => v1('POST', `/v1/pages/${fx.P}/move`, { parent: { page_id: fx.Q } }),
  'POST /v1/databases': () => v1('POST', '/v1/databases', { parent: { type: 'page_id', page_id: fx.P }, title: richText('Ajan'), initial_data_source: { properties: {} } }),
  'PATCH /v1/databases/:id': () => v1('PATCH', `/v1/databases/${fx.D}`, { title: richText('Ajan') }),
  'PATCH /v1/data_sources/:id': () => v1('PATCH', `/v1/data_sources/${fx.D}`, { title: richText('Ajan') }),
  'POST /v1/comments': () => v1('POST', '/v1/comments', { parent: { page_id: fx.P }, rich_text: richText('Ajan') }),
  'PATCH /v1/comments/:id': () => v1('PATCH', `/v1/comments/${onP.comment}`, { rich_text: richText('Ajan') }),
  'DELETE /v1/comments/:id': () => v1('DELETE', `/v1/comments/${onP.comment}`),
  'POST /v1/views': () => v1('POST', '/v1/views', { database_id: fx.D, type: 'table', name: 'Ajan' }),
  'PATCH /v1/views/:id': () => v1('PATCH', `/v1/views/${fx.view}`, { name: 'Ajan' }),
  'DELETE /v1/views/:id': () => v1('DELETE', `/v1/views/${fx.view}`),
  // Plan 7 Task 5: block writes (the page's own id; a container block id resolves to the same page).
  'PATCH /v1/blocks/:id/children': () => v1('PATCH', `/v1/blocks/${fx.P}/children`, { children: [{ type: 'paragraph', paragraph: { rich_text: richText('Ajan') } }] }),
  'PATCH /v1/blocks/:id': () => v1('PATCH', `/v1/blocks/${fx.P}`, { paragraph: { rich_text: richText('Ajan') } }),
  'DELETE /v1/blocks/:id': () => v1('DELETE', `/v1/blocks/${fx.P}`),
  // Plan 7 Task 9b: a database's description.
  'PATCH /api/databases/:id/description': () => send('PATCH', `/api/databases/${fx.D}/description`, owner, { description: [{ type: 'text', text: 'Ajan', styles: {} }] }),
  // A guest invited to a page is a share of it.
  'POST /auth/invite': () => send('POST', '/auth/invite', owner, { email: 'misafir@sayim.test', role: 'guest', page_id: fx.P, level: 'view' }),
};

/** Writes that never reach imported content, each with its reason. */
const NOT_CONTENT: Record<string, string> = {
  'PUT /api/favorites/:pageId': 'a person’s own sidebar, allowed on imported pages (P8-R2)',
  'DELETE /api/favorites/:pageId': 'a person’s own sidebar',
  'POST /api/pages/previews': 'a read sent as POST',
  'POST /api/pages/titles': 'a read sent as POST',
  'POST /api/search': 'a read sent as POST',
  'POST /api/databases/:id/query': 'a read sent as POST',
  'POST /api/databases/:id/rows/read': 'a read sent as POST',
  'POST /api/databases/:id/export': 'a read (CSV) sent as POST',
  'POST /api/export/pages': 'a read (export) sent as POST',
  'POST /api/export/plan': 'a read (export) sent as POST',
  'POST /api/export/visible': 'a read (export) sent as POST',
  'POST /api/export/workspace/plan': 'a read (export) sent as POST',
  'POST /api/tokens': 'credentials',
  'DELETE /api/tokens/:id': 'credentials',
  'DELETE /api/connections/:id': 'credentials',
  'PATCH /api/users/:id': 'people',
  'DELETE /api/invites/:id': 'people',
  'POST /api/signups/:id/approve': 'people',
  'POST /api/signups/:id/reject': 'people',
  'PATCH /api/workspace': 'workspace settings',
  'POST /api/workspace/rooms/reset': 'the owner’s room reset after a D1 restore (empties stored room state, writes no page)',
  'POST /api/workspace/maintenance': 'the owner’s maintenance flag (writes meta only)',
  'POST /api/workspace/files/reconcile': 'the owner’s chunk reconcile after a D1 restore (deletes chunks of files D1 does not hold)',
  'POST /api/teamspaces': 'teamspaces',
  'PATCH /api/teamspaces/:id': 'teamspaces',
  'POST /api/teamspaces/:id/archive': 'teamspaces',
  'POST /api/teamspaces/:id/restore': 'teamspaces',
  'POST /api/teamspaces/:id/join': 'teamspaces',
  'POST /api/teamspaces/:id/members': 'teamspaces',
  'DELETE /api/teamspaces/:id/members/:userId': 'teamspaces',
  'POST /api/import/runs': 'the import itself (owner session)',
  'POST /api/import/runs/:id/keys': 'the import itself (owner session)',
  'POST /api/import/runs/:id/close': 'the import itself (owner session)',
  'POST /api/import/runs/:id/discard': 'the import itself (owner session): deletes the run’s own pages for good',
  'POST /api/import/settle/:dbId': 'the import key’s own (run items only, F7)',
  'POST /api/import/notion': 'the import key’s own read-back in Notion shape (run items only, F7; writes nothing)',
  'POST /api/import/users': 'the import key’s own (the people map: users rows, not imported content)',
  'POST /api/import/batch': 'the import key’s own: the one writer of imported content (Workspace.importBatch), records scoped to the run (F7)',
  'POST /api/import/file': 'the import key’s own (Task 4): a file of a page of the run (run items only, F7), never a session or token',
  // Plan 9 (P9-R69/F14): the backup door takes only the backup key, never a session or token.
  'POST /api/backup/rows/:table/by-id': 'a read sent as POST (backup key only)',
  'POST /api/backup/files/missing': 'a read sent as POST (backup key only)',
  'POST /api/backup/workspace/reset': 'backup key only: resets the Workspace DO’s transient state after a rewind, writes no imported content',
  'POST /api/backup/rooms/reset': 'backup key only: empties stored room state after a rewind, writes no imported content',
  'POST /api/backup/restore/open': 'backup key only; restore routes 404 outside RESTORE_MODE and refuse a non-empty target; never reach imported content of an open run',
  'POST /api/backup/restore/rows/:table': 'backup key only; restore routes 404 outside RESTORE_MODE and refuse a non-empty target; never reach imported content of an open run',
  'POST /api/backup/restore/cell/:table/:column': 'backup key only; restore routes 404 outside RESTORE_MODE and refuse a non-empty target; never reach imported content of an open run',
  'PUT /api/backup/restore/files/:id': 'backup key only: writes chunks of a file whose row exists and has none, never imported content (heal and restore)',
  'PUT /api/backup/restore/rooms/:id/state': 'backup key only; restore routes 404 outside RESTORE_MODE and refuse a non-empty target; never reach imported content of an open run',
  'POST /api/backup/restore/close': 'backup key only; restore routes 404 outside RESTORE_MODE and refuse a non-empty target; never reach imported content of an open run',
  'POST /api/backup/report': 'backup key only: a backup_runs row and the owners’ system Inbox items, never content (Plan 9 Task 3)',
  'POST /auth/desktop/cancel': 'sign-in',
  'POST /auth/desktop/redeem': 'sign-in',
  'POST /auth/join': 'sign-in',
  'POST /auth/login': 'sign-in',
  'POST /auth/logout': 'sign-in',
  'POST /auth/logout-all': 'sign-in',
  'POST /auth/password': 'sign-in',
  'POST /auth/password/remove': 'sign-in',
  'POST /auth/reset': 'sign-in',
  'POST /auth/signup': 'sign-in',
  'POST /authorize': 'OAuth consent',
  // Plan 6 / Plan 7.
  'POST /api/inbox/read': 'a person’s own Inbox',
  'POST /api/inbox/archive': 'a person’s own Inbox',
  'POST /v1/search': 'a read sent as POST',
  'POST /v1/data_sources/:id/query': 'a read sent as POST',
  'POST /v1/data_sources': 'always refused: a database has one data source (400 single_data_source)',
  'POST /v1/file_uploads': 'a staged upload of the caller’s own; it reaches a page only when a page write attaches it (those writes are listed)',
  'POST /v1/file_uploads/:id/send': 'a staged upload of the caller’s own (as above)',
};

/** GET routes that write: the live editor's socket (its write right comes from checkRoomAccess). */
const GET_WRITES: Record<string, () => Promise<void>> = {
  'GET /api/rooms/:id': async () => {
    const hash = await sha256Hex(/^ern_session=(.*)$/.exec(owner.cookie)![1]!);
    expect((await checkRoomAccess(e.DB, fx.P, { kind: 'session', hash }))?.level, 'a room on P').toBe('view');
    expect((await checkRoomAccess(e.DB, fx.R, { kind: 'session', hash }))?.level, 'a room on R').toBe('view');
  },
};

describe('the route census', () => {
  it('every write route and DO write method refuses an imported fixture', async () => {
    const routes = new Set<string>();
    for (const r of app.routes) if (r.method !== 'ALL') routes.add(`${r.method} ${r.path}`);
    const unknown: string[] = [];
    const notRefused: string[] = [];
    for (const route of [...routes].sort()) {
      const [method, path] = route.split(' ') as [string, string];
      if (method === 'GET' || method === 'HEAD') {
        if (GET_WRITES[route]) await GET_WRITES[route]!();
        continue;
      }
      if (NOT_CONTENT[route]) continue;
      const fire = WRITES[route];
      if (!fire) {
        unknown.push(route);
        continue;
      }
      const got = await codeOf(await fire());
      const want = path === '/v1' || path.startsWith('/v1/') ? { status: 403, code: 'import_locked' } : LOCKED;
      if (got.status !== want.status || got.code !== want.code) notRefused.push(`${route} → ${got.status} ${got.code}`);
    }
    expect(unknown, 'routes the census does not know: refuse imported content through the lock, or list them with a reason').toEqual([]);
    expect(notRefused, 'write routes that do not refuse imported content').toEqual([]);
    // The inserts under P ride in the batch before the check: nothing landed.
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?').bind(fx.P).first('n')).toBe(0);
    // Every route the lists name still exists (a renamed route must be listed again).
    for (const route of [...Object.keys(WRITES), ...Object.keys(NOT_CONTENT), ...Object.keys(GET_WRITES)]) expect(routes.has(route), route).toBe(true);
  });

  it('every public write method of the Workspace DO refuses the fixture', async () => {
    const vid = random();
    // The DO's write methods, fired at P, D and R as a caller with every right on them.
    const writes: Record<string, (w: Workspace) => Promise<DbResult<unknown>>> = {
      updateSchema: (w) => w.updateSchema(caller, fx.D, [{ op: 'add', property: { name: 'Yeni', type: 'rich_text' } }]),
      updateViews: (w) => w.updateViews(caller, { db: fx.D }, [{ op: 'add', view: { type: 'board', name: 'Pano' } }]),
      setLayout: (w) => w.setLayout(caller, fx.D, {}),
      createLinkedView: (w) => w.createLinkedView(caller, { host: fx.P, block: 'blok-do', database: fx.E }),
      deleteLinkedView: (w) => w.deleteLinkedView(caller, linkOnP, { block: 'blok-p', host: fx.P }),
      inline: (w) => w.inline(caller, fx.D, true),
      importRows: (w) => w.importRows(caller, fx.D, [{ title: 'x' }]),
      restore: (w) => w.restore(caller, fx.D, vid),
      duplicatePages: (w) => w.duplicatePages(caller, fx.P),
      duplicateRow: (w) => w.duplicateRow(caller, fx.D, fx.R),
      createTemplate: (w) => w.createTemplate(caller, fx.D, {}),
      setDefaultTemplate: (w) => w.setDefaultTemplate(caller, fx.D, { template: null }),
      createFromTemplate: (w) => w.createFromTemplate(caller, fx.D, { tz: 'Europe/Istanbul' }),
      applyTemplate: (w) => w.applyTemplate(caller, fx.R, { template: random(), tz: 'Europe/Istanbul' }),
      trashRow: (w) => w.trashRow(caller, fx.R),
      restoreRow: (w) => w.restoreRow(caller, fx.R),
      createRows: (w) => w.createRows(caller, fx.D, [{ title: 'x' }]),
      submitForm: (w) => w.submitForm(caller, fx.D, fx.view, {}),
      writeValues: (w) => w.writeValues(caller, fx.R, { [fx.puan]: 1 }),
      moveRows: (w) => w.moveRows(caller, fx.D, [{ id: fx.R, after: null }]),
      // Plan 7 Task 4b: a row out of its database, a page into one.
      movePage: (w) => w.movePage({ ...caller, via: 'session' }, fx.R, { parent: { kind: 'teamspace', id: fx.teamspace } }, { into: null, out: fx.D }),
      // Plan 7 Task 9b: a database's description.
      describe: (w) => w.describe(caller, fx.D, { description: [{ type: 'text', text: 'Ajan', styles: {} }], merge: 'agent', origin: ORIGIN }),
    };
    /** Methods that write nothing a person asked for, with the reason. */
    const others: Record<string, string> = {
      constructor: 'the class',
      fetch: 'a live database socket (reads)',
      webSocketMessage: 'sockets',
      webSocketClose: 'sockets',
      ensure: 'a cache read',
      query: 'a read',
      exportCsv: 'a read',
      rows: 'a read',
      listTemplates: 'a read',
      versionPreview: 'a read',
      alarm: 'the system: versions, recomputes, backfill',
      startBackfill: 'the system: search backfill',
      backfill: 'the system: search backfill',
      purgedRows: 'the system: rows deleted for good leave relations',
      resetAfterRewind: 'the room reset after a D1 restore (or the backup key): forgets the cache and transient state, writes no imported content',
      forget: 'an import discard: forgets the databases it deleted, writes nothing',
      touched: 'the system: recompute after a bypass write',
      importClose: 'the import’s close',
      importBatch: 'the import key’s own writer of imported content (Task 3): the one write path that skips the lock',
      // Plan 8 Task 4: the import key's settle (computed values of the run's rows) and its read-back.
      importSettle: 'the import key’s own: computed values of the run’s rows only (guarded by import_run and the open run)',
      importValues: 'a read (the import key’s read-back, F31)',
      importRooms: 'private (the import’s room calls, inside importBatch)',
      // Inside the class only (`private`): every one runs within a public method above.
      importRefusal: 'private', formRefusal: 'private', noteForm: 'private', duplicateRefusal: 'private', noteDuplicate: 'private',
      countingCtx: 'private', recomputeAfter: 'private', d1: 'private', rowsCtx: 'private', liveMax: 'private', dependantTypes: 'private',
      announce: 'private', timing: 'private', noteWrites: 'private', schedule: 'private', lock: 'private', markPending: 'private',
      rearmPending: 'private', backfillStep: 'private', snapshotsDue: 'private', copyOpts: 'private', afterWrite: 'private',
      afterBypass: 'private', runCleanup: 'private', learnImport: 'private', startBackfillLocked: 'private',
      // Plan 6 / Plan 7.
      kickBackfill: 'the system: search backfill', scheduleNow: 'private', lockFor: 'private (lock with the template rule, P7-R88)',
      notionPage: 'a read (GET /v1/pages/:id)', propertyItems: 'a read (GET /v1/pages/:id/properties/:propId)',
      // Plan 7 Task 8: MCP query mode sql reads imported content (a read; it never writes, see below).
      sql: 'a read (MCP query mode sql): snapshots of the rows, tables in the ernation-sql runner', sqlCall: 'private (inside sql)',
    };
    const unknown = Object.getOwnPropertyNames(Workspace.prototype).filter((m) => !(m in writes) && !(m in others));
    expect(unknown, 'Workspace methods the census does not know').toEqual([]);
    const notRefused: string[] = [];
    for (const [name, call] of Object.entries(writes)) {
      const r = await runInDurableObject(workspaceStub(), (w: Workspace) => call(w));
      if (r.ok || r.status !== 409 || r.code !== 'import_locked') notRefused.push(`${name} → ${r.ok ? 'ok' : `${r.status} ${r.code}`}`);
    }
    expect(notRefused, 'Workspace write methods that do not refuse imported content').toEqual([]);
  });

  it('every MCP write tool refuses the fixture (tool error import_locked)', async () => {
    const token = await mintToken(owner);
    await initialize(token);
    // Each write tool (readOnlyHint false), fired at P, D or R.
    const writes: Record<string, Record<string, unknown>> = {
      'create-pages': { parent: { type: 'page', id: fx.P }, pages: [{ title: 'Ajan' }] },
      'update-page': { id: fx.P, title: 'Ajan' },
      'create-database': { parent: { type: 'page', id: fx.P }, title: 'Ajan tablosu' },
      'update-database': { id: fx.D, changes: [{ add: { name: 'Ajan', type: 'rich_text' } }] },
      'move-pages': { ids: [fx.P], parent: { type: 'teamspace', id: fx.teamspace } },
      'trash-page': { id: fx.P },
      'restore-page': { id: fx.P },
      'duplicate-page': { id: fx.P },
      'share-page': { id: fx.P, principal: 'everyone', level: 'edit' },
      'unshare-page': { id: fx.P, principal: 'everyone' },
      // Plan 7 Tasks 6 and 7.
      'create-comment': { page: fx.P, markdown: 'Ajan' },
      'update-comment': { comment: onP.comment, markdown: 'Ajan' },
      'delete-comment': { comment: onP.comment },
      'set-discussion-resolved': { discussion: onP.thread, resolved: true },
      'set-comment-reaction': { comment: onP.comment, emoji: '👍', on: true },
      'create-view': { database: fx.D, type: 'table', name: 'Ajan' },
      'update-view': { view: fx.view, name: 'Ajan' },
      'create-attachment': { page: fx.P, name: 'ajan.txt', data_base64: 'YQ==' },
      'restore-version': { page: fx.P, version: random() },
    };
    /** Write tools that never write imported content, with the reason. */
    const notContent: Record<string, string> = { 'update-favorites': 'a person’s own sidebar, allowed on imported pages (P8-R2)' };
    const reads: Record<string, string> = {
      search: 'a read', fetch: 'a read', query: 'a read', 'list-teamspaces': 'a read', 'get-teamspace': 'a read', 'get-share': 'a read',
      'list-users': 'a read', 'get-self': 'a read',
      'get-comments': 'a read', 'get-view': 'a read', 'get-file-download-urls': 'a read', 'list-versions': 'a read', 'get-version': 'a read',
      'list-favorites': 'a read',
    };
    const unknown = TOOLS.filter((t) => !(t.name in writes) && !(t.name in reads) && !(t.name in notContent)).map((t) => t.name);
    expect(unknown, 'MCP tools the census does not know').toEqual([]);
    for (const t of TOOLS) {
      if (t.name in reads) expect(t.annotations?.readOnlyHint, `${t.name} is listed as a read`).toBe(true);
    }
    const notRefused: string[] = [];
    for (const [name, args] of Object.entries(writes)) {
      const r = await mcpCall(token, name, args);
      const code = (r.data as { error?: { code?: string } })?.error?.code;
      if (!r.isError || code !== 'import_locked') notRefused.push(`${name} → ${r.isError ? code : 'ok'}`);
    }
    expect(notRefused, 'MCP write tools that do not refuse imported content').toEqual([]);
    expect(await e.DB.prepare('SELECT title FROM pages WHERE id = ?').bind(fx.P).first('title')).toBe('Notion sayfası');
  });

  it('every PageRoom method is known: its writes are reached only through entries this census fires', () => {
    // A room trusts its caller's checks: each write method names the census entries (routes above, MCP
    // tools, Workspace methods) that reach it, so a new caller is fired here, and a new method must be listed.
    const writes: Record<string, string[]> = {
      writeContent: ['PUT /api/pages/:id/content', 'POST /api/pages', 'POST /api/pages/:id/move', 'POST /api/pages/:id/restore', 'POST /api/pages/:id/apply-template', 'POST /api/databases/:id/placement'],
      threadOp: ['POST /api/pages/:id/threads', 'POST /api/pages/:id/threads/:t/comments', 'PUT /api/pages/:id/threads/:t/comments/:c'],
      restore: ['POST /api/pages/:id/history/:vid/restore'],
      pageMeta: ['PATCH /api/pages/:id'],
      // Plan 7 Task 4: anchor / match / whole-body edits of tokens and AI connections.
      editContent: ['PATCH /v1/pages/:id/markdown'],
      // Plan 7 Task 5: block appends, updates and deletes (located() refuses imported pages first).
      blockOps: ['PATCH /v1/blocks/:id/children', 'PATCH /v1/blocks/:id', 'DELETE /v1/blocks/:id'],
    };
    /** Room writes only the import key reaches (Workspace.importBatch, which skips the lock: Plan 8 Tasks 3–4), with the reason. */
    const importOnly: Record<string, string> = {
      importContent: 'POST /api/import/batch: a changed body of the run’s page (the import key is its only writer, F42)',
      importWrite: 'inside importContent (its Yjs write, after the run-guarded D1 write)',
    };
    const others: Record<string, string> = {
      constructor: 'the class', roomEnv: 'its bindings', onLoad: 'loading its state', seed: 'loading its state', listen: 'sockets',
      isReadOnly: 'the socket write right (checkRoomAccess)', wouldOverflow: 'size checks', refuseFull: 'size checks', tooLarge: 'size checks',
      onConnect: 'sockets: the upgrade route set the right (checkRoomAccess)', onMessage: 'socket updates: the connection’s write right', getConnections: 'sockets',
      onStart: 'loading its state', sendBlind: 'sockets', everyone: 'sockets', isStale: 'rechecks', holdStale: 'rechecks', applyChecked: 'socket updates after a recheck',
      recheck: 'rechecks (checkRoomAccess)', recheckNow: 'rechecks (checkRoomAccess)', handleAwareness: 'presence', handleMessage: 'socket updates: the connection’s write right',
      resync: 'sockets', onCustomMessage: 'sockets', onSave: 'its own D1 copy of what was accepted', saveLocal: 'its own storage', bodyState: 'a read', saveClock: 'its own storage',
      schedule: 'its alarm', onClose: 'sockets', onAlarm: 'its alarm: the D1 copy and version snapshots', runDue: 'flushes what was accepted', queueRun: 'flushes',
      runDueNow: 'flushes', d1Copy: 'the D1 copy of what was accepted', currentMarkdown: 'a read', restoreNow: 'inside restore', keepCurrent: 'inside restore',
      thaw: 'inside restore', storedMeta: 'a read', warnOnce: 'logs', purge: 'the system: rooms of pages deleted for good',
      // Plan 6 / Plan 7.
      refState: 'its own stored link state (Plan 6 page_links)', saveRefs: 'its own stored link state', versionMarkdown: 'a read (MCP get-version)',
      writeContentNow: 'inside writeContent', editNow: 'inside editContent', editPlanned: 'inside editContent',
      agentBusy: 'the agent edit budget (P7-R70)', chargeAgent: 'the agent edit budget (P7-R70)',
      // Plan 7 Task 5: the container block index and block reads.
      indexState: 'its own stored block index state', saveIndex: 'its own stored block index state',
      ensureIndexed: 'the system: its own block_index rows (first owner wins), not content',
      renameOwned: 'the system: new ids for copied blocks it does not own (block_index), inside ensureIndexed and the D1 copy',
      currentBlocks: 'a read', blockRoom: 'a read (the room a block call runs in)', blockContext: 'a read', blockChildren: 'a read (GET /v1/blocks/:id/children)',
      blockRead: 'a read (GET /v1/blocks/:id)', blockFiles: 'a read (signed file urls)', blockOpsNow: 'inside blockOps', blockOpsPlanned: 'inside blockOps',
      // Plan 7 Task 9c: where the body's databases sit (databases.parent_block), written with the D1 copy of what was accepted.
      placementState: 'its own stored placement state', savePlacements: 'its own stored placement state',
      // Plan 9 Task 2: the epoch guard and the backup's room state (backup key only).
      roomBatch: 'the one way the room writes D1: the epoch guard first (P9-R64)', roomRun: 'inside roomBatch', guardedDb: 'the comment ops’ D1: its batch is roomBatch',
      endStale: 'the room ending itself after a failed epoch guard', holdsNewerThanD1: 'reads the room clock', adoptEpoch: 'reads meta, sets the clock epoch (no D1 write)', noteLag: 'its own room_d1_lag row (not content)',
      exportState: 'a read (the backup door’s room state)',
      importState: 'POST /api/backup: restores a room’s state into an empty room (backup key only, Plan 9 restore)',
      // P5b-R45: a version as the history preview reads it (masked for its reader).
      versionSnapshot: 'a read (GET /api/pages/:id/history/:vid)',
    };
    const names = Object.getOwnPropertyNames(PageRoom.prototype);
    expect(names.filter((m) => !(m in writes) && !(m in others) && !(m in importOnly)), 'PageRoom methods the census does not know').toEqual([]);
    const fired = new Set(Object.keys(WRITES));
    for (const [m, entries] of Object.entries(writes)) for (const entry of entries) expect(fired.has(entry), `${m} via ${entry}`).toBe(true);
  });
});

// Plan 7 Task 4b moves pages into data sources and rows out of them: while the run is open nothing
// moves into or out of imported content, on any surface (Plan 8 F6).
describe('moves into and out of imported content (Plan 7 Task 4b)', () => {
  it('a page into an imported page or database, and an imported row out of its database, are refused everywhere; nothing moves', async () => {
    const where = () => e.DB.prepare('SELECT id, parent_id, kind FROM pages WHERE id IN (?, ?) ORDER BY id').bind(fx.Q, fx.R).all();
    const before = (await where()).results;
    const v1 = (method: string, path: string, body: unknown) =>
      SELF.fetch(ORIGIN + path, { method, headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const cases: [string, () => Promise<Response>, { status: number; code: string }][] = [
      ['/api: Q into P', () => send('POST', `/api/pages/${fx.Q}/move`, owner, { parent: { kind: 'page', id: fx.P } }), LOCKED],
      ['/api: Q into D (a row)', () => send('POST', `/api/pages/${fx.Q}/move`, owner, { parent: { kind: 'page', id: fx.D } }), LOCKED],
      ['/api: R out of D', () => send('POST', `/api/pages/${fx.R}/move`, owner, { parent: { kind: 'teamspace', id: fx.teamspace } }), LOCKED],
      ['/v1 move: Q into D', () => v1('POST', `/v1/pages/${fx.Q}/move`, { parent: { data_source_id: fx.D } }), { status: 403, code: 'import_locked' }],
      ['/v1 PATCH parent: Q into D', () => v1('PATCH', `/v1/pages/${fx.Q}`, { parent: { data_source_id: fx.D } }), { status: 403, code: 'import_locked' }],
      ['/v1 PATCH parent: R out of D', () => v1('PATCH', `/v1/pages/${fx.R}`, { parent: { page_id: fx.Q } }), { status: 403, code: 'import_locked' }],
    ];
    const notRefused: string[] = [];
    for (const [name, fire, want] of cases) {
      const got = await codeOf(await fire());
      if (got.status !== want.status || got.code !== want.code) notRefused.push(`${name} → ${got.status} ${got.code}`);
    }
    for (const [name, args] of [
      ['MCP: Q into D', { ids: [fx.Q], parent: { type: 'database', id: fx.D } }],
      ['MCP: R out of D', { ids: [fx.R], parent: { type: 'teamspace', id: fx.teamspace } }],
    ] as const) {
      const r = await mcpCall(token, 'move-pages', args);
      const code = (r.data as { error?: { code?: string } })?.error?.code;
      if (!r.isError || code !== 'import_locked') notRefused.push(`${name} → ${r.isError ? code : 'ok'}`);
    }
    expect(notRefused).toEqual([]);
    expect((await where()).results).toEqual(before);
  });
});

// Plan 7 Task 9b: a database's description and self two-way relations are written on every surface;
// while the run is open each refuses imported content and nothing changes (Plan 8 F6). Task 5's
// block writes are refused at a container block's id as well as at the page's.
describe('descriptions, self pairs and block ids on imported content (Plan 7 Tasks 5 and 9b)', () => {
  it('every surface refuses; the description, the schema and the body stay as they were', async () => {
    const state = () => e.DB.prepare('SELECT d.description, d.schema, p.content_json FROM databases d JOIN pages p ON p.id = ?2 WHERE d.page_id = ?1').bind(fx.D, fx.P).first();
    const before = await state();
    const desc = [{ type: 'text', text: 'Ajan', styles: {} }];
    const self = { type: 'relation', relation: { data_source_id: fx.D, type: 'dual_property', dual_property: { synced_property_name: 'Bunu Bekleyen' } } };
    const v1Locked = { status: 403, code: 'import_locked' };
    const cases: [string, () => Promise<Response>, { status: number; code: string }][] = [
      ['/api description', () => send('PATCH', `/api/databases/${fx.D}/description`, owner, { description: desc }), LOCKED],
      ['/api self pair', () => send('PATCH', `/api/databases/${fx.D}/schema`, owner, { ops: [{ op: 'add', property: { name: 'Bağımlı Olduğu', type: 'relation', config: { target: fx.D }, two_way: true, partner_name: 'Bunu Bekleyen' } }] }), LOCKED],
      ['/v1 database description', () => v1('PATCH', `/v1/databases/${fx.D}`, { description: richText('Ajan') }), v1Locked],
      ['/v1 data source description', () => v1('PATCH', `/v1/data_sources/${fx.D}`, { description: richText('Ajan') }), v1Locked],
      ['/v1 data source self pair', () => v1('PATCH', `/v1/data_sources/${fx.D}`, { properties: { 'Bağımlı Olduğu': self } }), v1Locked],
      ['/v1 append after a block', () => v1('PATCH', `/v1/blocks/${fx.P}/children`, { after: onP.block, children: [{ type: 'paragraph', paragraph: { rich_text: richText('Ajan') } }] }), v1Locked],
      ['/v1 append into a block', () => v1('PATCH', `/v1/blocks/${onP.block}/children`, { children: [{ type: 'paragraph', paragraph: { rich_text: richText('Ajan') } }] }), v1Locked],
      ['/v1 update a block', () => v1('PATCH', `/v1/blocks/${onP.block}`, { toggle: { rich_text: richText('Ajan') } }), v1Locked],
      ['/v1 trash a block', () => v1('PATCH', `/v1/blocks/${onP.block}`, { in_trash: true }), v1Locked],
      ['/v1 delete a block', () => v1('DELETE', `/v1/blocks/${onP.block}`), v1Locked],
    ];
    const notRefused: string[] = [];
    for (const [name, fire, want] of cases) {
      const got = await codeOf(await fire());
      if (got.status !== want.status || got.code !== want.code) notRefused.push(`${name} → ${got.status} ${got.code}`);
    }
    for (const [name, args] of [
      ['MCP description', { id: fx.D, description: 'Ajan', changes: [] }],
      ['MCP self pair', { id: fx.D, changes: [{ add: { name: 'Bağımlı Olduğu', type: 'relation', relation: { database: fx.D, two_way: true, partner: 'Bunu Bekleyen' } } }] }],
    ] as const) {
      const r = await mcpCall(token, 'update-database', args);
      const code = (r.data as { error?: { code?: string } })?.error?.code;
      if (!r.isError || code !== 'import_locked') notRefused.push(`${name} → ${r.isError ? code : 'ok'}`);
    }
    const r = await runInDurableObject(workspaceStub(), (w: Workspace) => w.describe(caller, fx.D, { description: desc, merge: 'agent', origin: ORIGIN }));
    if (r.ok || r.code !== 'import_locked') notRefused.push(`Workspace.describe → ${r.ok ? 'ok' : r.code}`);
    expect(notRefused).toEqual([]);
    expect(await state()).toEqual(before);
  });
});

// Plan 7 Task 8: MCP query mode sql reads imported content as any read does (the lock caps writes,
// never reads, P8-R74), and no statement writes: not to the table, not to D1.
describe('SQL reads of imported content (Plan 7 Task 8)', () => {
  it('a SELECT over the imported database answers its rows; INSERT, UPDATE, DELETE and DROP are sql_read_only and nothing changes', async () => {
    const state = () => e.DB.prepare('SELECT p.title, p.props, d.schema, d.version FROM pages p JOIN databases d ON d.page_id = p.parent_id WHERE p.id = ?').bind(fx.R).first();
    const before = await state();
    const T = `"collection://${fx.D}"`;
    const read = await mcpCall(token, 'query', { mode: 'sql', data_sources: [fx.D], query: `SELECT count(*) AS n FROM ${T}` });
    expect(read.isError, read.text).toBe(false);
    expect((read.data as { rows: unknown[][] }).rows).toEqual([[1]]);
    for (const query of [`INSERT INTO ${T} (url) VALUES ('x')`, `UPDATE ${T} SET url = 'x'`, `DELETE FROM ${T}`, `DROP TABLE ${T}`, `WITH x AS (SELECT 1) DELETE FROM ${T}`]) {
      const r = await mcpCall(token, 'query', { mode: 'sql', data_sources: [fx.D], query });
      expect(r.isError, query).toBe(true);
      expect((r.data as { error?: { code?: string } })?.error?.code, query).toBe('sql_read_only');
    }
    // The next read still sees the same table, and D1 holds what it held.
    const again = await mcpCall(token, 'query', { mode: 'sql', data_sources: [fx.D], query: `SELECT count(*) AS n FROM ${T}` });
    expect((again.data as { rows: unknown[][] }).rows).toEqual([[1]]);
    expect(await state()).toEqual(before);
  });
});
