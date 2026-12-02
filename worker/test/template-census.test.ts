import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '../src/mcp/tools';
import { v1 as v1App } from '../src/v1/routes';
import { dbHelpers, json, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { call } from './mcp-helpers';

// The template census (P7-R68): for an access token or an AI connection a template page and
// everything under it (P6-R68: its sub-pages, an inline database in it and that database's rows)
// do not exist. Every /v1 route and every MCP tool is listed here and must answer, for each piece
// of template content, exactly what it answers for an id that names nothing (status and error
// code; a listing never names it). A route or tool missing from the census fails the first test,
// so a new one is checked before it ships (the idea of Plan 8's import route census).

let owner: Who;
let member: Who;
let ts = '';
let token = '';
/** The template row, a sub-page of it, an inline database under it and that database's row. */
const tc = { template: '', sub: '', inner: '', row: '' };
/** An ordinary page the owner may write: moves into template content start here. */
let plain = '';
const place = { owner: null as unknown as Who, teamspace: '' };
const { newDb } = dbHelpers(() => place);

/** What a call answered: an HTTP status and error code, or an MCP error code (ok: no error). */
type Answer = { status: number | 'ok' | 'error'; code: string | null };

async function rest(method: string, path: string, body?: unknown): Promise<Answer & { text: string }> {
  const res = await SELF.fetch(ORIGIN + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let code: string | null = null;
  try {
    code = (JSON.parse(text) as { ernation_code?: string }).ernation_code ?? null;
  } catch {
    // not JSON
  }
  return { status: res.status, code, text };
}

async function tool(name: string, args: Record<string, unknown>): Promise<Answer & { text: string }> {
  const r = await call(token, name, args);
  return { status: r.isError ? 'error' : 'ok', code: r.isError ? (r.data?.error?.code ?? r.text) : null, text: r.text };
}

/** A surface naming one id: asked with each piece of template content, it must answer as for a missing id. */
type ById = { byId: (id: string) => Promise<Answer & { text: string }>; ids?: (keyof typeof tc)[] };
/** A surface that lists: its answer must name no template content. */
type Listing = { lists: () => Promise<{ text: string }> };
type Case = ById | Listing;

const all = Object.keys(tc) as (keyof typeof tc)[];

const V1: Record<string, Case[]> = {
  'GET /users/me': [{ lists: () => rest('GET', '/v1/users/me') }],
  'GET /users': [{ lists: () => rest('GET', '/v1/users') }],
  'GET /users/:id': [{ lists: () => rest('GET', `/v1/users/${owner.id}`) }],
  'GET /databases/:id': [{ byId: (id) => rest('GET', `/v1/databases/${id}`) }],
  'POST /databases': [{ byId: (id) => rest('POST', '/v1/databases', { parent: { type: 'page_id', page_id: id }, title: [{ type: 'text', text: { content: 'Ajan' } }], initial_data_source: { properties: {} } }) }],
  'PATCH /databases/:id': [{ byId: (id) => rest('PATCH', `/v1/databases/${id}`, { title: [{ type: 'text', text: { content: 'Ajan' } }] }) }],
  'POST /data_sources': [{ byId: (id) => rest('POST', '/v1/data_sources', { parent: { type: 'database_id', database_id: id }, properties: {} }) }],
  'GET /data_sources/:id': [{ byId: (id) => rest('GET', `/v1/data_sources/${id}`) }],
  'PATCH /data_sources/:id': [{ byId: (id) => rest('PATCH', `/v1/data_sources/${id}`, { title: [{ type: 'text', text: { content: 'Ajan' } }] }) }],
  'POST /data_sources/:id/query': [{ byId: (id) => rest('POST', `/v1/data_sources/${id}/query`, {}) }],
  'GET /pages/:id/properties/:propId': [{ byId: (id) => rest('GET', `/v1/pages/${id}/properties/title`) }],
  // Task 4's pages and Markdown routes (merged with Task 3).
  'GET /pages/:id': [{ byId: (id) => rest('GET', `/v1/pages/${id}`) }],
  'POST /pages': [
    { byId: (id) => rest('POST', '/v1/pages', { parent: { page_id: id }, properties: { title: { title: [{ type: 'text', text: { content: 'Ajan' } }] } }, markdown: 'ajan' }) },
    { byId: (id) => rest('POST', '/v1/pages', { parent: { data_source_id: id }, properties: {} }) },
    { byId: (id) => rest('POST', '/v1/pages', { parent: { database_id: id }, properties: {} }) },
  ],
  'PATCH /pages/:id': [
    { byId: (id) => rest('PATCH', `/v1/pages/${id}`, { icon: { type: 'emoji', emoji: '🤖' } }) },
    { byId: (id) => rest('PATCH', `/v1/pages/${id}`, { in_trash: true }) },
    { byId: (id) => rest('PATCH', `/v1/pages/${id}`, { properties: { title: { title: [{ type: 'text', text: { content: 'Ajan' } }] } } }) },
  ],
  'POST /pages/:id/move': [
    { byId: (id) => rest('POST', `/v1/pages/${id}/move`, { parent: { page_id: plain } }) },
    { byId: (id) => rest('POST', `/v1/pages/${plain}/move`, { parent: { page_id: id } }) },
    { byId: (id) => rest('POST', `/v1/pages/${plain}/move`, { parent: { data_source_id: id } }) },
  ],
  'GET /pages/:id/markdown': [{ byId: (id) => rest('GET', `/v1/pages/${id}/markdown`) }],
  'PATCH /pages/:id/markdown': [
    { byId: (id) => rest('PATCH', `/v1/pages/${id}/markdown`, { type: 'insert_content', insert_content: { content: 'ajan' } }) },
    { byId: (id) => rest('PATCH', `/v1/pages/${id}/markdown`, { type: 'replace_content', replace_content: { new_str: 'ajan' } }) },
  ],
};

const MCP: Record<string, Case[]> = {
  search: [{ lists: () => tool('search', { query: 'Şablon' }) }],
  fetch: [{ byId: (id) => tool('fetch', { id }) }],
  'create-pages': [
    { byId: (id) => tool('create-pages', { parent: { type: 'page', id }, pages: [{ title: 'Ajan' }] }) },
    { byId: (id) => tool('create-pages', { parent: { type: 'database', id }, pages: [{ title: 'Ajan' }] }) },
  ],
  'update-page': [{ byId: (id) => tool('update-page', { id, title: 'Ajan' }) }],
  'move-pages': [
    { byId: (id) => tool('move-pages', { ids: [id], parent: { type: 'teamspace', id: ts } }) },
    { byId: (id) => tool('move-pages', { ids: [plain], parent: { type: 'page', id } }) },
  ],
  'trash-page': [{ byId: (id) => tool('trash-page', { id }) }],
  'restore-page': [{ byId: (id) => tool('restore-page', { id }) }],
  'list-teamspaces': [{ lists: () => tool('list-teamspaces', {}) }],
  'get-teamspace': [{ lists: () => tool('get-teamspace', { id: ts }) }],
  'get-share': [{ byId: (id) => tool('get-share', { id }) }],
  'share-page': [{ byId: (id) => tool('share-page', { id, principal: member.id, level: 'view' }) }],
  'unshare-page': [{ byId: (id) => tool('unshare-page', { id, principal: owner.id }) }],
  'list-users': [{ lists: () => tool('list-users', {}) }],
  'get-self': [{ lists: () => tool('get-self', {}) }],
  query: [{ byId: (id) => tool('query', { database: id }) }],
  'create-database': [{ byId: (id) => tool('create-database', { parent: { type: 'page', id }, title: 'Ajan' }) }],
  'update-database': [{ byId: (id) => tool('update-database', { id, title: 'Ajan', changes: [] }) }],
  'duplicate-page': [{ byId: (id) => tool('duplicate-page', { id }) }],
};

/** The template content's own columns and grants: nothing the census sends may change them. */
async function snapshot() {
  const ids = Object.values(tc);
  const pages = await env.DB.prepare(
    `SELECT id, title, trashed_at, parent_id, acl_id, perm_custom, edited_at FROM pages WHERE id IN (SELECT value FROM json_each(?1)) ORDER BY id`,
  ).bind(JSON.stringify(ids)).all();
  const grants = await env.DB.prepare(`SELECT COUNT(*) AS n FROM acl_grants WHERE acl_id IN (SELECT acl_id FROM pages WHERE id IN (SELECT value FROM json_each(?1)))`).bind(JSON.stringify(ids)).first('n');
  const children = await env.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(ids)).first('n');
  return { pages: pages.results, grants, children };
}

beforeAll(async () => {
  owner = await bootstrapOwner('owner@census.test');
  ts = await createTeamspace(owner, 'Genel', 'open');
  member = await newUser(owner, 'member@census.test', 'member');
  place.owner = owner;
  place.teamspace = ts;
  token = await mintToken(owner);
  const db = await newDb(owner, 'Sayım');
  const made = await send('POST', `/api/databases/${db.id}/templates`, owner, { title: 'Şablon sayımı' });
  expect(made.status, await made.clone().text()).toBe(201);
  tc.template = ((await json(made)) as { template: { id: string } }).template.id;
  const sub = await send('POST', '/api/pages', owner, { parent: { kind: 'page', id: tc.template }, title: 'Şablon alt sayfası', subpage_block: false });
  expect(sub.status, await sub.clone().text()).toBe(201);
  tc.sub = ((await json(sub)) as { page: { id: string } }).page.id;
  const inner = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: tc.template }, title: 'Şablon tablosu', inline: true, properties: [], subpage_block: false });
  expect(inner.status, await inner.clone().text()).toBe(201);
  tc.inner = ((await json(inner)) as { page: { id: string } }).page.id;
  const [row] = await rows(owner, tc.inner, [{ title: 'Şablon satırı' }]);
  tc.row = row.id;
  const p = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Sıradan' });
  plain = ((await json(p)) as { page: { id: string } }).page.id;
});

