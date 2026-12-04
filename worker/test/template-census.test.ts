import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { visibleIdsStmt, visibleTitlesStmt } from '../src/acl/acl';
import { app } from '../src/app';
import { Workspace } from '../src/databases/workspace-do';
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
/** A discussion on the template page and its first comment (Plan 7 Task 6's comment surfaces name them by id). */
const tcc = { thread: '', comment: '', view: '', file: '', link: '', trashed: '' };
/** The block of the plain page that shows the linked view `tcc.link`. */
const linkBlock = crypto.randomUUID();
/** An ordinary page the owner may write: moves into template content start here. */
let plain = '';
/** The database that holds the template row (visible; its SQL table must not list the template). */
let census = '';
/** An ordinary database the owner may write: rows/read and row moves name template content through it. */
let otherDb = '';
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
    code = (JSON.parse(text) as { ernation_code?: string; code?: string }).ernation_code ?? (JSON.parse(text) as { code?: string }).code ?? null;
  } catch {
    // not JSON
  }
  return { status: res.status, code, text };
}

/** A token request with its own headers and body (uploads, WebSocket upgrades). */
async function raw(method: string, path: string, headers: Record<string, string>, body?: BodyInit): Promise<Answer & { text: string }> {
  const res = await SELF.fetch(ORIGIN + path, { method, headers: { authorization: `Bearer ${token}`, ...headers }, ...(body !== undefined ? { body } : {}) });
  const text = await res.text();
  let code: string | null = null;
  try {
    code = (JSON.parse(text) as { code?: string }).code ?? null;
  } catch {
    // not JSON
  }
  return { status: res.status, code, text };
}
const upgrade = { upgrade: 'websocket' };
/** The row of the template's inline database by its address (its unique id property), anything else by one that names nothing. */
const refOf = (id: string) => (id === tc.row ? 'SBL-1' : 'YOK-1');
const comment = { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ajan', styles: {} }] }] };

/** A tool answer with `id` (an address it was asked about and repeats) taken out; a download address left would still name it. */
function masked(a: Answer & { text: string }, id: string): Answer & { text: string } {
  const files = (() => {
    try {
      return (JSON.parse(a.text) as { files?: unknown[] }).files ?? [];
    } catch {
      return [];
    }
  })();
  return { ...a, code: a.code ?? (files.length > 0 ? 'resolved' : null), text: files.length > 0 ? a.text : a.text.replaceAll(id, '') };
}

async function tool(name: string, args: Record<string, unknown>): Promise<Answer & { text: string }> {
  const r = await call(token, name, args);
  return { status: r.isError ? 'error' : 'ok', code: r.isError ? (r.data?.error?.code ?? r.text) : null, text: r.text };
}

/** A surface naming one id: asked with each piece of template content, it must answer as for a missing id. */
type ById = { byId: (id: string) => Promise<Answer & { text: string }>; ids?: (keyof typeof tc)[]; other?: keyof typeof tcc };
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
  'PATCH /databases/:id': [
    { byId: (id) => rest('PATCH', `/v1/databases/${id}`, { title: [{ type: 'text', text: { content: 'Ajan' } }] }) },
    // Task 9b: the description (P7-R78).
    { byId: (id) => rest('PATCH', `/v1/databases/${id}`, { description: [{ type: 'text', text: { content: 'Ajan açıklaması' } }] }) },
  ],
  'POST /data_sources': [{ byId: (id) => rest('POST', '/v1/data_sources', { parent: { type: 'database_id', database_id: id }, properties: {} }) }],
  'GET /data_sources/:id': [{ byId: (id) => rest('GET', `/v1/data_sources/${id}`) }],
  'PATCH /data_sources/:id': [
    { byId: (id) => rest('PATCH', `/v1/data_sources/${id}`, { title: [{ type: 'text', text: { content: 'Ajan' } }] }) },
    // Task 9b: the description and a self two-way relation with a distinct partner.
    { byId: (id) => rest('PATCH', `/v1/data_sources/${id}`, { description: [{ type: 'text', text: { content: 'Ajan açıklaması' } }] }) },
    { byId: (id) => rest('PATCH', `/v1/data_sources/${id}`, { properties: { Önce: { relation: { data_source_id: id, type: 'dual_property', dual_property: { synced_property_name: 'Sonra' } } } } }) },
  ],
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
    // Task 4b: a parent moves the page (into or out of a database), as POST /pages/:id/move.
    { byId: (id) => rest('PATCH', `/v1/pages/${id}`, { parent: { page_id: plain } }) },
    { byId: (id) => rest('PATCH', `/v1/pages/${plain}`, { parent: { page_id: id } }) },
    { byId: (id) => rest('PATCH', `/v1/pages/${plain}`, { parent: { data_source_id: id } }) },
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
  // Plan 7 Task 6: search and comments.
  'POST /search': [
    { lists: () => rest('POST', '/v1/search', { query: 'Şablon' }) },
    { lists: () => rest('POST', '/v1/search', {}) },
    { lists: () => rest('POST', '/v1/search', { filter: { property: 'object', value: 'data_source' } }) },
  ],
  'GET /comments': [{ byId: (id) => rest('GET', `/v1/comments?block_id=${id}`) }],
  'POST /comments': [
    { byId: (id) => rest('POST', '/v1/comments', { parent: { page_id: id }, rich_text: [{ type: 'text', text: { content: 'Ajan' } }] }) },
    { byId: (id) => rest('POST', '/v1/comments', { discussion_id: id, rich_text: [{ type: 'text', text: { content: 'Ajan' } }] }), other: 'thread' },
  ],
  'PATCH /comments/:id': [{ byId: (id) => rest('PATCH', `/v1/comments/${id}`, { rich_text: [{ type: 'text', text: { content: 'Ajan' } }] }), other: 'comment' }],
  'DELETE /comments/:id': [{ byId: (id) => rest('DELETE', `/v1/comments/${id}`), other: 'comment' }],
  // Plan 7 Task 7: views and staged uploads.
  'GET /databases/:id/views': [{ byId: (id) => rest('GET', `/v1/databases/${id}/views`) }],
  'GET /views/:id': [{ byId: (id) => rest('GET', `/v1/views/${id}`), other: 'view' }],
  'POST /views': [
    { byId: (id) => rest('POST', '/v1/views', { database_id: id, type: 'table', name: 'Ajan' }) },
    { byId: (id) => rest('POST', '/v1/views', { data_source_id: id, type: 'table', name: 'Ajan' }) },
  ],
  'PATCH /views/:id': [{ byId: (id) => rest('PATCH', `/v1/views/${id}`, { name: 'Ajan' }), other: 'view' }],
  'DELETE /views/:id': [{ byId: (id) => rest('DELETE', `/v1/views/${id}`), other: 'view' }],
  // Uploads name no page until they are attached (PATCH/POST /pages above take them); their ids are the uploader's own.
  'POST /file_uploads': [{ lists: () => rest('POST', '/v1/file_uploads', { filename: 'ajan.txt' }) }],
  'GET /file_uploads/:id': [{ byId: (id) => rest('GET', `/v1/file_uploads/${id}`) }],
  'POST /file_uploads/:id/send': [{ byId: (id) => rest('POST', `/v1/file_uploads/${id}/send`, {}) }],
  'PATCH /pages/:id/markdown': [
    { byId: (id) => rest('PATCH', `/v1/pages/${id}/markdown`, { type: 'insert_content', insert_content: { content: 'ajan' } }) },
    { byId: (id) => rest('PATCH', `/v1/pages/${id}/markdown`, { type: 'replace_content', replace_content: { new_str: 'ajan' } }) },
  ],
};

