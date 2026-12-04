import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { TOOL_NAMES } from '../src/mcp/tools';
import { v1 as v1App } from '../src/v1/routes';
import { dbHelpers, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { call } from './mcp-helpers';

// The row-access census (Plan 5b Task 7, R29/F24), modeled on template-census.test.ts. Every /v1
// route, every MCP tool and every /api GET that names a page id is called as a grant-only guest G
// (an `edit` grant on row A through Sorumlu, no ACL anywhere). On B (a row G cannot see) and on D
// (their database) each call answers exactly as for an unknown id (status and code) and names
// neither id nor title; on A, the reads that G's level allows are not 404. The tables are keyed by
// route, tool and path, so a new one fails the first test until it is listed here.

let owner: Who;
let g: Who;
let x: Who;
let ts = '';
let gToken = '';
const fx = { db: '', a: '', b: '', uniqueA: '', uniqueB: '', view: '', file: '', thread: '', comment: '' };
const TITLES = ['B satırı', 'Görevler'];

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

type Answer = { status: number | 'ok' | 'error'; code: string | null; text: string };

async function rest(method: string, path: string, body?: unknown): Promise<Answer> {
  const res = await SELF.fetch(ORIGIN + path, {
    method,
    headers: { authorization: `Bearer ${gToken}`, 'notion-version': '2025-09-03', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return shape(res.status, await res.text());
}
async function session(method: string, path: string): Promise<Answer> {
  const res = await send(method, path, g);
  return shape(res.status, await res.text());
}
function shape(status: number, text: string): Answer {
  let code: string | null = null;
  try {
    const j = JSON.parse(text) as { ernation_code?: string; code?: string };
    code = j.ernation_code ?? j.code ?? null;
  } catch {
    // not JSON
  }
  return { status, code, text };
}
async function tool(name: string, args: Record<string, unknown>): Promise<Answer> {
  const r = await call(gToken, name, args);
  return { status: r.isError ? 'error' : 'ok', code: r.isError ? (r.data?.error?.code ?? r.text) : null, text: r.text };
}

/**
 * `run(id)`: one call about the page `id`. `a`: what to pass for A when G's level lets the read through
 * (not 404); `missing` and `named` replace the unknown id and the hidden ones for address-shaped ids.
 */
type Case = { run: (id: string) => Promise<Answer>; a?: string; missing?: string; named?: [string, string][] };
type Listing = { lists: () => Promise<Answer> };
type Entry = Case | Listing;

const rd = (run: Case['run'], a = true): Entry => ({ run, ...(a ? { a: 'A' } : {}) });

const V1: Record<string, Entry[]> = {
  'GET /users/me': [{ lists: () => rest('GET', '/v1/users/me') }],
  'GET /users': [{ lists: () => rest('GET', '/v1/users') }],
  'GET /users/:id': [{ lists: () => rest('GET', `/v1/users/${owner.id}`) }],
  'GET /databases/:id': [rd((id) => rest('GET', `/v1/databases/${id}`), false)],
  'POST /databases': [rd((id) => rest('POST', '/v1/databases', { parent: { type: 'page_id', page_id: id }, title: [{ type: 'text', text: { content: 'Ajan' } }], initial_data_source: { properties: {} } }), false)],
  'PATCH /databases/:id': [rd((id) => rest('PATCH', `/v1/databases/${id}`, { title: [{ type: 'text', text: { content: 'Ajan' } }] }), false)],
  'POST /data_sources': [rd((id) => rest('POST', '/v1/data_sources', { parent: { type: 'database_id', database_id: id }, properties: {} }), false)],
  'GET /data_sources/:id': [rd((id) => rest('GET', `/v1/data_sources/${id}`), false)],
  'PATCH /data_sources/:id': [rd((id) => rest('PATCH', `/v1/data_sources/${id}`, { title: [{ type: 'text', text: { content: 'Ajan' } }] }), false)],
  'POST /data_sources/:id/query': [rd((id) => rest('POST', `/v1/data_sources/${id}/query`, {}), false)],
  'GET /pages/:id/properties/:propId': [rd((id) => rest('GET', `/v1/pages/${id}/properties/title`))],
  'GET /pages/:id': [rd((id) => rest('GET', `/v1/pages/${id}`))],
  'POST /pages': [
    rd((id) => rest('POST', '/v1/pages', { parent: { page_id: id }, properties: { title: { title: [{ type: 'text', text: { content: 'Ajan' } }] } }, markdown: 'ajan' }), false),
    rd((id) => rest('POST', '/v1/pages', { parent: { data_source_id: id }, properties: {} }), false),
    rd((id) => rest('POST', '/v1/pages', { parent: { database_id: id }, properties: {} }), false),
  ],
  'PATCH /pages/:id': [
    rd((id) => rest('PATCH', `/v1/pages/${id}`, { icon: { type: 'emoji', emoji: '🤖' } }), false),
    rd((id) => rest('PATCH', `/v1/pages/${id}`, { in_trash: true }), false),
    rd((id) => rest('PATCH', `/v1/pages/${fx.a}`, { parent: { page_id: id } }), false),
  ],
  'POST /pages/:id/move': [
    rd((id) => rest('POST', `/v1/pages/${id}/move`, { parent: { page_id: fx.a } }), false),
    rd((id) => rest('POST', `/v1/pages/${fx.a}/move`, { parent: { data_source_id: id } }), false),
  ],
  'GET /blocks/:id': [rd((id) => rest('GET', `/v1/blocks/${id}`), false)],
  'GET /blocks/:id/children': [rd((id) => rest('GET', `/v1/blocks/${id}/children`))],
  'PATCH /blocks/:id/children': [rd((id) => rest('PATCH', `/v1/blocks/${id}/children`, { children: [{ type: 'paragraph', paragraph: { rich_text: [] } }] }), false)],
  'PATCH /blocks/:id': [rd((id) => rest('PATCH', `/v1/blocks/${id}`, { paragraph: { rich_text: [] } }), false)],
  'DELETE /blocks/:id': [rd((id) => rest('DELETE', `/v1/blocks/${id}`), false)],
  'GET /pages/:id/markdown': [rd((id) => rest('GET', `/v1/pages/${id}/markdown`))],
  'PATCH /pages/:id/markdown': [rd((id) => rest('PATCH', `/v1/pages/${id}/markdown`, { type: 'insert_content', insert_content: { content: 'ajan' } }), false)],
  'POST /search': [{ lists: () => rest('POST', '/v1/search', { query: 'satırı' }) }, { lists: () => rest('POST', '/v1/search', {}) }],
  'GET /comments': [rd((id) => rest('GET', `/v1/comments?block_id=${id}`))],
  'POST /comments': [rd((id) => rest('POST', '/v1/comments', { parent: { page_id: id }, rich_text: [{ type: 'text', text: { content: 'Ajan' } }] }), false)],
  'PATCH /comments/:id': [{ lists: () => rest('PATCH', `/v1/comments/${crypto.randomUUID()}`, { rich_text: [{ type: 'text', text: { content: 'Ajan' } }] }) }],
  'DELETE /comments/:id': [{ lists: () => rest('DELETE', `/v1/comments/${crypto.randomUUID()}`) }],
  'GET /databases/:id/views': [rd((id) => rest('GET', `/v1/databases/${id}/views`), false)],
  'GET /views/:id': [{ lists: () => rest('GET', `/v1/views/${fx.view}`) }],
  'POST /views': [rd((id) => rest('POST', '/v1/views', { database_id: id, type: 'table', name: 'Ajan' }), false)],
  'PATCH /views/:id': [{ lists: () => rest('PATCH', `/v1/views/${fx.view}`, { name: 'Ajan' }) }],
  'DELETE /views/:id': [{ lists: () => rest('DELETE', `/v1/views/${fx.view}`) }],
  'POST /file_uploads': [{ lists: () => rest('POST', '/v1/file_uploads', { filename: 'ajan.txt' }) }],
  'GET /file_uploads/:id': [rd((id) => rest('GET', `/v1/file_uploads/${id}`), false)],
  'POST /file_uploads/:id/send': [rd((id) => rest('POST', `/v1/file_uploads/${id}/send`, {}), false)],
};

const MCP: Record<string, Entry[]> = {
  search: [{ lists: () => tool('search', { query: 'satırı' }) }],
  fetch: [rd((id) => tool('fetch', { id }))],
  'create-pages': [rd((id) => tool('create-pages', { parent: { type: 'page', id }, pages: [{ title: 'Ajan' }] }), false), rd((id) => tool('create-pages', { parent: { type: 'database', id }, pages: [{ title: 'Ajan' }] }), false)],
  'update-page': [rd((id) => tool('update-page', { id, title: 'Ajan' }), false)],
  'move-pages': [
    rd((id) => tool('move-pages', { ids: [id], parent: { type: 'teamspace', id: ts } }), false),
    rd((id) => tool('move-pages', { ids: [fx.a], parent: { type: 'page', id } }), false),
    rd((id) => tool('move-pages', { ids: [fx.a], parent: { type: 'database', id } }), false),
  ],
  'trash-page': [rd((id) => tool('trash-page', { id }), false)],
  'restore-page': [rd((id) => tool('restore-page', { id }), false)],
  'list-teamspaces': [{ lists: () => tool('list-teamspaces', {}) }],
  'get-teamspace': [{ lists: () => tool('get-teamspace', { id: ts }) }],
  'get-share': [rd((id) => tool('get-share', { id }), false)],
  'share-page': [rd((id) => tool('share-page', { id, principal: x.id, level: 'view' }), false)],
  'unshare-page': [rd((id) => tool('unshare-page', { id, principal: owner.id }), false)],
  'list-users': [{ lists: () => tool('list-users', {}) }],
  'get-self': [{ lists: () => tool('get-self', {}) }],
  query: [
    rd((id) => tool('query', { database: id }), false),
    rd((id) => tool('query', { mode: 'sql', data_sources: [`collection://${id}`], query: 'SELECT count(*) FROM sqlite_master' }), false),
  ],
  'create-database': [rd((id) => tool('create-database', { parent: { type: 'page', id }, title: 'Ajan' }), false)],
  'update-database': [rd((id) => tool('update-database', { id, title: 'Ajan', changes: [] }), false)],
  'duplicate-page': [rd((id) => tool('duplicate-page', { id }), false)],
  'create-comment': [rd((id) => tool('create-comment', { page: id, markdown: 'Ajan' }), false)],
  'get-comments': [rd((id) => tool('get-comments', { page: id, include_resolved: true }))],
  'update-comment': [{ lists: () => tool('update-comment', { comment: crypto.randomUUID(), markdown: 'Ajan' }) }],
  'delete-comment': [{ lists: () => tool('delete-comment', { comment: crypto.randomUUID() }) }],
  'set-discussion-resolved': [{ lists: () => tool('set-discussion-resolved', { discussion: crypto.randomUUID(), resolved: true }) }],
  'get-view': [{ lists: () => tool('get-view', { view: fx.view }) }],
  'create-view': [rd((id) => tool('create-view', { database: id, type: 'table', name: 'Ajan' }), false)],
  'update-view': [{ lists: () => tool('update-view', { view: fx.view, name: 'Ajan' }) }],
  'create-attachment': [rd((id) => tool('create-attachment', { page: id, name: 'ajan.txt', data_base64: 'YQ==' }), false)],
  // The answer repeats the addresses asked (as unresolved): only a resolved download address would name the file.
  'get-file-download-urls': [rd(async (id) => { const r = await tool('get-file-download-urls', { urls: [`/api/files/${id}/${crypto.randomUUID()}`] }); return { ...r, text: r.text.replaceAll(id, '') }; }, false)],
  'list-versions': [rd((id) => tool('list-versions', { page: id }))],
  'get-version': [rd((id) => tool('get-version', { page: id, version: crypto.randomUUID() }), false)],
  'restore-version': [rd((id) => tool('restore-version', { page: id, version: crypto.randomUUID() }), false)],
  'list-favorites': [{ lists: () => tool('list-favorites', {}) }],
  'update-favorites': [rd((id) => tool('update-favorites', { add: [id] }), false)],
  'set-comment-reaction': [{ lists: () => tool('set-comment-reaction', { comment: crypto.randomUUID(), emoji: '👍', on: true }) }],
};

/** Every /api GET that names a page, a database or an address; G calls it with their web session. */
const API: Record<string, Entry[]> = {
  '/api/teamspaces/:id': [rd((id) => session('GET', `/api/teamspaces/${id}`), false)],
  '/api/pages/:id/share': [rd((id) => session('GET', `/api/pages/${id}/share`), false)],
  '/api/pages/:id': [rd((id) => session('GET', `/api/pages/${id}`))],
  '/api/pages/:id/backlinks': [rd((id) => session('GET', `/api/pages/${id}/backlinks`))],
  '/api/pages/:id/properties': [rd((id) => session('GET', `/api/pages/${id}/properties`))],
  '/api/pages/:id/content': [rd((id) => session('GET', `/api/pages/${id}/content`))],
  '/api/pages/:id/history': [rd((id) => session('GET', `/api/pages/${id}/history`))],
  '/api/pages/:id/history/:vid': [rd((id) => session('GET', `/api/pages/${id}/history/${crypto.randomUUID()}`), false)],
  '/api/pages/:id/threads/:t': [rd((id) => session('GET', `/api/pages/${id}/threads/${crypto.randomUUID()}`), false)],
  '/api/databases/:id': [rd((id) => session('GET', `/api/databases/${id}`), false)],
  '/api/databases/:id/templates': [rd((id) => session('GET', `/api/databases/${id}/templates`), false)],
  '/api/databases/:id/live': [rd((id) => session('GET', `/api/databases/${id}/live`), false)],
  '/api/linked-views/:id': [rd((id) => session('GET', `/api/linked-views/${id}`), false)],
  '/api/resolve/:ref': [
    {
      run: (ref) => session('GET', `/api/resolve/${ref}`),
      a: 'UNIQUE_A',
      missing: 'V1CE-9999',
      named: [['B', 'UNIQUE_B']],
    },
  ],
  '/api/rooms/:id': [rd((id) => session('GET', `/api/rooms/${id}`), false)],
  '/api/files/:pageId/:fileId': [rd((id) => session('GET', `/api/files/${id}/${crypto.randomUUID()}`), false)],
  '/api/import/values/:dbId': [rd((id) => session('GET', `/api/import/values/${id}`), false)],
};

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@satirsayim.test');
  g = await newUser(owner, 'misafir@satirsayim.test', 'guest');
  x = await newUser(owner, 'diger@satirsayim.test', 'member');
  ts = await createTeamspace(owner, 'Satır sayımı', 'closed');
  gToken = await mintToken(g);
  const { id: db, schema } = await newDb(owner, 'Görevler', [
    { name: 'Kod', type: 'unique_id', config: { prefix: 'V1CE' } },
    { name: 'Sorumlu', type: 'people' },
  ]);
  const sorumlu = pid(schema, 'Sorumlu');
  await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'edit' } }]);
  const [a, b] = await rows(owner, db, [{ title: 'A satırı', values: { [sorumlu]: [g.id] } }, { title: 'B satırı', values: { [sorumlu]: [x.id] } }]);
  Object.assign(fx, { db, a: a.id, b: b.id, uniqueA: a.unique_id, uniqueB: b.unique_id });
  // A view of D: G cannot see D, so its views are as missing as D.
  const d = (await (await send('GET', `/api/databases/${db}`, owner)).json()) as { database: { views: { id: string }[] } };
  fx.view = d.database.views[0]!.id;
});

