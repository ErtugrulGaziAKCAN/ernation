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
  'GET /blocks/:id': [{ byId: (id) => rest('GET', `/v1/blocks/${id}`) }],
  'GET /blocks/:id/children': [{ byId: (id) => rest('GET', `/v1/blocks/${id}/children`) }],
  'PATCH /blocks/:id/children': [{ byId: (id) => rest('PATCH', `/v1/blocks/${id}/children`, { children: [{ type: 'paragraph', paragraph: { rich_text: [] } }] }) }],
  'PATCH /blocks/:id': [
    { byId: (id) => rest('PATCH', `/v1/blocks/${id}`, { paragraph: { rich_text: [] } }) },
    { byId: (id) => rest('PATCH', `/v1/blocks/${id}`, { in_trash: true }) },
  ],
  'DELETE /blocks/:id': [{ byId: (id) => rest('DELETE', `/v1/blocks/${id}`) }],
  'GET /pages/:id/markdown': [{ byId: (id) => rest('GET', `/v1/pages/${id}/markdown`) }],
  'PATCH /pages/:id/markdown': [
    { byId: (id) => rest('PATCH', `/v1/pages/${id}/markdown`, { type: 'insert_content', insert_content: { content: 'ajan' } }) },
    { byId: (id) => rest('PATCH', `/v1/pages/${id}/markdown`, { type: 'replace_content', replace_content: { new_str: 'ajan' } }) },
  ],
};

/**
 * A token's reads and writes on /api (P7-R66: masked as /v1; P7-R68: template content is a missing
 * page there too). Not in the coverage test (the census lists /v1 and MCP); the content routes Task 4
 * masks and the row properties read.
 */
const API: Record<string, Case[]> = {
  'GET /api/pages/:id/content': [
    { byId: (id) => rest('GET', `/api/pages/${id}/content`) },
    { byId: (id) => rest('GET', `/api/pages/${id}/content?format=json`) },
  ],
  'PUT /api/pages/:id/content': [{ byId: (id) => rest('PUT', `/api/pages/${id}/content`, { mode: 'append', markdown: 'ajan' }) }],
  'GET /api/pages/:id/properties': [{ byId: (id) => rest('GET', `/api/pages/${id}/properties`) }],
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

  for (const [surface, table] of [['/v1', V1], ['MCP', MCP], ['token /api', API]] as const) {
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

// A page body naming template content (Task 4's masked reads and edits, P7-R68): for a token it
// names a missing page, so every masked read shows exactly what it shows for a missing id, and a
// token edit that adds a reference to it is refused as one to a missing page.
describe('template content named in a page body (P7-R68, Task 4 masking)', () => {
  /** A body naming each piece of template content, or (`ids` random) the same body naming missing pages. */
  const body = (ids: typeof tc) =>
    `Bak <mention-page id="${ids.sub}">Alt</mention-page> ve [bağ](/p/${ids.inner}) ve <mention-page id="${ids.template}">Şablon</mention-page>\n` +
    `[satır](/p/${plain}?peek=${ids.row})\n<page-link id="${ids.sub}">Alt</page-link>\n- son`;

  async function bodyPage(title: string, markdown: string): Promise<string> {
    const p = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: ts }, title });
    const id = ((await json(p)) as { page: { id: string } }).page.id;
    const put = await send('PUT', `/api/pages/${id}/content`, owner, { mode: 'replace', markdown });
    expect(put.status, await put.clone().text()).toBe(200);
    return id;
  }

  it('MCP fetch, /v1 markdown and a token /api read show it as a missing page, byte for byte; the session reads it as stored', async () => {
    const missing = { template: crypto.randomUUID(), sub: crypto.randomUUID(), inner: crypto.randomUUID(), row: crypto.randomUUID() };
    const named = await bodyPage('Şablona bakan', body(tc));
    const none = await bodyPage('Yoğa bakan', body(missing));
    const reads: [string, (id: string) => Promise<string>][] = [
      ['MCP fetch', async (id) => (await call(token, 'fetch', { id })).data.content as string],
      ['/v1 markdown', async (id) => JSON.parse((await rest('GET', `/v1/pages/${id}/markdown`)).text).markdown as string],
      ['token /api markdown', async (id) => JSON.parse((await rest('GET', `/api/pages/${id}/content`)).text).content as string],
      ['token /api json', async (id) => JSON.parse((await rest('GET', `/api/pages/${id}/content?format=json`)).text).content as string],
    ];
    // Block ids differ between the two pages; nothing else may.
    const noIds = (t: string) => t.replaceAll(/"id":"[0-9a-f-]{36}"/g, '');
    for (const [name, read] of reads) {
      const a = await read(named);
      for (const id of Object.values(tc)) expect(a, `${name} names ${id}`).not.toContain(id);
      if (name === 'token /api json') expect(noIds(a), name).toBe(noIds(await read(none)));
      else expect(a, name).toBe(await read(none));
    }
    expect(JSON.parse((await rest('GET', `/v1/pages/${named}/markdown`)).text).markdown).toContain('<hidden-page>');
    // The owner's web session reads the body as stored.
    const own = await send('GET', `/api/pages/${named}/content`, owner);
    expect(((await own.json()) as { content: string }).content).toContain(tc.sub);
  });

  it('a token edit adding a reference to template content is refused as one to a missing page', async () => {
    const page = await bodyPage('Düz gövde', 'Bir satır');
    for (const [key, id] of [...Object.entries(tc), ['missing', crypto.randomUUID()]] as [string, string][]) {
      const r = await rest('PATCH', `/v1/pages/${page}/markdown`, { type: 'insert_content', insert_content: { content: `<mention-page id="${id}">x</mention-page>` } });
      expect({ status: r.status, code: r.code }, key).toEqual({ status: 409, code: 'content_reference_changed' });
      const m = await call(token, 'update-page', { id: page, content: { mode: 'insert', markdown: `[bağ](/p/${id})` } });
      expect(m.isError, key).toBe(true);
      expect(m.data.error.code, key).toBe('content_reference_changed');
      const made = await rest('POST', '/v1/pages', { parent: { page_id: plain }, properties: {}, markdown: `<mention-page id="${id}">x</mention-page>` });
      expect({ status: made.status, code: made.code }, key).toEqual({ status: 409, code: 'content_reference_changed' });
    }
    expect(JSON.parse((await rest('GET', `/v1/pages/${page}/markdown`)).text).markdown).toBe('Bir satır');
  });
});