/**
 * A token's /api routes (P7-R66, P7-R68, P7-R88): every route a token can reach that names a page,
 * a database or a row by id, those that call the Workspace DO directly included (`callerOf` marks a
 * token caller `noTemplates`, and the DO treats template content as missing for it). Each answers
 * template content exactly as a missing id (404, or the item left out). Session-only routes answer
 * a token 403 whatever the id names, which is the same answer too. `DO_ROUTES` below ties every DO
 * method to the routes here that reach it, so a new DO method fails the coverage test.
 */
const API: Record<string, Case[]> = {
  'GET /api/pages/:id': [{ byId: (id) => rest('GET', `/api/pages/${id}`) }],
  'GET /api/pages/:id/content': [
    { byId: (id) => rest('GET', `/api/pages/${id}/content`) },
    { byId: (id) => rest('GET', `/api/pages/${id}/content?format=json`) },
  ],
  'PUT /api/pages/:id/content': [{ byId: (id) => rest('PUT', `/api/pages/${id}/content`, { mode: 'append', markdown: 'ajan' }) }],
  'GET /api/pages/:id/properties': [{ byId: (id) => rest('GET', `/api/pages/${id}/properties`) }],
  'PATCH /api/pages/:id/properties': [{ byId: (id) => rest('PATCH', `/api/pages/${id}/properties`, { values: { title: 'Ajan' } }) }],
  'POST /api/pages/:id/apply-template': [{ byId: (id) => rest('POST', `/api/pages/${id}/apply-template`, { template: tc.template }) }],
  'DELETE /api/pages/:id': [{ byId: (id) => rest('DELETE', `/api/pages/${id}`) }],
  'POST /api/pages/:id/restore': [{ byId: (id) => rest('POST', `/api/pages/${id}/restore`, {}) }],
  'POST /api/pages/:id/duplicate': [{ byId: (id) => rest('POST', `/api/pages/${id}/duplicate`, {}) }],
  'POST /api/pages/:id/move': [
    { byId: (id) => rest('POST', `/api/pages/${id}/move`, { parent: { kind: 'teamspace', id: ts } }) },
    // Task 4b: into template content (under a page of it, or into its database as a row).
    { byId: (id) => rest('POST', `/api/pages/${plain}/move`, { parent: { kind: 'page', id } }) },
  ],
  'GET /api/pages/:id/history': [{ byId: (id) => rest('GET', `/api/pages/${id}/history`) }],
  'GET /api/pages/:id/history/:vid': [{ byId: (id) => rest('GET', `/api/pages/${id}/history/${crypto.randomUUID()}`) }],
  'POST /api/pages/:id/history/:vid/restore': [{ byId: (id) => rest('POST', `/api/pages/${id}/history/${crypto.randomUUID()}/restore`, {}) }],
  'GET /api/databases/:id': [{ byId: (id) => rest('GET', `/api/databases/${id}`) }],
  'PATCH /api/databases/:id/schema': [
    { byId: (id) => rest('PATCH', `/api/databases/${id}/schema`, { ops: [{ op: 'add', property: { name: 'Ajan', type: 'number' } }] }) },
    // Task 9b: a self two-way relation with a distinct partner.
    { byId: (id) => rest('PATCH', `/api/databases/${id}/schema`, { ops: [{ op: 'add', property: { name: 'Önce', type: 'relation', config: { target: id } }, two_way: true, partner_name: 'Sonra' }] }) },
  ],
  'PATCH /api/databases/:id/views': [{ byId: (id) => rest('PATCH', `/api/databases/${id}/views`, { ops: [] }) }],
  'PATCH /api/databases/:id/layout': [{ byId: (id) => rest('PATCH', `/api/databases/${id}/layout`, { layout: { pinned: [], sections: [], visibility: {}, relations: {} } }) }],
  'PATCH /api/databases/:id/description': [{ byId: (id) => rest('PATCH', `/api/databases/${id}/description`, { description: [{ type: 'text', text: 'x', styles: {} }] }) }],
  'POST /api/databases/:id/placement': [{ byId: (id) => rest('POST', `/api/databases/${id}/placement`, { inline: false }) }],
  'POST /api/databases/:id/rows': [{ byId: (id) => rest('POST', `/api/databases/${id}/rows`, { rows: [{ title: 'Ajan' }] }) }],
  'POST /api/databases/:id/rows/read': [
    { byId: (id) => rest('POST', `/api/databases/${id}/rows/read`, { ids: [tc.row] }) },
    { byId: (id) => rest('POST', `/api/databases/${otherDb}/rows/read`, { ids: [id] }) },
  ],
  'POST /api/databases/:id/rows/move': [
    { byId: (id) => rest('POST', `/api/databases/${id}/rows/move`, { moves: [] }) },
    { byId: (id) => rest('POST', `/api/databases/${otherDb}/rows/move`, { moves: [{ id, after: null }] }) },
  ],
  'POST /api/databases/:id/query': [{ byId: (id) => rest('POST', `/api/databases/${id}/query`, {}) }],
  'POST /api/databases/:id/export': [{ byId: (id) => rest('POST', `/api/databases/${id}/export`, {}) }],
  'POST /api/databases/:id/duplicate': [{ byId: (id) => rest('POST', `/api/databases/${id}/duplicate`, {}) }],
  'POST /api/databases/:id/rows/:rowId/duplicate': [
    { byId: (id) => rest('POST', `/api/databases/${id}/rows/${crypto.randomUUID()}/duplicate`, {}) },
    { byId: (id) => rest('POST', `/api/databases/${otherDb}/rows/${id}/duplicate`, {}) },
  ],
  'GET /api/databases/:id/templates': [{ byId: (id) => rest('GET', `/api/databases/${id}/templates`) }],
  'POST /api/databases/:id/templates': [{ byId: (id) => rest('POST', `/api/databases/${id}/templates`, { title: 'Ajan' }) }],
  'PUT /api/databases/:id/default-template': [{ byId: (id) => rest('PUT', `/api/databases/${id}/default-template`, { template: null }) }],
  'POST /api/databases/:id/rows/from-template': [{ byId: (id) => rest('POST', `/api/databases/${id}/rows/from-template`, { template: 'none' }) }],
  'POST /api/databases/:id/rows/import': [{ byId: (id) => rest('POST', `/api/databases/${id}/rows/import`, { rows: [{ title: 'Ajan' }] }) }],
  'POST /api/databases/:id/forms/:viewId/responses': [{ byId: (id) => rest('POST', `/api/databases/${id}/forms/${crypto.randomUUID()}/responses`, { answers: {} }) }],
  // Plan 6 / Plan 7 Task 6: backlinks, search, threads (open to tokens with insert_comments) and the Inbox.
  'GET /api/pages/:id/backlinks': [{ byId: (id) => rest('GET', `/api/pages/${id}/backlinks`) }, { lists: () => rest('GET', `/api/pages/${plain}/backlinks`) }],
  'POST /api/search': [{ lists: () => rest('POST', '/api/search', { q: 'Şablon' }) }, { lists: () => rest('POST', '/api/search', { q: 'Şablon alt sayfası' }) }],
  'GET /api/inbox': [{ lists: () => rest('GET', '/api/inbox') }],
  'POST /api/pages/:id/threads': [{ byId: (id) => rest('POST', `/api/pages/${id}/threads`, { initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ajan', styles: {} }] }] }, metadata: { anchor: 'page' } }) }],
  'GET /api/pages/:id/threads/:t': [
    { byId: (id) => rest('GET', `/api/pages/${id}/threads/${crypto.randomUUID()}`) },
    { byId: (id) => rest('GET', `/api/pages/${tc.template}/threads/${id}`), other: 'thread' },
  ],
  'POST /api/pages/:id/threads/:t/comments': [
    { byId: (id) => rest('POST', `/api/pages/${tc.template}/threads/${id}/comments`, { comment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Ajan', styles: {} }] }] } }), other: 'thread' },
  ],
  'DELETE /api/pages/:id/threads/:t': [{ byId: (id) => rest('DELETE', `/api/pages/${tc.template}/threads/${id}`), other: 'thread' }],
  // Plan 7 Task 7: a token's file download (a file of template content is a missing file).
  'GET /api/files/:page/:file': [
    { byId: (id) => rest('GET', `/api/files/${id}/${crypto.randomUUID()}`) },
    { byId: (id) => rest('GET', `/api/files/${tc.template}/${id}`), other: 'file' },
  ],
  // Plan 8: the import routes refuse a token whatever the id names (401 import_key_invalid / 403 import_session_required).
  'GET /api/import/values/:dbId': [{ byId: (id) => rest('GET', `/api/import/values/${id}`) }],
  'POST /api/import/settle/:dbId': [{ byId: (id) => rest('POST', `/api/import/settle/${id}`, {}) }],
  'POST /api/import/runs/:id/close': [{ byId: (id) => rest('POST', `/api/import/runs/${id}/close`, {}) }],
  'POST /api/linked-views': [{ byId: (id) => rest('POST', '/api/linked-views', { host: plain, block: crypto.randomUUID(), database: id }) }],
  // Final review F2 (P7-R113): every other route a token can reach that names or lists pages.
  'POST /api/pages/previews': [{ byId: (id) => rest('POST', '/api/pages/previews', { ids: [id] }) }],
  'POST /api/pages': [{ byId: (id) => rest('POST', '/api/pages', { parent: { kind: 'page', id }, title: 'Ajan', subpage_block: false }) }],
  'PATCH /api/pages/:id': [{ byId: (id) => rest('PATCH', `/api/pages/${id}`, { title: 'Ajan' }) }],
  'GET /api/pages/:id/share': [{ byId: (id) => rest('GET', `/api/pages/${id}/share`) }],
  'PUT /api/pages/:id/share': [{ byId: (id) => rest('PUT', `/api/pages/${id}/share`, { principal: `u:${member.id}`, level: 'view' }) }],
  'POST /api/pages/:id/share/reset': [{ byId: (id) => rest('POST', `/api/pages/${id}/share/reset`, {}) }],
  'DELETE /api/pages/:id/share/:principal': [{ byId: (id) => rest('DELETE', `/api/pages/${id}/share/${encodeURIComponent(`u:${owner.id}`)}`) }],
  'POST /api/pages/:id/threads/:t/addToDocument': [{ byId: (id) => rest('POST', `/api/pages/${id}/threads/${tcc.thread}/addToDocument`, { selection: { yjs: { anchor: 'x', head: 'x' } } }) }],
  'PUT /api/pages/:id/threads/:t/comments/:c': [{ byId: (id) => rest('PUT', `/api/pages/${id}/threads/${tcc.thread}/comments/${tcc.comment}`, { comment }) }],
  'DELETE /api/pages/:id/threads/:t/comments/:c': [{ byId: (id) => rest('DELETE', `/api/pages/${id}/threads/${tcc.thread}/comments/${tcc.comment}`) }],
  'POST /api/pages/:id/threads/:t/resolve': [{ byId: (id) => rest('POST', `/api/pages/${id}/threads/${tcc.thread}/resolve`, {}) }],
  'POST /api/pages/:id/threads/:t/unresolve': [{ byId: (id) => rest('POST', `/api/pages/${id}/threads/${tcc.thread}/unresolve`, {}) }],
  'POST /api/pages/:id/threads/:t/comments/:c/reactions': [{ byId: (id) => rest('POST', `/api/pages/${id}/threads/${tcc.thread}/comments/${tcc.comment}/reactions`, { emoji: '👍' }) }],
  'DELETE /api/pages/:id/threads/:t/comments/:c/reactions/:emoji': [{ byId: (id) => rest('DELETE', `/api/pages/${id}/threads/${tcc.thread}/comments/${tcc.comment}/reactions/${encodeURIComponent('👍')}`) }],
  'GET /api/databases/:id/live': [{ byId: (id) => raw('GET', `/api/databases/${id}/live`, upgrade) }],
  'GET /api/linked-views/:id': [{ byId: (id) => rest('GET', `/api/linked-views/${id}?database=${tc.inner}`), other: 'link' }],
  'PATCH /api/linked-views/:id': [{ byId: (id) => rest('PATCH', `/api/linked-views/${id}`, { ops: [{ op: 'add', view: { type: 'list', name: 'Ajan' } }] }), other: 'link' }],
  'DELETE /api/linked-views/:id': [{ byId: (id) => rest('DELETE', `/api/linked-views/${id}?block=${linkBlock}&host=${plain}`), other: 'link' }],
  'GET /api/invites': [{ lists: () => rest('GET', '/api/invites') }],
  'GET /api/resolve/:ref': [{ byId: (id) => rest('GET', `/api/resolve/${refOf(id)}`), ids: ['row'] }],
  'GET /api/rooms/:id': [{ byId: (id) => raw('GET', `/api/rooms/${id}`, upgrade) }],
  'POST /api/files': [{ byId: (id) => raw('POST', `/api/files?page=${id}&name=ajan.txt`, { 'content-type': 'text/plain' }, new Uint8Array([1])) }],
  'POST /api/files/copy': [
    { byId: (id) => rest('POST', '/api/files/copy', { page: id, url: `/api/files/${plain}/${crypto.randomUUID()}` }) },
    { byId: (id) => rest('POST', '/api/files/copy', { page: plain, url: `/api/files/${tc.template}/${id}` }), other: 'file' },
  ],
  'GET /api/tree': [{ lists: () => rest('GET', '/api/tree') }],
  'GET /api/trash': [{ lists: () => rest('GET', '/api/trash') }],
  'DELETE /api/trash/:id': [{ byId: (id) => rest('DELETE', `/api/trash/${id}`) }, { byId: (id) => rest('DELETE', `/api/trash/${id}`), other: 'trashed' }],
  'GET /api/changes': [{ lists: () => rest('GET', '/api/changes') }, { lists: () => rest('GET', '/api/changes?rows=1') }],
  'PUT /api/favorites/:pageId': [{ byId: (id) => rest('PUT', `/api/favorites/${id}`, {}) }],
  'DELETE /api/favorites/:pageId': [{ byId: (id) => rest('DELETE', `/api/favorites/${id}`) }],
};

/**
 * Every other /api route a token can reach (final review F2, P7-R113), with why it needs no census
 * case: `session` (the route refuses every token with 403 *_session_required, checked below), or
 * the reason it never names nor lists a page, a database or a row. With API above it must name every
 * mounted /api route: a new route fails the coverage test until it is placed in one of the two.
 */
const API_OUTSIDE: Record<string, 'session' | string> = {
  'GET /api/health': 'no caller, no page',
  'POST /api/tokens': 'session',
  'GET /api/tokens': "the caller's own tokens",
  'DELETE /api/tokens/:id': 'a token id; a token may revoke only itself',
  'GET /api/connections': "the caller's own AI connections",
  'DELETE /api/connections/:id': 'session',
  'GET /api/users': 'people',
  'GET /api/users/manage': 'people (emails only with read_user_email)',
  'PATCH /api/users/:id': 'session',
  'DELETE /api/invites/:id': 'session',
  'GET /api/signups': 'session',
  'POST /api/signups/:id/approve': 'session',
  'POST /api/signups/:id/reject': 'session',
  'PATCH /api/workspace': 'session',
  'GET /api/workspace/usage': 'byte and row counts',
  'GET /api/teamspaces': 'teamspaces and members, no page',
  'POST /api/teamspaces': 'a new teamspace',
  'GET /api/teamspaces/:id': 'a teamspace and its members, no page',
  'PATCH /api/teamspaces/:id': "a teamspace's own settings",
  'POST /api/teamspaces/:id/join': 'a membership',
  'POST /api/teamspaces/:id/members': 'a membership',
  'DELETE /api/teamspaces/:id/members/:userId': 'a membership',
  'POST /api/teamspaces/:id/archive': "a teamspace's own state",
  'POST /api/teamspaces/:id/restore': "a teamspace's own state",
  'POST /api/databases': 'creates a database; its parent is checked by pageAccess (as POST /api/pages, in the census)',
  'GET /api/link-preview': 'an outside web address, never a page',
  'POST /api/export/plan': 'session',
  'POST /api/export/pages': 'session',
  'POST /api/export/visible': 'session',
  'POST /api/export/workspace/plan': 'session',
  'GET /api/backup/catalog': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'GET /api/backup/rows/:table': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'POST /api/backup/rows/:table/by-id': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'GET /api/backup/ids/:table': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'GET /api/backup/cell/:table/:column': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'POST /api/backup/report': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'GET /api/backup/status': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'GET /api/backup/files/orphans': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'POST /api/backup/files/missing': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'GET /api/backup/files/:id': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'GET /api/backup/rooms': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'POST /api/backup/rooms/reset': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'GET /api/backup/rooms/:id/state': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'POST /api/backup/workspace/reset': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'POST /api/backup/restore/open': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'POST /api/backup/restore/rows/:table': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'POST /api/backup/restore/cell/:table/:column': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'PUT /api/backup/restore/files/:id': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'PUT /api/backup/restore/rooms/:id/state': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'GET /api/backup/restore/fts': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'POST /api/backup/restore/close': 'the backup key only (a token gets 401 backup_key_invalid); a backup or restore of the whole workspace, no caller',
  'POST /api/pages/titles': 'session',
  'GET /api/inbox/count': 'session',
  'POST /api/inbox/read': 'session',
  'POST /api/inbox/archive': 'session',
  'GET /api/workspace/maintenance': 'session',
  'POST /api/workspace/maintenance': 'session',
  'POST /api/workspace/rooms/reset': 'session',
  'POST /api/workspace/files/reconcile': 'session',
  'POST /api/import/runs': 'session',
  'POST /api/import/runs/:id/keys': 'session',
  'POST /api/import/runs/:id/discard': 'session',
  'GET /api/import/status': 'session',
  'GET /api/import/manifest': 'the import key only (a token gets 401 import_key_invalid); the run’s own items',
  'POST /api/import/notion': 'the import key only (a token gets 401 import_key_invalid); reads the run’s own items back',
  'POST /api/import/file': 'the import key only (a token gets 401 import_key_invalid); a file of the run',
  'POST /api/import/users': 'the import key only (a token gets 401 import_key_invalid); people of the run',
  'POST /api/import/batch': 'the import key only (a token gets 401 import_key_invalid); the run’s records',
};

/**
 * Every Workspace DO method and the token-reachable census routes above that reach it (or why
 * none does): a DO method added later fails the coverage test until it is placed here.
 */
const DO_ROUTES: Record<string, string[] | string> = {
  fetch: 'GET /api/databases/:id/live: a WebSocket, behind pageAccess (the central guard) before the DO',
  webSocketMessage: 'the live socket', webSocketClose: 'the live socket', alarm: 'no caller', startBackfill: 'no caller', backfill: 'no caller', kickBackfill: 'no caller',
  ensure: 'internal', touched: 'a notice after a write the Worker checked', purgedRows: 'the purge of a page the Worker checked',
  updateSchema: ['PATCH /api/databases/:id/schema'],
  updateViews: ['PATCH /api/databases/:id/views'],
  setLayout: ['PATCH /api/databases/:id/layout'],
  describe: ['PATCH /api/databases/:id/description'],
  createLinkedView: ['POST /api/linked-views'],
  deleteLinkedView: 'by a linked view id, never a page id',
  inline: ['POST /api/databases/:id/placement'],
  importRows: ['POST /api/databases/:id/rows/import'],
  versionPreview: ['GET /api/pages/:id/history/:vid'],
  restore: ['POST /api/pages/:id/history/:vid/restore'],
  duplicatePages: ['POST /api/pages/:id/duplicate', 'POST /api/databases/:id/duplicate'],
  duplicateRow: ['POST /api/databases/:id/rows/:rowId/duplicate'],
  listTemplates: ['GET /api/databases/:id/templates'],
  createTemplate: ['POST /api/databases/:id/templates'],
  setDefaultTemplate: ['PUT /api/databases/:id/default-template'],
  createFromTemplate: ['POST /api/databases/:id/rows/from-template'],
  applyTemplate: ['POST /api/pages/:id/apply-template'],
  trashRow: ['DELETE /api/pages/:id'],
  restoreRow: ['POST /api/pages/:id/restore'],
  query: ['POST /api/databases/:id/query'],
  exportCsv: ['POST /api/databases/:id/export'],
  rows: ['GET /api/pages/:id/properties', 'POST /api/databases/:id/rows/read'],
  notionPage: 'GET /v1/pages/:id (the /v1 census)',
  propertyItems: 'GET /v1/pages/:id/properties/:propId (the /v1 census)',
  createRows: ['POST /api/databases/:id/rows'],
  submitForm: ['POST /api/databases/:id/forms/:viewId/responses'],
  writeValues: ['PATCH /api/pages/:id/properties'],
  moveRows: ['POST /api/databases/:id/rows/move'],
  // Plan 8: the Notion import. Its key is no token caller (no AuthUser, no Caller): the template rule never applies to it.
  importBatch: 'POST /api/import/batch: the import key’s writer of the run’s records (no Caller, the plain lock)',
  importClose: 'POST /api/import/runs/:id/close: the owner’s web session (a token gets 403 import_session_required)',
  resetAfterRewind: 'POST /api/workspace/rooms/reset and POST /api/backup/workspace/reset: the owner’s web session or the backup key; clears transient state, writes no imported content',
  forget: 'POST /api/import/runs/:id/discard: the owner’s web session (a token gets 403 import_session_required); writes nothing',
  importSettle: 'POST /api/import/settle/:dbId: the import key only (a token gets 401 import_key_invalid)',
  importValues: 'GET /api/import/values/:dbId: the import key only (a token gets 401 import_key_invalid)',
  // Into or out of a database (Plan 7 Task 4b): the Worker's movePage hands the move to the DO after its own checks.
  movePage: ['POST /api/pages/:id/move'],
  sql: 'MCP query mode sql (the MCP census: query)',
};
/** The DO's private helpers (TypeScript `private`, still on the prototype at run time): no caller outside the DO. */
const DO_PRIVATE = new Set([
  'lock', 'lockFor', 'importRefusal', 'formRefusal', 'noteForm', 'duplicateRefusal', 'noteDuplicate', 'countingCtx', 'recomputeAfter', 'rowsCtx',
  'dependantTypes', 'announce', 'noteWrites', 'schedule', 'markPending', 'rearmPending', 'backfillStep', 'snapshotsDue', 'copyOpts', 'afterWrite',
  'afterBypass', 'runCleanup', 'scheduleNow', 'learnImport', 'importRooms', 'sqlCall', 'startBackfillLocked',
]);

const MCP: Record<string, Case[]> = {
  search: [{ lists: () => tool('search', { query: 'Şablon' }) }],
  fetch: [{ byId: (id) => tool('fetch', { id }) }, { lists: () => tool('fetch', { id: plain }) }],
  'create-pages': [
    { byId: (id) => tool('create-pages', { parent: { type: 'page', id }, pages: [{ title: 'Ajan' }] }) },
    { byId: (id) => tool('create-pages', { parent: { type: 'database', id }, pages: [{ title: 'Ajan' }] }) },
  ],
  'update-page': [{ byId: (id) => tool('update-page', { id, title: 'Ajan' }) }],
  'move-pages': [
    { byId: (id) => tool('move-pages', { ids: [id], parent: { type: 'teamspace', id: ts } }) },
    { byId: (id) => tool('move-pages', { ids: [plain], parent: { type: 'page', id } }) },
    { byId: (id) => tool('move-pages', { ids: [plain], parent: { type: 'database', id } }) },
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
  query: [
    { byId: (id) => tool('query', { database: id }) },
    // Mode sql (Plan 7 Task 8): a template database is no data source, and a table holds no template row.
    { byId: (id) => tool('query', { mode: 'sql', data_sources: [`collection://${id}`], query: 'SELECT count(*) FROM sqlite_master' }) },
    { byId: (id) => tool('query', { mode: 'sql', data_sources: [census, id], query: 'SELECT count(*) FROM sqlite_master' }) },
    {
      lists: async () => {
        const r = await tool('query', { mode: 'sql', data_sources: [census], query: `SELECT * FROM "collection://${census}"` });
        expect(r.status, r.text).toBe('ok');
        return r;
      },
    },
  ],
  'create-database': [{ byId: (id) => tool('create-database', { parent: { type: 'page', id }, title: 'Ajan' }) }],
  'update-database': [
    { byId: (id) => tool('update-database', { id, title: 'Ajan', changes: [] }) },
    // Task 9b: the description, and a self two-way relation with a distinct partner.
    { byId: (id) => tool('update-database', { id, description: 'Ajan açıklaması', changes: [] }) },
    { byId: (id) => tool('update-database', { id, changes: [{ add: { name: 'Önce', type: 'relation', target: id, two_way: true, partner_name: 'Sonra' } }] }) },
  ],
  'duplicate-page': [{ byId: (id) => tool('duplicate-page', { id }) }],
  'create-comment': [
    { byId: (id) => tool('create-comment', { page: id, markdown: 'Ajan' }) },
    { byId: (id) => tool('create-comment', { page: plain, discussion: id, markdown: 'Ajan' }), other: 'thread' },
  ],
  'get-comments': [{ byId: (id) => tool('get-comments', { page: id, include_resolved: true }) }],
  'update-comment': [{ byId: (id) => tool('update-comment', { comment: id, markdown: 'Ajan' }), other: 'comment' }],
  'delete-comment': [{ byId: (id) => tool('delete-comment', { comment: id }), other: 'comment' }],
  'set-discussion-resolved': [{ byId: (id) => tool('set-discussion-resolved', { discussion: id, resolved: true }), other: 'thread' }],
  // Plan 7 Task 7.
  'get-view': [{ byId: (id) => tool('get-view', { view: id }), other: 'view' }],
  'create-view': [{ byId: (id) => tool('create-view', { database: id, type: 'table', name: 'Ajan' }) }],
  'update-view': [
    { byId: (id) => tool('update-view', { view: id, name: 'Ajan' }), other: 'view' },
    { byId: (id) => tool('update-view', { view: id, delete: true }), other: 'view' },
  ],
  'create-attachment': [{ byId: (id) => tool('create-attachment', { page: id, name: 'ajan.txt', data_base64: 'YQ==' }) }],
  // The answer repeats the addresses asked (as unresolved): only a download address would name the file.
  'get-file-download-urls': [
    { byId: async (id) => masked(await tool('get-file-download-urls', { urls: [`/api/files/${tc.template}/${id}`] }), id), other: 'file' },
    { byId: async (id) => masked(await tool('get-file-download-urls', { urls: [`/api/files/${id}/${tcc.file}`] }), id) },
  ],
  'list-versions': [{ byId: (id) => tool('list-versions', { page: id }) }],
  'get-version': [{ byId: (id) => tool('get-version', { page: id, version: crypto.randomUUID() }) }],
  'restore-version': [{ byId: (id) => tool('restore-version', { page: id, version: crypto.randomUUID() }) }],
  'list-favorites': [{ lists: () => tool('list-favorites', {}) }],
  'update-favorites': [{ byId: (id) => tool('update-favorites', { add: [id] }) }],
  'set-comment-reaction': [{ byId: (id) => tool('set-comment-reaction', { comment: id, emoji: '👍', on: true }), other: 'comment' }],
};

/** The template content's own columns and grants: nothing the census sends may change them. */
async function snapshot() {
  const ids = [...Object.values(tc), tcc.trashed];
  const pages = await env.DB.prepare(
    `SELECT id, title, trashed_at, parent_id, acl_id, perm_custom, edited_at FROM pages WHERE id IN (SELECT value FROM json_each(?1)) ORDER BY id`,
  ).bind(JSON.stringify(ids)).all();
  const grants = await env.DB.prepare(`SELECT COUNT(*) AS n FROM acl_grants WHERE acl_id IN (SELECT acl_id FROM pages WHERE id IN (SELECT value FROM json_each(?1)))`).bind(JSON.stringify(ids)).first('n');
  const children = await env.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(ids)).first('n');
  // The inline database's schema, views, layout and placement, and the linked views showing it (P7-R88: DO writes too).
  const dbs = await env.DB.prepare(`SELECT page_id, schema, views, layout, inline FROM databases WHERE page_id IN (SELECT value FROM json_each(?1)) ORDER BY page_id`).bind(JSON.stringify(ids)).all();
  const links = (await env.DB.prepare(`SELECT id, views, version, deleted_at FROM linked_views WHERE database_id IN (SELECT value FROM json_each(?1)) ORDER BY id`).bind(JSON.stringify(ids)).all()).results;
  // Plan 7 Task 6: the template content's discussions and comments (bodies, resolution, reactions, deletion).
  const threads = await env.DB.prepare(`SELECT id, resolved_at, deleted_at, updated_at FROM comment_threads WHERE page_id IN (SELECT value FROM json_each(?1)) ORDER BY id`).bind(JSON.stringify(ids)).all();
  const comments = await env.DB.prepare(`SELECT id, body, reactions, edited_at, deleted_at FROM comments WHERE page_id IN (SELECT value FROM json_each(?1)) ORDER BY id`).bind(JSON.stringify(ids)).all();
  // Plan 7 Task 7: the files of template content.
  const files = await env.DB.prepare(`SELECT id, page_id FROM files WHERE page_id IN (SELECT value FROM json_each(?1)) ORDER BY id`).bind(JSON.stringify(ids)).all();
  // Final review F2: favorites of template content (the owner's, set up below) stay as they are.
  const favorites = await env.DB.prepare(`SELECT user_id, page_id, position FROM favorites WHERE page_id IN (SELECT value FROM json_each(?1)) ORDER BY user_id, page_id`).bind(JSON.stringify([...ids, tcc.trashed])).all();
  return { pages: pages.results, grants, children, dbs: dbs.results, links, threads: threads.results, comments: comments.results, files: files.results, favorites: favorites.results };
}

beforeAll(async () => {
  owner = await bootstrapOwner('owner@census.test');
  ts = await createTeamspace(owner, 'Genel', 'open');
  member = await newUser(owner, 'member@census.test', 'member');
  place.owner = owner;
  place.teamspace = ts;
  token = await mintToken(owner);
  const db = await newDb(owner, 'Sayım');
  census = db.id;
  const made = await send('POST', `/api/databases/${db.id}/templates`, owner, { title: 'Şablon sayımı' });
  expect(made.status, await made.clone().text()).toBe(201);
  tc.template = ((await json(made)) as { template: { id: string } }).template.id;
  const sub = await send('POST', '/api/pages', owner, { parent: { kind: 'page', id: tc.template }, title: 'Şablon alt sayfası', subpage_block: false });
  expect(sub.status, await sub.clone().text()).toBe(201);
  tc.sub = ((await json(sub)) as { page: { id: string } }).page.id;
  const inner = await send('POST', '/api/databases', owner, {
    parent: { kind: 'page', id: tc.template }, title: 'Şablon tablosu', inline: true, properties: [{ name: 'Kod', type: 'unique_id', config: { prefix: 'SBL' } }], subpage_block: false,
  });
  expect(inner.status, await inner.clone().text()).toBe(201);
  tc.inner = ((await json(inner)) as { page: { id: string } }).page.id;
  const [row] = await rows(owner, tc.inner, [{ title: 'Şablon satırı' }]);
  tc.row = row.id;
  const p = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Sıradan' });
  plain = ((await json(p)) as { page: { id: string } }).page.id;
  otherDb = (await newDb(owner, 'Sıradan tablo')).id;
  // A discussion on the template page, written in the web session (template content takes comments there).
  const th = await send('POST', `/api/pages/${tc.template}/threads`, owner, {
    initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Şablon yorumu', styles: {} }] }] }, metadata: { anchor: 'page' },
  });
  expect(th.status, await th.clone().text()).toBe(200);
  const thread = (await json(th)) as { id: string; comments: { id: string }[] };
  tcc.thread = thread.id;
  tcc.comment = thread.comments[0]!.id;
  // Plan 7 Task 7: the template's inline database's view, a file on the template page, and the owner's favorite of it.
  tcc.view = ((await json(await send('GET', `/api/databases/${tc.inner}`, owner))) as { database: { views: { id: string }[] } }).database.views[0]!.id;
  const up = await SELF.fetch(`${ORIGIN}/api/files?page=${tc.template}&name=sablon.txt`, { method: 'POST', body: new Uint8Array([1, 2, 3]), headers: { cookie: owner.cookie, 'content-type': 'text/plain', origin: ORIGIN } });
  expect(up.status, await up.clone().text()).toBe(201);
  tcc.file = ((await up.json()) as { file: { id: string } }).file.id;
  await env.DB.prepare('INSERT INTO favorites (user_id, page_id, position) VALUES (?1, ?2, 0), (?1, ?3, 1)').bind(owner.id, tc.template, tc.sub).run();
  // Final review F2: a linked view of the template's inline database, and a trashed page under the template.
  const link = await send('POST', '/api/linked-views', owner, { host: plain, block: linkBlock, database: tc.inner });
  expect(link.status, await link.clone().text()).toBeLessThan(300);
  tcc.link = ((await json(link)) as { link: { id: string } }).link.id;
  const gone = await send('POST', '/api/pages', owner, { parent: { kind: 'page', id: tc.template }, title: 'Şablonun çöpü', subpage_block: false });
  tcc.trashed = ((await json(gone)) as { page: { id: string } }).page.id;
  expect((await send('DELETE', `/api/pages/${tcc.trashed}`, owner)).status).toBe(200);
  // A pending guest invite to a template sub-page (the owner's people screen names its page).
  await env.DB.prepare(`INSERT INTO invites (token_hash, id, email, role, page_id, level, created_by, expires_at) VALUES (?1, ?2, 'davet@census.test', 'guest', ?3, 'view', ?4, ?5)`)
    .bind(crypto.randomUUID(), crypto.randomUUID(), tc.sub, owner.id, Date.now() + 86_400_000).run();
  // A page the owner sees that mentions template content: its backlinks must never list it (P7-R68).
  const mentioner = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Şablona bağlanan' });
  const mid = ((await json(mentioner)) as { page: { id: string } }).page.id;
  expect((await send('PUT', `/api/pages/${mid}/content`, owner, { mode: 'replace', markdown: `<mention-page id="${tc.sub}">Alt</mention-page>` })).status).toBe(200);
  // And a template sub-page that mentions the ordinary page: its backlinks must never list the sub-page.
  expect((await send('PUT', `/api/pages/${tc.sub}/content`, owner, { mode: 'replace', markdown: `<mention-page id="${plain}">Sıradan</mention-page>` })).status).toBe(200);
});

describe('template census (P7-R68)', () => {
  it('lists every /v1 route and every MCP tool', () => {
    const routes = [...new Set(v1App.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))].sort();
    expect(routes).toEqual(Object.keys(V1).sort());
    expect([...TOOL_NAMES].sort()).toEqual(Object.keys(MCP).sort());
    // Every Workspace DO method is placed: reached by a census route, or why no token route names an id through it.
    const methods = Object.getOwnPropertyNames(Workspace.prototype).filter((m) => m !== 'constructor' && typeof Object.getOwnPropertyDescriptor(Workspace.prototype, m)?.value === 'function');
    expect(methods.filter((m) => !(m in DO_ROUTES) && !DO_PRIVATE.has(m)), 'DO methods missing from DO_ROUTES').toEqual([]);
    for (const [m, routes] of Object.entries(DO_ROUTES)) if (Array.isArray(routes)) for (const r of routes) expect(Object.keys(API), `${m} → ${r}`).toContain(r);
  });

  it('lists every /api route a token can reach, or why it needs no case; the session-only ones refuse a token (final review F2)', async () => {
    const shape = (route: string) => route.replace(/:[^/ ]+/g, ':');
    const mounted = [...new Set(app.routes.filter((r) => r.path.startsWith('/api/') && r.method !== 'ALL').map((r) => `${r.method} ${r.path}`))];
    const placed = new Set([...Object.keys(API), ...Object.keys(API_OUTSIDE)].map(shape));
    expect(mounted.filter((r) => !placed.has(shape(r))), 'token-reachable /api routes outside the census').toEqual([]);
    const known = new Set(mounted.map(shape));
    expect([...Object.keys(API), ...Object.keys(API_OUTSIDE)].filter((r) => !known.has(shape(r))), 'census rows naming no mounted route').toEqual([]);
    expect(Object.keys(API).filter((r) => r in API_OUTSIDE)).toEqual([]);
    const refused: string[] = [];
    for (const [route, why] of Object.entries(API_OUTSIDE)) {
      if (why !== 'session') continue;
      const [method, path] = route.split(' ') as [string, string];
      const got = await rest(method, path.replace(/:[^/]+/g, () => crypto.randomUUID()), method === 'GET' || method === 'DELETE' ? undefined : {});
      if (got.status !== 403 || !/session_required$/.test(got.code ?? '')) refused.push(`${route}: ${got.status} ${got.code}`);
    }
    expect(refused, 'routes said to be session-only that answer a token otherwise').toEqual([]);
  });

  it('visibleIdsStmt and visibleTitlesStmt leave template content out unless the caller opts in (P7-R113)', async () => {
    const ids = [...Object.values(tc), plain];
    const got = async (stmt: D1PreparedStatement) => (await stmt.all<{ id: string }>()).results.map((r) => r.id).sort();
    expect(await got(visibleIdsStmt(env.DB, ids, owner.id))).toEqual([plain]);
    expect(await got(visibleTitlesStmt(env.DB, ids, owner.id))).toEqual([plain]);
    expect(await got(visibleIdsStmt(env.DB, ids, owner.id, { templates: true }))).toEqual([...ids].sort());
    expect(await got(visibleTitlesStmt(env.DB, ids, owner.id, { templates: true }))).toEqual([...ids].sort());
  });

  for (const [surface, table] of [['/v1', V1], ['MCP', MCP], ['token /api', API]] as const) {
    it(`every ${surface} surface answers template content as a missing page and lists none of it`, async () => {
      const before = await snapshot();
      // Every surface is asked; the differences are reported together.
      const problems: string[] = [];
      for (const [name, cases] of Object.entries(table)) {
        for (const [i, c] of cases.entries()) {
          if ('lists' in c) {
            const { text } = await c.lists();
            for (const id of [...Object.values(tc), tcc.trashed]) if (text.includes(id)) problems.push(`${name}: lists ${id}`);
            continue;
          }
          const missing = await c.byId(crypto.randomUUID());
          // `other`: the surface takes a discussion or comment id, asked with the template's.
          const named: [string, string][] = c.other ? [[c.other, tcc[c.other]]] : (c.ids ?? all).map((k) => [k, tc[k]]);
          for (const [key, value] of named) {
            const got = await c.byId(value);
            if (got.status !== missing.status || got.code !== missing.code) {
              problems.push(`${name} #${i} with the ${key}: ${got.status} ${got.code} (missing: ${missing.status} ${missing.code}) ${got.text.slice(0, 160)}`);
            } else if (got.text.includes(value)) problems.push(`${name} #${i} with the ${key}: names it`);
          }
        }
      }
      expect(problems).toEqual([]);
      // Nothing was written to template content.
      expect(await snapshot()).toEqual(before);
    }, 120_000);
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

  it('an `after` naming template content by its page id is refused as a missing id; a child_database of template content reads as a missing one (Task 9c)', async () => {
    const p = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Şablona bakan sıra' });
    const page = ((await json(p)) as { page: { id: string } }).page.id;
    const blocks = [
      { id: crypto.randomUUID(), type: 'subpage', props: { pageId: tc.template, label: 'Şablon' }, children: [] },
      { id: crypto.randomUUID(), type: 'database', props: { databaseId: tc.inner, linkId: '' }, children: [] },
      para('son'),
    ];
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks })).status).toBe(200);
    const append = (after: string) => rest('PATCH', `/v1/blocks/${page}/children`, { after, children: [{ type: 'divider', divider: {} }] });
    const missing = await append(crypto.randomUUID());
    expect(missing.status, missing.text).toBe(400);
    for (const id of [tc.template, tc.inner]) {
      const got = await append(id);
      expect({ status: got.status, code: got.code }, id).toEqual({ status: missing.status, code: missing.code });
    }
    // The listed child_page and child_database read as ones of missing pages: no id of template content.
    const listed = (await rest('GET', `/v1/blocks/${page}/children`)).text;
    for (const id of Object.values(tc)) expect(listed).not.toContain(id);
    const q = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Eksiğe bakan sıra' });
    const twin = ((await json(q)) as { page: { id: string } }).page.id;
    const twinBlocks = [
      { ...blocks[0]!, id: crypto.randomUUID(), props: { pageId: crypto.randomUUID(), label: 'Şablon' } },
      { ...blocks[1]!, id: crypto.randomUUID(), props: { databaseId: crypto.randomUUID(), linkId: '' } },
      para('son'),
    ];
    expect((await send('PUT', `/api/pages/${twin}/content`, owner, { mode: 'replace', blocks: twinBlocks })).status).toBe(200);
    const strip = (text: string) => (JSON.parse(text) as { results: Record<string, unknown>[] }).results.map((o) => ({ ...o, id: '-', parent: '-', created_time: '-', last_edited_time: '-' }));
    expect(strip(listed)).toEqual(strip((await rest('GET', `/v1/blocks/${twin}/children`)).text));
    // Nothing was appended by the refused writes.
    expect((JSON.parse(listed) as { results: unknown[] }).results).toHaveLength(3);
  });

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


// Plan 7 Task 6's comments name pages in their bodies: a mention of or a link to template content
// reads, for a token, exactly as one of a missing page, and a token's new comment naming it is
// refused as one naming a missing page (P7-R68).
describe('template content named in a comment (P7-R68, Task 6)', () => {
  const para = (inline: unknown[]) => [{ type: 'paragraph', content: inline }];
  const mention = (id: string) => ({ type: 'mention', props: { kind: 'page', id, date: '', label: 'Ad' } });
  const link = (id: string) => ({ type: 'link', href: `/p/${id}`, content: [{ type: 'text', text: 'bağ', styles: {} }] });

  /** A page discussion naming `ids`; `property`: a property comment (Plan 6 Task 5) on a row of an ordinary database instead. */
  async function commented(ids: string[], property = false): Promise<{ page: string; thread: string }> {
    let page: string;
    let metadata: Record<string, unknown> = { anchor: 'page' };
    if (property) {
      const made = await newDb(owner, 'Alan yorumları', [{ name: 'Not', type: 'rich_text' }]);
      const not = made.schema.properties.find((p) => p.name === 'Not')!.id;
      const [row] = await rows<{ id: string }>(owner, made.id, [{ title: 'Yorumlu satır', values: { [not]: [{ type: 'text', text: 'dolu', styles: {} }] } }]);
      page = row!.id;
      metadata = { anchor: 'property', property: not };
    } else {
      const p = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Yorumlu' });
      page = ((await json(p)) as { page: { id: string } }).page.id;
    }
    const body = para([{ type: 'text', text: 'Bak ', styles: {} }, ...ids.flatMap((id) => [mention(id), { type: 'text', text: ' ', styles: {} }, link(id)])]);
    const th = await send('POST', `/api/pages/${page}/threads`, owner, { initialComment: { body }, metadata });
    expect(th.status, await th.clone().text()).toBe(200);
    return { page, thread: ((await json(th)) as { id: string }).id };
  }

  it('/v1 comments, MCP get-comments and a token /api thread read show it as a missing page, byte for byte', async () => {
    const named = await commented(Object.values(tc));
    const none = await commented(Object.values(tc).map(() => crypto.randomUUID()));
    const reads: [string, (p: { page: string; thread: string }) => Promise<string>][] = [
      ['/v1 comments', async (p) => JSON.stringify(JSON.parse((await rest('GET', `/v1/comments?block_id=${p.page}`)).text).results.map((r: { rich_text: unknown }) => r.rich_text))],
      ['MCP get-comments', async (p) => JSON.stringify((await call(token, 'get-comments', { page: p.page })).data.discussions.map((d: { comments: { markdown: string }[] }) => d.comments.map((x) => x.markdown)))],
      ['token /api thread', async (p) => JSON.stringify(JSON.parse((await rest('GET', `/api/pages/${p.page}/threads/${p.thread}`)).text).thread.comments.map((x: { body: unknown }) => x.body))],
    ];
    // Block ids differ between the two comments; nothing else may.
    const noIds = (t: string) => t.replaceAll(/"id":"[0-9a-f-]{36}"/g, '');
    for (const [name, read] of reads) {
      const a = await read(named);
      for (const id of Object.values(tc)) expect(a, `${name} names ${id}`).not.toContain(id);
      expect(noIds(a), name).toBe(noIds(await read(none)));
    }
    // A property comment (Plan 6 Task 5) reads the same through the same routes.
    const onRow = await commented(Object.values(tc), true);
    const noneOnRow = await commented(Object.values(tc).map(() => crypto.randomUUID()), true);
    for (const [name, read] of reads) {
      const a = await read(onRow);
      for (const id of Object.values(tc)) expect(a, `${name} (property comment) names ${id}`).not.toContain(id);
      expect(noIds(a), `${name} (property comment)`).toBe(noIds(await read(noneOnRow)));
    }
  });

  it('a token comment naming template content is refused as one naming a missing page', async () => {
    const page = await commented([]);
    for (const [key, id] of [...Object.entries(tc), ['missing', crypto.randomUUID()]] as [string, string][]) {
      const v = await rest('POST', '/v1/comments', { parent: { page_id: page.page }, rich_text: [{ type: 'mention', mention: { type: 'page', page: { id } } }] });
      expect({ status: v.status, code: v.code }, key).toEqual({ status: 409, code: 'hidden_reference_changed' });
      const m = await call(token, 'create-comment', { page: page.page, markdown: `<mention-page id="${id}">x</mention-page>` });
      expect(m.isError, key).toBe(true);
      expect(m.data.error.code, key).toBe('hidden_reference_changed');
    }
  });
});