const swap = (c: Case, v: string) => (v === 'UNIQUE_A' ? fx.uniqueA : v === 'UNIQUE_B' ? fx.uniqueB : v);

describe('row-access census (R29/F24)', () => {
  it('lists every /v1 route, every MCP tool and every /api GET that names an id', () => {
    const routes = [...new Set(v1App.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))].sort();
    expect(routes).toEqual(Object.keys(V1).sort());
    expect([...TOOL_NAMES].sort()).toEqual(Object.keys(MCP).sort());
    // /api/backup/* takes the backup key only (Plan 9): no session, so no row grant to leak; template-census lists them.
    const gets = [...new Set(app.routes.filter((r) => r.method === 'GET' && r.path.startsWith('/api') && !r.path.startsWith('/api/backup/') && r.path.includes(':')).map((r) => r.path))].sort();
    expect(gets).toEqual(Object.keys(API).sort());
  });

  for (const [surface, table] of [['/v1', V1], ['MCP', MCP], ['/api GET', API]] as const) {
    it(`every ${surface} surface answers B and D as a missing id, and A where G's level allows it`, async () => {
      const problems: string[] = [];
      for (const [name, entries] of Object.entries(table)) {
        for (const [i, c] of entries.entries()) {
          if ('lists' in c) {
            const { text } = await c.lists();
            for (const id of [fx.b, fx.db, ...TITLES]) if (text.includes(id)) problems.push(`${name}: lists ${id}`);
            continue;
          }
          const missing = await c.run(c.missing ?? crypto.randomUUID());
          const named: [string, string][] = c.named ?? [['B', fx.b], ['D', fx.db]];
          for (const [key, value] of named) {
            const id = swap(c, value);
            const got = await c.run(id);
            if (got.status !== missing.status || got.code !== missing.code) problems.push(`${name} #${i} with ${key}: ${got.status} ${got.code} (missing: ${missing.status} ${missing.code})`);
            else if (got.text.includes(id) || TITLES.some((t) => got.text.includes(t))) problems.push(`${name} #${i} with ${key}: names it`);
          }
          if (c.a) {
            const got = await c.run(swap(c, c.a === 'A' ? fx.a : c.a));
            if (got.status === 404) problems.push(`${name} #${i} with A: 404 ${got.code}`);
          }
        }
      }
      expect(problems).toEqual([]);
    }, 120_000);
  }
});