// Blocks (Plan 7 Task 5): a container block inside a template is template content too, and a block
// naming template content reads as one naming a missing page.
describe('template content through /v1/blocks (P7-R68, Task 5)', () => {
  const para = (text: string, inline: unknown[] = []) => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }, ...inline], children: [] as unknown[] });
  const toggle = (kids: unknown[]) => ({ id: crypto.randomUUID(), type: 'toggleListItem', props: {}, content: [{ type: 'text', text: 'Aç', styles: {} }], children: kids });

  it('a container in a template body answers as a missing block; a block naming template content reads as one naming missing pages', async () => {
    const inTemplate = toggle([para('şablon içi')]);
    expect((await send('PUT', `/api/pages/${tc.template}/content`, owner, { mode: 'replace', blocks: [inTemplate] })).status).toBe(200);
    const missing = await rest('GET', `/v1/blocks/${crypto.randomUUID()}/children`);
    for (const path of [`/v1/blocks/${inTemplate.id}`, `/v1/blocks/${inTemplate.id}/children`]) {
      const got = await rest('GET', path);
      expect({ status: got.status, code: got.code }, path).toEqual({ status: missing.status, code: missing.code });
    }
    const write = await rest('PATCH', `/v1/blocks/${inTemplate.id}/children`, { children: [{ type: 'divider', divider: {} }] });
    expect({ status: write.status, code: write.code }).toEqual({ status: missing.status, code: missing.code });

    const naming = (ids: typeof tc) => [
      toggle([
        para('bak ', [{ type: 'mention', props: { kind: 'page', id: ids.sub, date: '', label: 'Alt' }, content: undefined }]),
        { id: crypto.randomUUID(), type: 'subpage', props: { pageId: ids.template, label: 'Şablon' }, children: [] },
        { id: crypto.randomUUID(), type: 'pageLink', props: { pageId: ids.sub, label: 'Alt' }, children: [] },
        { id: crypto.randomUUID(), type: 'database', props: { databaseId: ids.inner, linkId: '' }, children: [] },
      ]),
    ];
    const read = async (blocks: ReturnType<typeof naming>) => {
      const p = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Bloklarla bakan' });
      const id = ((await json(p)) as { page: { id: string } }).page.id;
      expect((await send('PUT', `/api/pages/${id}/content`, owner, { mode: 'replace', blocks })).status).toBe(200);
      const top = JSON.parse((await rest('GET', `/v1/blocks/${id}/children`)).text).results;
      const kids = JSON.parse((await rest('GET', `/v1/blocks/${blocks[0]!.id}/children`)).text).results;
      // Ids, times and parents differ between the two pages; nothing else may.
      const strip = (o: Record<string, unknown>) => ({ ...o, id: '-', parent: '-', created_time: '-', last_edited_time: '-' });
      return JSON.stringify([...top, ...kids].map(strip));
    };
    const a = await read(naming(tc));
    for (const id of Object.values(tc)) expect(a).not.toContain(id);
    expect(a).toBe(await read(naming({ template: crypto.randomUUID(), sub: crypto.randomUUID(), inner: crypto.randomUUID(), row: crypto.randomUUID() })));
  });
});