describe('template census (P7-R68)', () => {
  it('lists every /v1 route and every MCP tool', () => {
    const routes = [...new Set(v1App.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))].sort();
    expect(routes).toEqual(Object.keys(V1).sort());
    expect([...TOOL_NAMES].sort()).toEqual(Object.keys(MCP).sort());
  });

  for (const [surface, table] of [['/v1', V1], ['MCP', MCP]] as const) {
    it(`every ${surface} surface answers template content as a missing page and lists none of it`, async () => {
      const before = await snapshot();
      for (const [name, cases] of Object.entries(table)) {
        for (const [i, c] of cases.entries()) {
          if ('lists' in c) {
            const { text } = await c.lists();
            for (const id of Object.values(tc)) expect(text, `${name}: lists ${id}`).not.toContain(id);
            continue;
          }
          const missing = await c.byId(crypto.randomUUID());
          for (const key of c.ids ?? all) {
            const got = await c.byId(tc[key]);
            expect({ status: got.status, code: got.code }, `${name} #${i} with the ${key}: ${got.text.slice(0, 300)}`).toEqual({ status: missing.status, code: missing.code });
            expect(got.text, `${name} #${i} with the ${key}`).not.toContain(tc[key]);
          }
        }
      }
      // Nothing was written to template content.
      expect(await snapshot()).toEqual(before);
    });
  }
});
