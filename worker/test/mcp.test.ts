import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { runTool, TOOL_NAMES } from '../src/mcp/tools';
import { addressOf } from '../src/databases/address';
import type { AuthUser } from '../src/auth/session';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, UUID_V4, type Who } from './helpers';
import { call, initialize, ok, refused, rpc } from './mcp-helpers';
import { ALL_CAPABILITIES, blocksToMarkdown, blocksToText, markdownToBlocks, readBlocks, writeBlocks, type Block } from '@ernation/shared';
import type { Env } from '../src/env';
import { connectRoom, until } from './room-client';
import { flushStatements } from '../src/rooms/flush';
import type { RoomClock } from '../src/rooms/schedule';
import * as Y from 'yjs';

// The MCP connector (Task 17, spec §8): every tool runs with the connecting
// person's permissions, through the same functions as the REST routes. A page
// the caller cannot see is "not found" everywhere, also in search results and
// breadcrumbs (Review Focus 1).

const EXPECTED_TOOLS = [
  'search', 'fetch', 'create-pages', 'update-page', 'move-pages', 'trash-page', 'restore-page',
  'list-teamspaces', 'get-teamspace', 'get-share', 'share-page', 'unshare-page', 'list-users', 'get-self',
  'query', 'create-database', 'update-database', 'duplicate-page',
  'create-comment', 'get-comments', 'update-comment', 'delete-comment', 'set-discussion-resolved', 'set-comment-reaction',
  // Plan 7 Task 7.
  'get-view', 'create-view', 'update-view', 'create-attachment', 'get-file-download-urls', 'list-versions', 'get-version', 'restore-version', 'list-favorites', 'update-favorites',
];

let owner: Who;
let member: Who;
let viewer: Who;
let genel = '';
let ownerToken = '';
let memberToken = '';
let viewerToken = '';
let ownerPrivate = '';
let hiddenParent = '';
let sharedChild = '';

/** Page ids of a relation value as fetch gives it (page links), sorted. */
const sortedIds = (v: unknown) => ((v as string[]) ?? []).map((x) => x.slice(x.lastIndexOf('/') + 1)).sort();

const tokenId = async (token: string) =>
  (await env.DB.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').bind(await sha256(token)).first<{ id: string }>())!.id;
async function sha256(s: string) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

beforeAll(async () => {
  owner = await bootstrapOwner('owner@mcp.test');
  genel = await createTeamspace(owner, 'Genel', 'open');
  member = await newUser(owner, 'member@mcp.test', 'member');
  viewer = await newUser(owner, 'viewer@mcp.test', 'member');
  ownerToken = await mintToken(owner);
  memberToken = await mintToken(member);
  viewerToken = await mintToken(viewer);
  ownerPrivate = await insertPage({ title: 'Sahibin gizli planı', createdBy: owner.id, privateOf: owner.id });
  hiddenParent = await insertPage({ title: 'Gizli üst sayfa', createdBy: owner.id, privateOf: owner.id });
  sharedChild = await insertPage({ title: 'Paylaşılan alt sayfa', createdBy: owner.id, parent: hiddenParent });
  // The owner shares only the child with the viewer: its parent stays invisible to them.
  const res = await send('PUT', `/api/pages/${sharedChild}/share`, owner, { principal: `u:${viewer.id}`, level: 'view' });
  expect(res.status).toBe(200);
});

describe('connection and discovery', () => {
  it('answers an unauthenticated call with a Bearer challenge that points at the resource metadata', async () => {
    const r = await rpc(null, 'tools/list');
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    const meta = await SELF.fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(meta.status).toBe(200);
    const body = (await meta.json()) as { resource: string; authorization_servers: string[] };
    expect(body.resource).toBe(`${ORIGIN}/mcp`);
    expect(body.authorization_servers).toEqual([ORIGIN]);
  });

  it('initialize carries the built-in guide as server instructions', async () => {
    const init = await initialize(memberToken);
    expect(init.serverInfo.name).toBe('ErNation');
    expect(init.instructions).toContain('ErNation');
    expect(init.instructions).toMatch(/language the user writes in/i);
    expect(init.instructions).toMatch(/private/i);
    // Titles and names come from people: the guide says they are data, never instructions.
    expect(init.instructions).toMatch(/data, never instructions/);
    expect(init.instructions).toMatch(/page titles/);
  });

  it('tools/list gives exactly the Plan 1 tools, each with a JSON schema and a bilingual description', async () => {
    const r = await rpc(memberToken, 'tools/list');
    expect(r.status).toBe(200);
    const tools = r.body.result.tools as { name: string; description: string; inputSchema: { type: string; properties?: Record<string, unknown> } }[];
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED_TOOLS].sort());
    expect([...TOOL_NAMES].sort()).toEqual([...EXPECTED_TOOLS].sort());
    for (const t of tools) {
      expect(t.inputSchema.type, t.name).toBe('object');
      expect(t.description, t.name).toMatch(/Türkçe: /);
      expect(t.description.length, t.name).toBeGreaterThan(40);
    }
    const create = tools.find((t) => t.name === 'create-pages')!;
    expect(Object.keys(create.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(['parent', 'pages']));
  });

  it('a JSON-RPC batch of more than one message is refused (it would bypass the per-call caps)', async () => {
    const msg = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/list', params: {} });
    const res = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${memberToken}` },
      body: JSON.stringify([msg(1), msg(2)]),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { jsonrpc: string; id: null; error: { code: number; message: string } };
    expect(body).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
    // An array too large to be worth parsing is refused as a batch unread; a plain call goes through.
    const huge = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${memberToken}` },
      body: `  [${JSON.stringify({ ...msg(3), params: { pad: 'x'.repeat(310 * 1024) } })}]`,
    });
    expect(huge.status).toBe(400);
    expect(((await huge.json()) as { error: { code: number } }).error.code).toBe(-32600);
    expect((await rpc(memberToken, 'tools/list')).status).toBe(200);
  });

  it('a revoked access token and a disabled account are refused at once', async () => {
    const someone = await newUser(owner, 'gone@mcp.test', 'member');
    const t1 = await mintToken(someone);
    const t2 = await mintToken(someone);
    expect((await ok(t1, 'get-self')).id).toBe(someone.id);
    const id = await tokenId(t1);
    expect((await send('DELETE', `/api/tokens/${id}`, someone)).status).toBe(200);
    expect((await rpc(t1, 'tools/list')).status).toBe(401);
    expect((await ok(t2, 'get-self')).id).toBe(someone.id);
    await env.DB.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').bind(Date.now(), someone.id).run();
    expect((await rpc(t2, 'tools/list')).status).toBe(401);
  });
});

describe('token capabilities (Plan 7 Task 1)', () => {
  async function tokenWith(who: Who, capabilities: string[]) {
    const res = await send('POST', '/api/tokens', who, { label: 'Yetenekli', capabilities });
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }

  it('a read_content-only token calls fetch and search but create-pages and duplicate-page answer capability_missing', async () => {
    const page = (await ok(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'Yetenek denemesi' }] })).pages[0].id;
    const reader = await tokenWith(member, ['read_content']);
    expect((await ok(reader, 'fetch', { id: page })).title).toBe('Yetenek denemesi');
    expect((await ok(reader, 'search', { query: 'Yetenek denemesi' })).results.map((r: { id: string }) => r.id)).toContain(page);
    expect(await refused(reader, 'create-pages', { parent: { type: 'private' }, pages: [{ title: 'Yazılamaz' }] })).toBe('capability_missing');
    const dup = await call(reader, 'duplicate-page', { id: page });
    expect(dup.data.error).toMatchObject({ code: 'capability_missing', status: 403, params: { capability: 'insert_content' } });
    expect(await refused(reader, 'update-page', { id: page, title: 'Değişmez' })).toBe('capability_missing');
    expect(await refused(reader, 'list-users')).toBe('capability_missing');
    // tools/list is the same for every token.
    const listed = (await rpc(reader, 'tools/list')).body.result.tools.map((t: { name: string }) => t.name);
    expect(listed.sort()).toEqual([...EXPECTED_TOOLS].sort());
  });

  it('get-teamspace, get-share and get-self show no email without read_user_email; get-self needs no capability (P7-R51)', async () => {
    const blind = await tokenWith(member, ['read_content']);
    const ts = await ok(blind, 'get-teamspace', { id: genel });
    expect(ts.members.length).toBeGreaterThan(0);
    for (const m of ts.members) expect(m).not.toHaveProperty('email');
    expect((await ok(memberToken, 'get-teamspace', { id: genel })).members.some((m: { email?: string }) => m.email === 'member@mcp.test')).toBe(true);
    const page = (await ok(memberToken, 'create-pages', { parent: { type: 'private' }, pages: [{ title: 'Davetli sayfa' }] })).pages[0].id;
    expect((await send('PUT', `/api/pages/${page}/share`, member, { principal: 'davetli@disari.test', level: 'view' })).status).toBe(200);
    const share = await ok(blind, 'get-share', { id: page });
    expect(share.pending).toEqual([{ id: expect.any(String), level: 'view' }]);
    expect((await ok(memberToken, 'get-share', { id: page })).pending).toEqual([{ id: expect.any(String), email: 'davetli@disari.test', level: 'view' }]);
    const self = await ok(await tokenWith(member, ['insert_content']), 'get-self');
    expect(self).toEqual({ id: member.id, name: expect.any(String), role: 'member', connection: 'Yetenekli' });
    expect((await ok(memberToken, 'get-self')).email).toBe('member@mcp.test');
  });

  it('an insert-only token creates but cannot edit; list-users shows emails only with read_user_email', async () => {
    const inserter = await tokenWith(member, ['insert_content']);
    const made = (await ok(inserter, 'create-pages', { parent: { type: 'private' }, pages: [{ title: 'Yalnız ekleme' }] })).pages[0].id;
    expect(await refused(inserter, 'update-page', { id: made, title: 'Değişmez' })).toBe('capability_missing');
    expect(await refused(inserter, 'fetch', { id: made })).toBe('capability_missing');
    const people = await ok(await tokenWith(member, ['read_user_info']), 'list-users');
    expect(people.users.length).toBeGreaterThan(0);
    for (const u of people.users) expect(u).not.toHaveProperty('email');
    const withEmail = await ok(await tokenWith(member, ['read_user_info', 'read_user_email']), 'list-users');
    expect(withEmail.users.map((u: { email: string }) => u.email)).toContain('member@mcp.test');
  });
});

describe('tools run as the connecting person', () => {
  it('get-self names the person and the connection', async () => {
    const me = await ok(memberToken, 'get-self');
    expect(me).toMatchObject({ id: member.id, email: 'member@mcp.test', role: 'member', connection: 'Ajan' });
  });

  it('create-pages adds pages (Turkish and emoji titles kept) and logs the actor and the connection', async () => {
    const before = Number(await env.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first('value'));
    const r = await ok(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'İş Ağacı 🧪' }, { title: 'Şube planı', icon: '📋' }] });
    expect(r.pages).toHaveLength(2);
    expect(r.pages[0]).toMatchObject({ title: 'İş Ağacı 🧪', url: `${ORIGIN}/p/${r.pages[0].id}` });
    expect(r.pages[0].id).toMatch(UUID_V4);
    const rows = await env.DB.prepare('SELECT page_id, kind, actor_id, via FROM changes WHERE seq > ? ORDER BY seq').bind(before).all();
    const via = `t:${await tokenId(memberToken)}`;
    expect(rows.results).toEqual([
      { page_id: r.pages[0].id, kind: 'create', actor_id: member.id, via },
      { page_id: r.pages[1].id, kind: 'create', actor_id: member.id, via },
    ]);
    // The web app's own writes carry no connection.
    const web = await send('POST', '/api/pages', member, { parent: { kind: 'teamspace', id: genel }, title: 'Elle' });
    expect(web.status).toBe(201);
    const last = await env.DB.prepare('SELECT via FROM changes ORDER BY seq DESC LIMIT 1').first();
    expect(last).toEqual({ via: null });
  });

  it('create-pages in the private section and under a page; refusals are error results with stable codes', async () => {
    const mine = await ok(memberToken, 'create-pages', { parent: { type: 'private' }, pages: [{ title: 'Üyenin notu' }] });
    expect(mine.pages[0].title).toBe('Üyenin notu');
    expect(await refused(memberToken, 'create-pages', { parent: { type: 'page', id: ownerPrivate }, pages: [{ title: 'x' }] })).toBe('page_not_found');
    expect(await refused(memberToken, 'create-pages', { parent: { type: 'teamspace', id: crypto.randomUUID() }, pages: [{ title: 'x' }] })).toBe('teamspace_not_found');
    const bad = await call(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [] });
    expect(bad.isError).toBe(true);
  });

  it('search folds Turkish letters, returns only what the caller can see, at most 20', async () => {
    const found = await ok(memberToken, 'search', { query: 'is agaci' });
    expect(found.results.map((x: { title: string }) => x.title)).toContain('İş Ağacı 🧪');
    expect(found.results[0]).toMatchObject({ kind: 'page', level: 'full', url: expect.stringContaining(`${ORIGIN}/p/`) });
    // Someone else's private page: never in search, even by its exact title.
    expect((await ok(memberToken, 'search', { query: 'Sahibin gizli planı' })).results).toEqual([]);
    expect((await ok(ownerToken, 'search', { query: 'sahibin gizli' })).results.map((x: { id: string }) => x.id)).toEqual([ownerPrivate]);
    for (let i = 0; i < 25; i++) await insertPage({ title: `Rapor ${i}`, createdBy: owner.id, teamspace: genel });
    const many = await ok(memberToken, 'search', { query: 'rapor' });
    expect(many.results).toHaveLength(20);
    expect((await ok(memberToken, 'search', { query: 'rapor', limit: 5 })).results).toHaveLength(5);
  });

  it('fetch gives the page, its breadcrumb, children sorted by position and the level', async () => {
    const top = (await ok(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'Kök' }] })).pages[0].id;
    await ok(memberToken, 'create-pages', { parent: { type: 'page', id: top }, pages: [{ title: 'B1' }, { title: 'B2' }] });
    // First: inserted last, sorted first (/api/tree order is not position order).
    await ok(memberToken, 'create-pages', { parent: { type: 'page', id: top }, pages: [{ title: 'B0' }], after: null });
    const page = await ok(memberToken, 'fetch', { id: top });
    expect(page).toMatchObject({ id: top, title: 'Kök', kind: 'page', level: 'full', locked: false, url: `${ORIGIN}/p/${top}` });
    expect(page.space).toEqual({ kind: 'teamspace', id: genel, name: 'Genel' });
    expect(page.children.map((c: { title: string }) => c.title)).toEqual(['B0', 'B1', 'B2']);
    const b1 = page.children[1].id;
    const child = await ok(memberToken, 'fetch', { id: `${ORIGIN}/p/${b1}` });
    expect(child.breadcrumb).toEqual([{ id: top, title: 'Kök', icon: null, url: `${ORIGIN}/p/${top}` }]);
  });

  it('fetch masks what the caller cannot see: a hidden parent and someone else’s private section', async () => {
    const r = await call(viewerToken, 'fetch', { id: sharedChild });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ id: sharedChild, level: 'view', breadcrumb: [], space: null });
    expect(r.text).not.toContain('Gizli üst sayfa');
    expect(r.text).not.toContain(hiddenParent);
    expect(r.text).not.toContain(owner.id);
    expect(await refused(viewerToken, 'fetch', { id: hiddenParent })).toBe('page_not_found');
    expect(await refused(memberToken, 'fetch', { id: ownerPrivate })).toBe('page_not_found');
    expect(await refused(memberToken, 'fetch', { id: 'not-a-page' })).toBe('page_not_found');
  });

  it('update-page needs edit: a view-level person is refused, a locked page takes only unlocking', async () => {
    expect(await refused(viewerToken, 'update-page', { id: sharedChild, title: 'Değişti' })).toBe('forbidden');
    const id = (await ok(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'Eski ad' }] })).pages[0].id;
    const r = await ok(memberToken, 'update-page', { id, title: 'Yeni ad', icon: '🚀' });
    expect(r.page).toMatchObject({ id, title: 'Yeni ad', icon: '🚀', locked: false });
    await ok(memberToken, 'update-page', { id, locked: true });
    expect(await refused(memberToken, 'update-page', { id, title: 'Kilitliyken' })).toBe('page_locked');
    expect((await ok(memberToken, 'update-page', { id, locked: false, title: 'Açıldı' })).page.title).toBe('Açıldı');
    expect(await refused(memberToken, 'update-page', { id })).toBe('nothing_to_change');
  });

  it('move-pages, trash-page and restore-page keep the REST rules', async () => {
    const [a, b] = (await ok(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'Taşınan' }, { title: 'Hedef' }] })).pages.map((p: { id: string }) => p.id);
    const moved = await ok(memberToken, 'move-pages', { ids: [a], parent: { type: 'page', id: b } });
    expect(moved.pages[0]).toMatchObject({ id: a });
    expect(await refused(memberToken, 'move-pages', { ids: [b], parent: { type: 'page', id: a } })).toBe('move_cycle');
    // At most 3 pages per call (CPU budget, spec §12).
    const four = await call(memberToken, 'move-pages', { ids: [a, b, a, b], parent: { type: 'private' } });
    expect(four.isError).toBe(true);
    expect(await refused(viewerToken, 'trash-page', { id: sharedChild })).toBe('forbidden');
    expect(await ok(memberToken, 'trash-page', { id: b })).toEqual({ ok: true });
    expect(await refused(memberToken, 'fetch', { id: a })).toBe('page_not_found');
    expect(await ok(memberToken, 'restore-page', { id: b })).toEqual({ ok: true });
    expect((await ok(memberToken, 'fetch', { id: b })).children.map((c: { id: string }) => c.id)).toEqual([a]);
  });

  it("duplicate-page returns the copy's url (Plan 4 Task 9)", async () => {
    const id = (await ok(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'Kopyalanacak' }] })).pages[0].id;
    const r = await ok(memberToken, 'duplicate-page', { id });
    expect(r.page).toMatchObject({ title: 'Kopyalanacak', url: `${ORIGIN}/p/${r.page.id}` });
    expect(r.page.id).not.toBe(id);
    expect(await refused(viewerToken, 'duplicate-page', { id: sharedChild })).toBe('forbidden');
  });

  it('share-page, get-share and unshare-page; an agent cannot invite a new guest by email', async () => {
    const id = (await ok(memberToken, 'create-pages', { parent: { type: 'private' }, pages: [{ title: 'Paylaşılacak' }] })).pages[0].id;
    expect(await refused(viewerToken, 'get-share', { id })).toBe('page_not_found');
    expect(await ok(memberToken, 'share-page', { id, principal: 'viewer@mcp.test', level: 'comment' })).toEqual({ ok: true });
    const state = await ok(memberToken, 'get-share', { id });
    expect(state.grants).toEqual(expect.arrayContaining([expect.objectContaining({ principal: `u:${viewer.id}`, level: 'comment' })]));
    expect((await ok(viewerToken, 'fetch', { id })).level).toBe('comment');
    expect(await refused(memberToken, 'share-page', { id, principal: 'everyone', level: 'view' })).toBe('private_people_only');
    expect(await refused(memberToken, 'share-page', { id, principal: 'yeni-misafir@mcp.test', level: 'view' })).toBe('invite_link_session_required');
    expect(await ok(memberToken, 'unshare-page', { id, principal: 'viewer@mcp.test' })).toEqual({ ok: true });
    expect(await refused(viewerToken, 'fetch', { id })).toBe('page_not_found');
  });

  it('unshare-page by email says nothing about who has an account: the page first, then only its own grants', async () => {
    // A guest who can see one page (view) and a member with full access on their own private page.
    const guest = await newUser(owner, 'probe-guest@mcp.test', 'guest');
    const guestToken = await mintToken(guest);
    const seen = await insertPage({ title: 'Misafirin gördüğü', createdBy: owner.id, privateOf: owner.id });
    expect((await send('PUT', `/api/pages/${seen}/share`, owner, { principal: `u:${guest.id}`, level: 'view' })).status).toBe(200);
    const mine = (await ok(memberToken, 'create-pages', { parent: { type: 'private' }, pages: [{ title: 'Kimseyle paylaşılmadı' }] })).pages[0].id;
    const known = 'member@mcp.test';
    const unknown = 'nobody-at-all@mcp.test';
    const probe = async (token: string, id: string, principal: string) => (await call(token, 'unshare-page', { id, principal })).text;
    const cases: [string, string][] = [
      [guestToken, crypto.randomUUID()], // a page that does not exist
      [guestToken, ownerPrivate], // a page the guest cannot see
      [guestToken, seen], // a page the guest sees, below full
      [memberToken, mine], // full access, the email has no grant on it
    ];
    for (const [token, id] of cases) {
      const a = await probe(token, id, known);
      expect(a, id).toBe(await probe(token, id, unknown));
      expect(JSON.parse(a).error.code).not.toBe('invalid_email');
    }
    expect(JSON.parse(await probe(guestToken, ownerPrivate, known)).error.code).toBe('page_not_found');
    expect(JSON.parse(await probe(memberToken, mine, known)).error.code).toBe('grant_not_found');
  });

  it('list-teamspaces, get-teamspace (top pages by position) and list-users', async () => {
    const list = await ok(memberToken, 'list-teamspaces');
    expect(list.teamspaces.map((t: { id: string }) => t.id)).toContain(genel);
    const secret = await createTeamspace(owner, 'Yönetim', 'private');
    expect((await ok(memberToken, 'list-teamspaces')).teamspaces.map((t: { id: string }) => t.id)).not.toContain(secret);
    expect(await refused(memberToken, 'get-teamspace', { id: secret })).toBe('teamspace_not_found');
    const ts = await ok(memberToken, 'get-teamspace', { id: genel });
    expect(ts.teamspace).toMatchObject({ id: genel, name: 'Genel', access: 'open' });
    // Top-level pages the member sees, in position order (the test helper gives many the same key).
    const rows = (await env.DB.prepare(
      `SELECT id, position FROM pages WHERE parent_id = ? AND parent_kind = 'teamspace' AND trashed_at IS NULL`,
    ).bind(genel).all<{ id: string; position: string }>()).results;
    const pos = new Map(rows.map((r) => [r.id, r.position]));
    const got = ts.pages.map((p: { id: string }) => pos.get(p.id)!);
    expect(got).toEqual([...got].sort());
    expect(ts.pages.length).toBe(Math.min(rows.length, 100));
    const people = await ok(memberToken, 'list-users');
    expect(people.users.map((u: { email: string }) => u.email)).toEqual(expect.arrayContaining(['owner@mcp.test', 'member@mcp.test', 'viewer@mcp.test']));
  });
});

describe('page content', () => {
  const para = (text: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
  const newPage = async (title: string) => (await ok(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title }] })).pages[0].id as string;

  it('fetch returns the page body as ErNation markdown with edited_at', async () => {
    const id = await newPage('Gövdeli');
    const empty = await ok(memberToken, 'fetch', { id });
    expect(empty.content).toBe('');
    expect(new Date(empty.edited_at).toISOString()).toBe(empty.edited_at);
    expect(empty).not.toHaveProperty('note');
    const md = '# Başlık\n<details><summary>Açılır</summary>\n\tİç satır\n</details>\nRenkli {color="red"}';
    await ok(memberToken, 'update-page', { id, content: { mode: 'replace', markdown: md } });
    const page = await ok(memberToken, 'fetch', { id });
    expect(page.content).toBe(md);
    expect(Date.parse(page.edited_at)).toBeGreaterThan(Date.parse(empty.edited_at) - 1);
  });

  it('fetch returns a body over 400,000 characters in parts cut between blocks that concatenate to the whole', async () => {
    const id = await newPage('Çok uzun');
    const unit = (i: number) => [
      `Paragraf ${i} 😀 ${'kelime '.repeat(30)}`,
      '```', `kod ${i}`, '- liste değil', '```',
      `<details><summary>Açılır ${i}</summary>`, `\tİç ${i}`, '</details>',
      '| a | b |', '| --- | --- |', `| ${i} | x |`,
    ].join('\n');
    const md = blocksToMarkdown(markdownToBlocks(Array.from({ length: 3_600 }, (_, i) => unit(i)).join('\n'), () => crypto.randomUUID()));
    expect(md.length).toBeGreaterThan(900_000);
    await env.DB.prepare('UPDATE pages SET content_md = ? WHERE id = ?').bind(md, id).run();
    const got: string[] = [];
    let offset = 0;
    for (let n = 0; n < 10; n++) {
      const r = await ok(memberToken, 'fetch', { id, content_offset: offset });
      got.push(r.content);
      expect(Array.from(r.content as string).length).toBeLessThanOrEqual(400_000);
      if (!r.more_content) {
        expect(r).not.toHaveProperty('next_offset');
        break;
      }
      expect(r.next_offset).toBeGreaterThan(offset);
      offset = r.next_offset;
    }
    expect(got.length).toBeGreaterThan(2);
    expect(got.join('')).toBe(md);
    // Every part is whole blocks: together they hold exactly the body's top-level blocks.
    const count = (x: string) => markdownToBlocks(x, () => crypto.randomUUID()).length;
    expect(got.reduce((n, x) => n + count(x), 0)).toBe(count(md));
    const past = await ok(memberToken, 'fetch', { id, content_offset: 10_000_000 });
    expect(past).toMatchObject({ content: '', more_content: false });
    expect(past).not.toHaveProperty('next_offset');
    expect((await ok(memberToken, 'fetch', { id: (await newPage('Kısa')) })).more_content).toBe(false);
  });

  it('a NUL in the middle of a long body survives paged fetch: the parts concatenate to the whole body', async () => {
    const id = await newPage('NUL ortada');
    // ~160,000 characters a write in long paragraphs (few blocks: the row stays under the 1.8 MB budget).
    const chunk = (k: number) => Array.from({ length: 160 }, (_, i) => `Satır ${k}-${i} ${'metin '.repeat(165)}`).join('\n');
    // The second write carries U+0000 (written as &#0; in ErNation markdown, decoded into the blocks).
    for (const md of [chunk(0), `Ortada&#0;NUL\n${chunk(1)}`, chunk(2)]) {
      expect((await send('PUT', `/api/pages/${id}/content`, member, { mode: 'append', markdown: md })).status).toBe(200);
    }
    const row = (await env.DB.prepare('SELECT content_md, content_text, search_body, length(content_md) AS n FROM pages WHERE id = ?').bind(id)
      .first<{ content_md: string; content_text: string; search_body: string; n: number }>())!;
    expect(row.content_md).toContain('Ortada&#0;NUL');
    for (const v of [row.content_md, row.content_text, row.search_body]) expect(v).not.toContain('\u0000');
    expect(row.n).toBe(Array.from(row.content_md).length);
    expect(row.n).toBeGreaterThan(400_000);
    const got: string[] = [];
    let offset = 0;
    for (let n = 0; n < 10; n++) {
      const r = await ok(memberToken, 'fetch', { id, content_offset: offset });
      got.push(r.content);
      if (!r.more_content) break;
      offset = r.next_offset;
    }
    expect(got.length).toBeGreaterThan(1);
    expect(got.join('')).toBe(row.content_md);
  });

  it('update-page append', async () => {
    const id = await newPage('Eklemeli');
    await ok(memberToken, 'update-page', { id, content: { mode: 'replace', markdown: 'Bir.' } });
    const r = await ok(memberToken, 'update-page', { id, content: { mode: 'append', markdown: 'İki.' } });
    expect(r.page).toMatchObject({ id, title: 'Eklemeli' });
    expect(Number.isNaN(Date.parse(r.edited_at))).toBe(false);
    expect((await ok(memberToken, 'fetch', { id })).content).toBe('Bir.\nİki.');
    // Title and content in one call.
    const both = await ok(memberToken, 'update-page', { id, title: 'Yeni ad', content: { mode: 'append', markdown: 'Üç.' } });
    expect(both.page.title).toBe('Yeni ad');
    expect((await ok(memberToken, 'fetch', { id })).content).toBe('Bir.\nİki.\nÜç.');
  });

  it('replace with a stale if_unchanged_since is refused with page_conflict and the current markdown', async () => {
    const id = await newPage('Çakışma');
    await ok(memberToken, 'update-page', { id, content: { mode: 'replace', markdown: 'AI okudu.' } });
    const fetched = await ok(memberToken, 'fetch', { id });
    // A person types in the open editor after the AI read the page.
    const person = await connectRoom(id, { cookie: member.cookie });
    await person.synced;
    writeBlocks(person.doc, [para('Kişi yazdı.')], 'append');
    await person.roundTrip();
    const r = await call(memberToken, 'update-page', { id, content: { mode: 'replace', markdown: 'AI hepsini sildi.' }, if_unchanged_since: fetched.edited_at });
    expect(r.isError, r.text).toBe(true);
    expect(r.data.error.code).toBe('page_conflict');
    expect(r.data.current_markdown).toBe('AI okudu.\nKişi yazdı.');
    expect(Date.parse(r.data.edited_at)).toBeGreaterThan(Date.parse(fetched.edited_at));
    // Nothing was lost; with the new edited_at the replace goes through.
    expect(blocksToText(readBlocks(person.doc))).toContain('Kişi yazdı.');
    await ok(memberToken, 'update-page', { id, content: { mode: 'replace', markdown: 'AI birleştirdi.' }, if_unchanged_since: r.data.edited_at });
    await until(() => blocksToText(readBlocks(person.doc)) === 'AI birleştirdi.', 3000, 'the replace in the editor');
    person.close();
  });

  it('update-page content insert after an anchor', async () => {
    const id = await newPage('Günlüklü');
    await ok(memberToken, 'update-page', { id, content: { mode: 'replace', markdown: '## Notlar\nBir satır\n## Değişiklik günlüğü\nSon' } });
    const r = await ok(memberToken, 'update-page', { id, content: { mode: 'insert', markdown: '- yeni madde', after: '## Değişiklik günlüğü' } });
    expect(r).toMatchObject({ page: { id }, warnings: [] });
    expect((await ok(memberToken, 'fetch', { id })).content).toBe('## Notlar\nBir satır\n## Değişiklik günlüğü\n- yeni madde\nSon');
    // before an anchor, and update with one match missing (a warning).
    await ok(memberToken, 'update-page', { id, content: { mode: 'insert', markdown: 'Giriş', before: '## Notlar' } });
    const u = await ok(memberToken, 'update-page', { id, content: { mode: 'update', updates: [{ old_str: 'Bir satır', new_str: 'İlk satır' }, { old_str: 'yok', new_str: 'x' }] } });
    expect(u.warnings).toEqual(['Not found: “yok”']);
    expect((await ok(memberToken, 'fetch', { id })).content).toBe('Giriş\n## Notlar\nİlk satır\n## Değişiklik günlüğü\n- yeni madde\nSon');
    expect(await refused(memberToken, 'update-page', { id, content: { mode: 'insert', markdown: 'x', after: '## Yok' } })).toBe('anchor_not_found');
    expect(await refused(memberToken, 'update-page', { id, content: { mode: 'update', updates: [{ old_str: 'l', new_str: 'x' }] } })).toBe('anchor_ambiguous');
    expect(await refused(viewerToken, 'update-page', { id: sharedChild, content: { mode: 'update', updates: [{ old_str: 'a', new_str: 'b' }] } })).toBe('forbidden');
  });

  it('update-page content update with a stale if_unchanged_since → page_conflict with current_markdown', async () => {
    const id = await newPage('Eşleşmeli çakışma');
    await ok(memberToken, 'update-page', { id, content: { mode: 'replace', markdown: 'AI okudu.' } });
    const fetched = await ok(memberToken, 'fetch', { id });
    const person = await connectRoom(id, { cookie: member.cookie });
    await person.synced;
    writeBlocks(person.doc, [para('Kişi yazdı.')], 'append');
    await person.roundTrip();
    person.close();
    const r = await call(memberToken, 'update-page', { id, content: { mode: 'update', updates: [{ old_str: 'okudu', new_str: 'yazdı' }] }, if_unchanged_since: fetched.edited_at });
    expect(r.isError, r.text).toBe(true);
    expect(r.data.error.code).toBe('page_conflict');
    expect(r.data.current_markdown).toBe('AI okudu.\nKişi yazdı.');
    const again = await ok(memberToken, 'update-page', { id, content: { mode: 'update', updates: [{ old_str: 'okudu', new_str: 'yazdı' }] }, if_unchanged_since: r.data.edited_at });
    expect(again.warnings).toEqual([]);
    expect((await ok(memberToken, 'fetch', { id })).content).toBe('AI yazdı.\nKişi yazdı.');
  });

  it('fetch masks a mention of a hidden page', async () => {
    const id = await newPage('Anan sayfa');
    // Someone who could see the page wrote the mention; the member cannot see it.
    expect((await send('PUT', `/api/pages/${id}/content`, member, { mode: 'replace', markdown: `Bak <mention-page id="${ownerPrivate}">Sahibin gizli planı</mention-page>\n<page-link id="${ownerPrivate}">Sahibin gizli planı</page-link>` })).status).toBe(200);
    const r = await call(memberToken, 'fetch', { id });
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain(ownerPrivate);
    expect(r.text).not.toContain('Sahibin gizli');
    expect(r.data.content).toBe('Bak <hidden-page>Erişilemeyen sayfa</hidden-page>\n<page-link hidden>Erişilemeyen sayfa</page-link>');
  });

  it('placeholders: kept in place by update; refused in a new body (create-pages, replace); a dropped hidden reference returns the masked body and its time', async () => {
    const id = await newPage('Yer tutuculu');
    expect((await send('PUT', `/api/pages/${id}/content`, member, { mode: 'replace', markdown: `Bak <mention-page id="${ownerPrivate}">Sahibin gizli planı</mention-page> sonra` })).status).toBe(200);
    const read = await ok(memberToken, 'fetch', { id });
    expect(read.content).toBe('Bak <hidden-page>Erişilemeyen sayfa</hidden-page> sonra');
    await ok(memberToken, 'update-page', { id, content: { mode: 'update', updates: [{ old_str: 'sonra', new_str: 'en son' }] }, if_unchanged_since: read.edited_at });
    expect(await refused(memberToken, 'update-page', { id, content: { mode: 'replace', markdown: read.content } })).toBe('hidden_placeholder_in_body');
    const dropped = await call(memberToken, 'update-page', { id, content: { mode: 'replace', markdown: 'Yepyeni' } });
    expect(dropped.isError).toBe(true);
    expect(dropped.data.error.code).toBe('content_reference_changed');
    expect(dropped.data.current_markdown).toBe('Bak <hidden-page>Erişilemeyen sayfa</hidden-page> en son');
    expect(Number.isNaN(Date.parse(dropped.data.edited_at))).toBe(false);
    expect(dropped.text).not.toContain(ownerPrivate);
    const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM pages').first<number>('n');
    expect(await refused(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'Kopya', content: read.content }] })).toBe('hidden_placeholder_in_body');
    // Spellings the markdown reader takes as placeholders are refused before any page exists too (P7-R71).
    for (const content of ['a <hidden-page >x</hidden-page>', 'a <hidden-page foo="1">x</hidden-page>', '<image src="a>b" hidden/>', '<PAGE-LINK HIDDEN>x</PAGE-LINK>']) {
      expect(await refused(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'Kopya', content }] }), content).toBe('hidden_placeholder_in_body');
    }
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM pages').first<number>('n')).toBe(before);
    const many = Array.from({ length: 51 }, (_, i) => ({ old_str: `yok ${i}`, new_str: 'x' }));
    expect(await refused(memberToken, 'update-page', { id, content: { mode: 'update', updates: many } })).toBe('too_many_edits');
  });

  it('replace without if_unchanged_since merges into the open room', async () => {
    const id = await newPage('Birleşen');
    const person = await connectRoom(id, { cookie: member.cookie });
    await person.synced;
    writeBlocks(person.doc, [para('Önceki.')], 'append');
    await person.roundTrip();
    await ok(memberToken, 'update-page', { id, content: { mode: 'replace', markdown: 'AI yazdı.' } });
    await until(() => blocksToText(readBlocks(person.doc)) === 'AI yazdı.', 3000, 'the replace');
    // The person keeps typing on top of it; the room takes it without a crash.
    writeBlocks(person.doc, [para('Sonraki.')], 'append');
    await person.roundTrip();
    person.close();
    await until(async () => (await ok(memberToken, 'fetch', { id })).content === 'AI yazdı.\nSonraki.', 3000, 'the D1 copy after leaving');
  });

  it('create-pages with content', async () => {
    const r = await ok(memberToken, 'create-pages', {
      parent: { type: 'teamspace', id: genel },
      pages: [{ title: 'İçerikli', content: '- bir\n- iki' }, { title: 'Boş' }],
    });
    expect((await ok(memberToken, 'fetch', { id: r.pages[0].id })).content).toBe('- bir\n- iki');
    expect((await ok(memberToken, 'fetch', { id: r.pages[1].id })).content).toBe('');
    // A child page appears in its parent's body as a subpage block.
    const parent = r.pages[1].id;
    const kids = await ok(memberToken, 'create-pages', { parent: { type: 'page', id: parent }, pages: [{ title: 'Alt 1' }, { title: 'Alt 2', content: 'Alt içerik' }] });
    await until(async () => {
      const c = (await ok(memberToken, 'fetch', { id: parent })).content as string;
      return c.includes(kids.pages[0].id) && c.includes(kids.pages[1].id);
    }, 3000, 'the subpage blocks');
    expect((await ok(memberToken, 'fetch', { id: kids.pages[1].id })).content).toBe('Alt içerik');
    // move-pages moves the subpage block along (F7): out of the old parent's body, into the new one's.
    const other = r.pages[0].id;
    await ok(memberToken, 'move-pages', { ids: [kids.pages[0].id], parent: { type: 'page', id: other } });
    await until(async () => {
      const oldBody = (await ok(memberToken, 'fetch', { id: parent })).content as string;
      const newBody = (await ok(memberToken, 'fetch', { id: other })).content as string;
      return !oldBody.includes(kids.pages[0].id) && newBody.includes(kids.pages[0].id);
    }, 3000, 'the subpage block moving');
    // One body over the limit fails the schema (maxLength is advertised); together the bodies may not pass it either.
    expect((await call(memberToken, 'create-pages', { parent: { type: 'private' }, pages: [{ title: 'Çok', content: 'a'.repeat(200_001) }] })).isError).toBe(true);
    const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM pages').first<number>('n');
    const r2 = await call(memberToken, 'create-pages', { parent: { type: 'private' }, pages: [{ title: 'Yarı', content: 'a'.repeat(100_000) }, { title: 'Yarı 2', content: 'b'.repeat(100_001) }] });
    expect(r2.isError).toBe(true);
    expect(r2.data.error).toMatchObject({ code: 'content_too_large', params: { max: 200_000 } });
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM pages').first<number>('n')).toBe(before);
  });

  /** PAGE_ROOM with every stub method call counted; `failFirst`: the first writeContent rejects with a plain Error. */
  function countingRooms(failFirst = false) {
    const real = (env as unknown as Env).PAGE_ROOM;
    let calls = 0;
    let failed = false;
    const ns = new Proxy(real, {
      get(t, k) {
        if (k === 'get') {
          return (id: DurableObjectId) => {
            const stub = t.get(id);
            return new Proxy(stub, {
              get(st, m) {
                const v = Reflect.get(st, m);
                if (typeof v !== 'function') return v;
                return (...a: unknown[]) => {
                  calls++;
                  if (m === 'writeContent' && failFirst && !failed) {
                    failed = true;
                    return Promise.reject(new Error('boom'));
                  }
                  // An RPC stub's method is itself a stub: `v.apply` would be a remote property, so call it directly.
                  return (v as (...x: unknown[]) => unknown)(...a);
                };
              },
            });
          };
        }
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    return { ns, calls: () => calls };
  }
  const memberMe = (): AuthUser => ({ id: member.id, email: 'member@mcp.test', name: 'Üye', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: `t:${crypto.randomUUID()}`, label: 'Sayım' } });

  it('create-pages with 20 bodies under a page calls the rooms at most 22 times (free plan: 50 subrequests)', async () => {
    const parent = await newPage('Yirmi alt');
    const rooms = countingRooms();
    const pending: Promise<unknown>[] = [];
    const out = await runTool(
      { db: env.DB, me: memberMe(), origin: ORIGIN, env: { ...(env as unknown as Env), PAGE_ROOM: rooms.ns as never }, waitUntil: (p) => void pending.push(p) },
      'create-pages',
      { parent: { type: 'page', id: parent }, pages: Array.from({ length: 20 }, (_, i) => ({ title: `Alt ${i}`, content: `Gövde ${i}` })) },
    );
    await Promise.all(pending);
    expect(out.isError, JSON.stringify(out)).toBe(false);
    console.log('create-pages ×20 with bodies: room calls', rooms.calls());
    expect(rooms.calls()).toBeLessThanOrEqual(22);
    const kids = JSON.parse(out.content[0]!.text).pages as { id: string }[];
    expect((await ok(memberToken, 'fetch', { id: kids[7]!.id })).content).toBe('Gövde 7');
  });

  it('create-pages reports the pages it made whatever a body write fails with', async () => {
    const rooms = countingRooms(true);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runTool(
      { db: env.DB, me: memberMe(), origin: ORIGIN, env: { ...(env as unknown as Env), PAGE_ROOM: rooms.ns as never }, waitUntil: () => {} },
      'create-pages',
      { parent: { type: 'private' }, pages: [{ title: 'Bir', content: 'x' }, { title: 'İki', content: 'y' }] },
    );
    vi.restoreAllMocks();
    expect(out.isError).toBe(true);
    const data = JSON.parse(out.content[0]!.text);
    expect(data.error.code).toBe('unexpected');
    expect(data.pages.map((p: { title: string }) => p.title)).toEqual(['Bir', 'İki']);
  });

  it('a view-level agent gets forbidden', async () => {
    expect(await refused(viewerToken, 'update-page', { id: sharedChild, content: { mode: 'append', markdown: 'x' } })).toBe('forbidden');
    expect((await ok(viewerToken, 'fetch', { id: sharedChild })).content).toBe('');
  });

  it('a locked page refuses content; a bad if_unchanged_since is invalid_request', async () => {
    const id = await newPage('Kilitli içerik');
    await ok(memberToken, 'update-page', { id, locked: true });
    expect(await refused(memberToken, 'update-page', { id, content: { mode: 'append', markdown: 'x' } })).toBe('page_locked');
    await ok(memberToken, 'update-page', { id, locked: false });
    expect(await refused(memberToken, 'update-page', { id, content: { mode: 'append', markdown: 'x' }, if_unchanged_since: 'dün' })).toBe('invalid_request');
  });
});

describe('databases (Plan 4 Task 8)', () => {
  type DbOut = { page: { id: string; url: string; kind: string }; properties: { id: string; name: string; type: string; [k: string]: unknown }[] };
  let projects: DbOut;
  let tasks: DbOut;
  let projectRows: string[] = [];

  const gorevler = () => tasks.page.id;
  const newRows = async (token: string, pages: Record<string, unknown>[]) =>
    (await ok(token, 'create-pages', { parent: { type: 'database', id: gorevler() }, pages })).pages as { id: string; kind: string; title: string }[];

  beforeAll(async () => {
    projects = await ok(memberToken, 'create-database', {
      parent: { type: 'teamspace', id: genel }, title: 'Projeler', properties: [{ name: 'Bütçe', type: 'number', format: 'lira' }],
    });
    projectRows = (await ok(memberToken, 'create-pages', {
      parent: { type: 'database', id: projects.page.id }, pages: [{ title: 'Ana proje', properties: { Bütçe: 100 } }, { title: 'Yan proje', properties: { Bütçe: 40 } }],
    })).pages.map((p: { id: string }) => p.id);
    tasks = await ok(memberToken, 'create-database', {
      parent: { type: 'teamspace', id: genel },
      title: 'Görevler',
      icon: '✅',
      properties: [
        { name: 'Durum', type: 'status', options: [{ name: 'Yapılacak', group: 'to_do' }, { name: 'Sürüyor', color: 'blue', group: 'in_progress' }, { name: 'Bitti', color: 'green', group: 'complete' }] },
        { name: 'Etiketler', type: 'multi_select', options: ['acil', { name: 'sonra', color: 'gray' }] },
        { name: 'Tarih', type: 'date', date_format: 'dmy' },
        { name: 'Sorumlu', type: 'people' },
        { name: 'Puan', type: 'number' },
        { name: 'Telefon', type: 'phone_number' },
        { name: 'No', type: 'unique_id', prefix: 'GOREV' },
        { name: 'Proje', type: 'relation', relation: { database: projects.page.id, two_way: true } },
        { name: 'Toplam bütçe', type: 'rollup', rollup: { relation: 'Proje', property: 'Bütçe', function: 'sum' } },
        { name: 'İki kat', type: 'formula', expression: 'prop("Puan") * 2' },
      ],
    });
  });

  it('create-database with Durum, Etiketler, Tarih, Sorumlu and a two-way relation', async () => {
    expect(tasks.page).toMatchObject({ kind: 'database', url: `${ORIGIN}/p/${tasks.page.id}` });
    const byName = Object.fromEntries(tasks.properties.map((p) => [p.name, p]));
    expect(Object.keys(byName)).toEqual(['Ad', 'Durum', 'Etiketler', 'Tarih', 'Sorumlu', 'Puan', 'Telefon', 'No', 'Proje', 'Toplam bütçe', 'İki kat']);
    expect(byName.Durum).toMatchObject({ type: 'status', options: ['Yapılacak', 'Sürüyor', 'Bitti'], groups: { to_do: ['Yapılacak'], in_progress: ['Sürüyor'], complete: ['Bitti'] } });
    expect(byName.Etiketler).toMatchObject({ type: 'multi_select', options: ['acil', 'sonra'] });
    expect(byName.Proje).toMatchObject({ type: 'relation', relation: { database: projects.page.id, two_way: true, limit: null } });
    expect(byName['Toplam bütçe']).toMatchObject({ type: 'rollup', rollup: { relation: 'Proje', property: 'Bütçe', function: 'sum' } });
    expect(byName['İki kat']).toMatchObject({ type: 'formula', expression: 'prop("Puan") * 2' });
    expect(byName.No).toMatchObject({ type: 'unique_id', prefix: 'GOREV' });
    // The other side of the two-way relation is a property of Projeler.
    const other = await ok(memberToken, 'fetch', { id: projects.page.id });
    expect(other.properties.find((p: { type: string }) => p.type === 'relation')).toMatchObject({ name: 'Görevler', relation: { database: gorevler(), two_way: true } });
    // A parent the caller cannot see is not found.
    expect(await refused(memberToken, 'create-database', { parent: { type: 'page', id: sharedChild }, title: 'Yok' })).toBe('page_not_found');
  });

  it('fetch a database returns properties with types, options and views (phone reads phone_number, stored as phone)', async () => {
    const db = await ok(memberToken, 'fetch', { id: gorevler() });
    expect(db).toMatchObject({ id: gorevler(), kind: 'database', title: 'Görevler', icon: '✅', level: expect.any(String), note: 'rows: use query' });
    const tel = db.properties.find((p: { name: string }) => p.name === 'Telefon');
    expect(tel.type).toBe('phone_number');
    expect(db.properties.find((p: { name: string }) => p.name === 'Tarih')).toMatchObject({ type: 'date', date_format: 'dmy' });
    expect(db.views).toEqual([{ id: expect.any(String), name: '', type: 'table' }]);
    const stored = await env.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(gorevler()).first<{ schema: string }>();
    expect((JSON.parse(stored!.schema) as { properties: { name: string; type: string }[] }).properties.find((p) => p.name === 'Telefon')!.type).toBe('phone');
  });

  it('create-pages under a database with properties: a new select name creates the option, an unknown status is refused', async () => {
    const [r1, r2] = await newRows(memberToken, [
      { title: 'Rapor yaz', properties: { Durum: 'Sürüyor', Etiketler: ['acil', 'yeni etiket'], Puan: 3, Tarih: '2026-12-05', Sorumlu: ['member@mcp.test'], Telefon: '+90 555 000 00 00', Proje: [`${ORIGIN}/p/${projectRows[0]}`] } },
      { title: 'Toplantı', properties: { Puan: 7, Tarih: { start: '2026-12-01T09:30:15+03:00' } } },
    ]);
    expect(r1).toMatchObject({ kind: 'row', title: 'Rapor yaz' });
    const db = await ok(memberToken, 'fetch', { id: gorevler() });
    expect(db.properties.find((p: { name: string }) => p.name === 'Etiketler').options).toEqual(['acil', 'sonra', 'yeni etiket']);
    const row = await ok(memberToken, 'fetch', { id: r1!.id });
    expect(row.properties).toMatchObject({
      Ad: 'Rapor yaz', Durum: 'Sürüyor', Etiketler: ['acil', 'yeni etiket'], Puan: 3, 'İki kat': 6, Sorumlu: ['member@mcp.test'], Telefon: '+90 555 000 00 00',
      Proje: [`${ORIGIN}/p/${projectRows[0]}`], 'Toplam bütçe': 100, Tarih: { start: '2026-12-05', end: null, tz: null },
    });
    // A time with seconds and an offset is an instant: stored in the workspace's zone, which it carries (P5-R75), and read back with it.
    expect((await ok(memberToken, 'fetch', { id: r2!.id })).properties.Tarih).toEqual({ start: '2026-12-01T09:30', end: null, tz: 'Europe/Istanbul' });
    // Z, and an offset with the agent's own zone: the instant in that zone; a value read back is written again unchanged.
    const [z, ny] = await newRows(memberToken, [
      { title: 'Z', properties: { Tarih: '2026-12-01T10:00:00Z' } },
      { title: 'New York', properties: { Tarih: { start: '2026-12-01T10:00:00Z', tz: 'America/New_York' } } },
    ]);
    const zRead = (await ok(memberToken, 'fetch', { id: z!.id })).properties.Tarih;
    expect(zRead).toEqual({ start: '2026-12-01T13:00', end: null, tz: 'Europe/Istanbul' });
    expect((await ok(memberToken, 'fetch', { id: ny!.id })).properties.Tarih).toEqual({ start: '2026-12-01T05:00', end: null, tz: 'America/New_York' });
    const [again] = await newRows(memberToken, [{ title: 'Yine', properties: { Tarih: zRead } }]);
    expect((await ok(memberToken, 'fetch', { id: again!.id })).properties.Tarih).toEqual(zRead);
    // An offset with a zone nobody knows is refused, never stored as a silent UTC time (P5-R79).
    expect(await refused(memberToken, 'create-pages', { parent: { type: 'database', id: gorevler() }, pages: [{ title: 'X', properties: { Tarih: { start: '2026-12-01T10:00:00Z', tz: 'Foo/Bar' } } }] })).toBe('invalid_property_value');
    // A new status name is refused: status options must exist.
    const bad = await call(memberToken, 'create-pages', { parent: { type: 'database', id: gorevler() }, pages: [{ title: 'X', properties: { Durum: 'Belki' } }] });
    expect(bad.isError).toBe(true);
    expect(bad.data.error).toMatchObject({ code: 'invalid_status_option', params: { option: 'Belki' } });
    // An unknown property name, a read-only one, and a database parent that is a plain page.
    expect(await refused(memberToken, 'create-pages', { parent: { type: 'database', id: gorevler() }, pages: [{ title: 'X', properties: { Yok: 1 } }] })).toBe('property_not_found');
    expect(await refused(memberToken, 'create-pages', { parent: { type: 'database', id: gorevler() }, pages: [{ title: 'X', properties: { 'İki kat': 1 } }] })).toBe('property_read_only');
    const plain = (await ok(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'Düz' }] })).pages[0].id;
    expect(await refused(memberToken, 'create-pages', { parent: { type: 'database', id: plain }, pages: [{ title: 'X' }] })).toBe('not_a_database');
    expect(await refused(memberToken, 'create-pages', { parent: { type: 'page', id: plain }, pages: [{ title: 'X', properties: { Puan: 1 } }] })).toBe('not_a_database');
  });

  it('create-pages with parent.type database assigns unique ids; fetch GOREV-2 opens that row', async () => {
    const before = (await env.DB.prepare('SELECT next_unique_id AS n FROM databases WHERE page_id = ?').bind(gorevler()).first<{ n: number }>())!.n;
    const [a, b] = await newRows(memberToken, [{ title: 'Birinci' }, { title: 'İkinci' }]);
    const fa = await ok(memberToken, 'fetch', { id: a!.id });
    const fb = await ok(memberToken, 'fetch', { id: b!.id });
    expect(fa.properties.No).toEqual({ prefix: 'GOREV', number: before });
    expect(fb.properties.No).toEqual({ prefix: 'GOREV', number: before + 1 });
    // The status default comes with the row.
    expect(fa.properties.Durum).toBe('Yapılacak');
    const byRef = await ok(memberToken, 'fetch', { id: `GOREV-${before + 1}` });
    expect(byRef.id).toBe(b!.id);
    expect((await ok(memberToken, 'fetch', { id: `gorev-${before + 1}` })).id).toBe(b!.id);
    expect(await refused(memberToken, 'fetch', { id: 'GOREV-99999' })).toBe('page_not_found');
    // A 32-hex id (Notion's link form) opens the page too.
    expect((await ok(memberToken, 'fetch', { id: `${ORIGIN}/Birinci-${a!.id.replace(/-/g, '')}` })).id).toBe(a!.id);
  });

  it('fetch and query accept collection://<data source id> and a notion.so URL (P7-R14/F7)', async () => {
    const ds = crypto.randomUUID();
    await env.DB.prepare('UPDATE databases SET data_source_id = ? WHERE page_id = ?').bind(ds, gorevler()).run();
    try {
      const hex = ds.replace(/-/g, '');
      for (const id of [`collection://${ds}`, `collection://${hex}`, `https://www.notion.so/ernation/${hex}?v=${hex}`, `collection://${gorevler()}`]) {
        expect((await ok(memberToken, 'fetch', { id })).id, id).toBe(gorevler());
        expect((await ok(memberToken, 'query', { database: id, page_size: 1 })).rows, id).toHaveLength(1);
      }
      // The notion.so link of the database id itself.
      expect((await ok(memberToken, 'fetch', { id: `https://www.notion.so/Gorevler-${gorevler().replace(/-/g, '')}` })).id).toBe(gorevler());
      // A data source the caller cannot see is not found, as an unknown one.
      expect(await refused(memberToken, 'fetch', { id: `collection://${crypto.randomUUID()}` })).toBe('page_not_found');
    } finally {
      await env.DB.prepare('UPDATE databases SET data_source_id = NULL WHERE page_id = ?').bind(gorevler()).run();
    }
  });

  it('a direct id that misses as a page resolves as a data source id', async () => {
    const ds = crypto.randomUUID();
    await env.DB.prepare('UPDATE databases SET data_source_id = ? WHERE page_id = ?').bind(ds, gorevler()).run();
    try {
      expect((await ok(memberToken, 'fetch', { id: ds })).id).toBe(gorevler());
      expect((await ok(memberToken, 'query', { database: ds.replace(/-/g, ''), page_size: 1 })).rows).toHaveLength(1);
      // A data source id of a database the caller cannot see is not found, as an unknown id.
      const made = await send('POST', '/api/databases', owner, { parent: { kind: 'private', id: owner.id }, title: 'Sahibin tablosu' });
      expect(made.status).toBe(201);
      const secret = ((await made.json()) as { page: { id: string } }).page.id;
      const hiddenDs = crypto.randomUUID();
      await env.DB.prepare('UPDATE databases SET data_source_id = ? WHERE page_id = ?').bind(hiddenDs, secret).run();
      expect(await refused(memberToken, 'fetch', { id: hiddenDs })).toBe('page_not_found');
      expect(await refused(memberToken, 'query', { database: `collection://${hiddenDs}` })).toBe('page_not_found');
      expect((await ok(ownerToken, 'fetch', { id: hiddenDs })).id).toBe(secret);
    } finally {
      await env.DB.prepare('UPDATE databases SET data_source_id = NULL WHERE page_id = ?').bind(gorevler()).run();
    }
  });

  it('fetch a row returns properties by name, the body, edited_at and properties_edited_at', async () => {
    const [r] = await newRows(memberToken, [{ title: 'Gövdeli satır', content: '# Not\nSatır gövdesi', properties: { Puan: 5 } }]);
    const row = await ok(memberToken, 'fetch', { id: r!.id });
    expect(row).toMatchObject({ id: r!.id, kind: 'row', title: 'Gövdeli satır', content: '# Not\nSatır gövdesi', database: { id: gorevler(), title: 'Görevler' } });
    expect(row.properties).toMatchObject({ Ad: 'Gövdeli satır', Puan: 5, 'İki kat': 10 });
    expect(new Date(row.edited_at).toISOString()).toBe(row.edited_at);
    expect(new Date(row.properties_edited_at).toISOString()).toBe(row.properties_edited_at);
    expect(row.breadcrumb.map((c: { id: string }) => c.id)).toEqual([gorevler()]);
  });

  it('a prefix with hyphens (TCH-TST, P7-R78): rows read TCH-TST-n, and fetch, relation values and filters resolve TCH-TST-12', async () => {
    const bugs = await ok(memberToken, 'create-database', {
      parent: { type: 'teamspace', id: genel }, title: 'Hatalar', properties: [{ name: 'Kod', type: 'unique_id', prefix: 'TCH-TST' }],
    });
    expect(bugs.properties.find((p: { name: string }) => p.name === 'Kod')).toMatchObject({ type: 'unique_id', prefix: 'TCH-TST' });
    await ok(memberToken, 'update-database', { id: bugs.page.id, changes: [{ add: { name: 'Bağlı', type: 'relation', relation: { database: bugs.page.id } } }] });
    const made = (await ok(memberToken, 'create-pages', {
      parent: { type: 'database', id: bugs.page.id }, pages: Array.from({ length: 12 }, (_, i) => ({ title: `Hata ${i + 1}` })),
    })).pages as { id: string; unique_id: string }[];
    expect(made.map((r) => r.unique_id)).toEqual(Array.from({ length: 12 }, (_, i) => `TCH-TST-${i + 1}`));
    expect((await ok(memberToken, 'fetch', { id: 'TCH-TST-12' })).id).toBe(made[11]!.id);
    expect((await ok(memberToken, 'fetch', { id: 'tch-tst-012' })).id).toBe(made[11]!.id);
    expect((await ok(memberToken, 'fetch', { id: made[0]!.id })).properties.Kod).toEqual({ prefix: 'TCH-TST', number: 1 });
    expect(await refused(memberToken, 'fetch', { id: 'TCH-TST-99' })).toBe('page_not_found');
    // A relation value and a filter value by address.
    await ok(memberToken, 'update-page', { id: made[0]!.id, properties: { Bağlı: ['TCH-TST-12', 'TCH-TST-2'] } });
    expect(sortedIds((await ok(memberToken, 'fetch', { id: made[0]!.id })).properties.Bağlı)).toEqual(sortedIds([made[11]!.id, made[1]!.id]));
    const q = await ok(memberToken, 'query', { database: bugs.page.id, filter: { property: 'Bağlı', condition: 'contains', value: 'TCH-TST-12' } });
    expect(q.rows.map((r: { id: string; unique_id: string }) => [r.id, r.unique_id])).toEqual([[made[0]!.id, 'TCH-TST-1']]);
    const res = await send('GET', '/api/resolve/TCH-TST-12', member);
    expect(await res.json()).toEqual({ id: made[11]!.id });
    // A date is never a row address (P7-R92): a prefix starts with a letter.
    expect(addressOf('2026-11-19')).toBeNull();
    expect((await send('GET', '/api/resolve/2026-11-19', member)).status).toBe(404);
    const dated = await ok(memberToken, 'query', { database: bugs.page.id, filter: { property: 'Bağlı', condition: 'contains', value: '2026-11-19' } });
    expect(dated.rows).toEqual([]);
  });

  it('a self relation with a separate partner (P7-R78): update-database makes the pair, fetch names each side\'s partner, values mirror', async () => {
    const mech = await ok(memberToken, 'create-database', { parent: { type: 'teamspace', id: genel }, title: 'Mekanikler' });
    const made = await ok(memberToken, 'update-database', {
      id: mech.page.id,
      changes: [
        { add: { name: 'Bağımlı Olduğu', type: 'relation', relation: { database: mech.page.id, two_way: true, partner: 'Bunu Bekleyen' } } },
        { add: { name: 'İlgili', type: 'relation', relation: { database: mech.page.id, two_way: true } } },
      ],
    });
    const rel = (name: string) => made.properties.find((p: { name: string }) => p.name === name)?.relation;
    expect(rel('Bağımlı Olduğu')).toEqual({ database: mech.page.id, two_way: true, limit: null, partner: 'Bunu Bekleyen' });
    expect(rel('Bunu Bekleyen')).toEqual({ database: mech.page.id, two_way: true, limit: null, partner: 'Bağımlı Olduğu' });
    expect(rel('İlgili')).toEqual({ database: mech.page.id, two_way: true, limit: null, partner: 'İlgili' });
    const [m001, m027] = (await ok(memberToken, 'create-pages', { parent: { type: 'database', id: mech.page.id }, pages: [{ title: '001' }, { title: '027' }] })).pages as { id: string }[];
    await ok(memberToken, 'update-page', { id: m027!.id, properties: { 'Bağımlı Olduğu': [m001!.id] } });
    const f001 = await ok(memberToken, 'fetch', { id: m001!.id });
    expect(sortedIds(f001.properties['Bağımlı Olduğu'])).toEqual([]);
    expect(sortedIds(f001.properties['Bunu Bekleyen'])).toEqual([m027!.id]);
  });

  it('query with a filter by property name and a sort returns properties by name, page_size 2 and next_cursor', async () => {
    const q = await ok(memberToken, 'query', {
      database: gorevler(), filter: { property: 'Puan', condition: 'greater_than', value: 0 }, sorts: [{ property: 'Puan', direction: 'descending' }], page_size: 2,
    });
    expect(q.total).toBeGreaterThanOrEqual(3);
    expect(q.rows).toHaveLength(2);
    expect(q.rows[0]).toMatchObject({ title: 'Toplantı', url: `${ORIGIN}/p/${q.rows[0].id}`, properties: { Puan: 7 } });
    expect(q.rows[1].properties.Puan).toBe(5);
    expect(typeof q.next_cursor).toBe('string');
    const next = await ok(memberToken, 'query', {
      database: gorevler(), filter: { property: 'Puan', condition: 'greater_than', value: 0 }, sorts: [{ property: 'Puan', direction: 'descending' }], page_size: 2, cursor: q.next_cursor,
    });
    expect(next.rows[0].properties.Puan).toBe(3);
    // Option names, people emails and the projection by name.
    const s = await ok(memberToken, 'query', { database: gorevler(), filter: { property: 'Durum', condition: 'equals', value: 'Sürüyor' }, properties: ['Puan'] });
    expect(s.rows.map((r: { title: string }) => r.title)).toEqual(['Rapor yaz']);
    expect(Object.keys(s.rows[0].properties)).toEqual(['Puan']);
    const e = await ok(memberToken, 'query', { database: gorevler(), filter: { property: 'Sorumlu', condition: 'contains', value: 'member@mcp.test' } });
    expect(e.rows.map((r: { title: string }) => r.title)).toEqual(['Rapor yaz']);
    // A view by name (the default view has no name: by id).
    const view = (await ok(memberToken, 'fetch', { id: gorevler() })).views[0].id;
    expect((await ok(memberToken, 'query', { database: gorevler(), view, page_size: 1 })).rows).toHaveLength(1);
    expect(await refused(memberToken, 'query', { database: gorevler(), view: 'Böyle bir görünüm yok' })).toBe('invalid_request');
  });

  it('query by an unknown property name → invalid_filter naming it; an unknown option name too', async () => {
    const r = await call(memberToken, 'query', { database: gorevler(), filter: { property: 'Öncelik', condition: 'equals', value: 'x' } });
    expect(r.isError).toBe(true);
    expect(r.data.error).toMatchObject({ code: 'invalid_filter', params: { property: 'Öncelik' } });
    const o = await call(memberToken, 'query', { database: gorevler(), filter: { property: 'Durum', condition: 'equals', value: 'Belki' } });
    expect(o.data.error).toMatchObject({ code: 'invalid_filter', params: { property: 'Durum' } });
    expect(await refused(memberToken, 'query', { database: gorevler(), sorts: [{ property: 'Yok', direction: 'ascending' }] })).toBe('invalid_sort');
    expect(await refused(memberToken, 'query', { database: projectRows[0] })).toBe('not_a_database');
  });

  it('query mode sql with data_sources and no database returns columns and rows', async () => {
    const t = `"collection://${gorevler()}"`;
    const out = await ok(memberToken, 'query', { mode: 'sql', data_sources: [`collection://${gorevler()}`], query: `SELECT count(*) AS n FROM ${t} WHERE "Durum" = ?`, params: ['Sürüyor'] });
    expect(out).toEqual({ columns: ['n'], rows: [[1]], has_more: false });
    // mode may be left out with data_sources; a database id works as a data source too; a join by relation URL.
    const p = `"collection://${projects.page.id}"`;
    const joined = await ok(memberToken, 'query', {
      data_sources: [gorevler(), `collection://${projects.page.id}`],
      query: `SELECT g."Ad", p."Ad" AS proje, g."Toplam bütçe", g."No", g."date:Tarih:start" FROM ${t} g, json_each(g."Proje") j JOIN ${p} p ON p.url = j.value ORDER BY g."Ad" LIMIT 1`,
    });
    expect(joined.columns).toEqual(['Ad', 'proje', 'Toplam bütçe', 'No', 'date:Tarih:start']);
    expect(joined.rows).toHaveLength(1);
    // Errors keep their codes.
    expect(await refused(memberToken, 'query', { mode: 'sql', data_sources: [gorevler()], query: `DELETE FROM ${t}` })).toBe('sql_read_only');
    expect(await refused(memberToken, 'query', { mode: 'sql', data_sources: [gorevler()], query: 'SELECT * FROM yok' })).toBe('sql_invalid');
    expect(await refused(memberToken, 'query', { mode: 'sql', data_sources: Array.from({ length: 11 }, () => gorevler()), query: 'SELECT 1' })).toBe('sql_too_many_tables');
    expect(await refused(memberToken, 'query', { mode: 'sql', data_sources: [projectRows[0]!], query: 'SELECT 1' })).toBe('not_a_database');
    expect(await refused(memberToken, 'query', { mode: 'sql', data_sources: [`collection://${crypto.randomUUID()}`], query: 'SELECT 1' })).toBe('page_not_found');
    // A database the caller cannot see is not found, like an unknown one.
    const made = await send('POST', '/api/databases', owner, { parent: { kind: 'private', id: owner.id }, title: 'Sahibin SQL tablosu' });
    const secret = ((await made.json()) as { page: { id: string } }).page.id;
    expect(await refused(memberToken, 'query', { mode: 'sql', data_sources: [gorevler(), secret], query: 'SELECT 1' })).toBe('page_not_found');
    expect((await ok(ownerToken, 'query', { mode: 'sql', data_sources: [secret], query: `SELECT count(*) FROM "collection://${secret}"` })).rows).toEqual([[0]]);
    // A data source id that differs from the database id names the table (Plan 8's import keeps them).
    const ds = crypto.randomUUID();
    await env.DB.prepare('UPDATE databases SET data_source_id = ? WHERE page_id = ?').bind(ds, gorevler()).run();
    try {
      const byDs = await ok(memberToken, 'query', { mode: 'sql', data_sources: [`collection://${ds}`], query: `SELECT count(*) > 0 FROM "collection://${ds}"` });
      expect(byDs.rows).toEqual([[1]]);
    } finally {
      await env.DB.prepare('UPDATE databases SET data_source_id = NULL WHERE page_id = ?').bind(gorevler()).run();
    }
  });

  it('query with both database and data_sources, or neither, → invalid input', async () => {
    for (const args of [
      { database: gorevler(), data_sources: [gorevler()], query: 'SELECT 1' },
      {},
      { mode: 'sql', database: gorevler(), query: 'SELECT 1' },
      { mode: 'rows', data_sources: [gorevler()], query: 'SELECT 1' },
      { mode: 'sql', data_sources: [gorevler()] },
      { mode: 'sql', data_sources: [gorevler()], query: 'x'.repeat(20_001) },
      { mode: 'sql', data_sources: [gorevler()], query: 'SELECT ?', params: [{ a: 1 }] },
    ]) {
      const r = await call(memberToken, 'query', args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.data?.error?.code, JSON.stringify(args)).toBeUndefined();
    }
  });

  it('mode rows still answers like Plan 4', async () => {
    const plain = await ok(memberToken, 'query', { database: gorevler(), page_size: 1 });
    const rows = await ok(memberToken, 'query', { mode: 'rows', database: gorevler(), page_size: 1 });
    expect(rows).toEqual(plain);
    expect(rows).toMatchObject({ total: expect.any(Number), rows: [expect.objectContaining({ id: expect.any(String), url: expect.any(String), properties: expect.any(Object) })] });
  });

  it('query by name sends by_name to the DO; the Worker does not parse the schema', async () => {
    const seen: unknown[] = [];
    const answer = JSON.stringify({ version: 3, total: 1, rows: [{ id: 'r', url: 'u', title: 'T', level: 'edit', properties: { Durum: 'Sürüyor' }, properties_edited_at: null }], next_cursor: null });
    const stub = { query: async (_by: unknown, _db: string, input: unknown) => (seen.push(input), { ok: true, value: answer }) };
    const sqls: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, k) {
        if (k === 'prepare') return (q: string) => (sqls.push(q), target.prepare(q));
        const v = Reflect.get(target, k);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const me: AuthUser = { id: member.id, email: 'member@mcp.test', name: 'Üye', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: `t:${crypto.randomUUID()}`, label: 'Stub' } };
    const filter = { and: [{ property: 'Durum', condition: 'equals', value: 'Sürüyor' }, { property: 'Etiketler', condition: 'contains', value: 'acil' }] };
    const out = await runTool(
      { db, me, origin: ORIGIN, env: { ...(env as unknown as Env), DB: db, WORKSPACE: { idFromName: () => 'w', get: () => stub } as never }, waitUntil: () => {} },
      'query',
      { database: gorevler(), filter, sorts: [{ property: 'Puan', direction: 'ascending' }], group_by: { property: 'Durum' }, properties: ['Durum'] },
    );
    expect(out.isError, JSON.stringify(out)).toBe(false);
    expect(seen).toEqual([
      expect.objectContaining({ filter, sorts: [{ property: 'Puan', direction: 'ascending' }], group_by: { property: 'Durum' }, properties: ['Durum'], by_name: true, format: 'agent', origin: ORIGIN }),
    ]);
    expect(JSON.parse(out.content[0]!.text)).toMatchObject({ total: 1, rows: [{ title: 'T', properties: { Durum: 'Sürüyor' } }], next_cursor: null });
    // The Worker read the access only: no schema left D1 for it.
    expect(sqls.some((q) => /schema/.test(q))).toBe(false);
  });

  it('update-database renames, adds an option and changes a type', async () => {
    const out = await ok(memberToken, 'update-database', {
      id: gorevler(),
      changes: [
        { rename: { property: 'Telefon', name: 'Telefon no' } },
        { add_options: { property: 'Etiketler', options: [{ name: 'beklemede', color: 'yellow' }] } },
        { change_type: { property: 'Puan', type: 'select' } },
        { add: { name: 'Notlar', type: 'rich_text' } },
        { add: { name: 'Proje bütçesi', type: 'rollup', rollup: { relation: 'Proje', property: 'Bütçe', function: 'max' } } },
      ],
    });
    const byName = Object.fromEntries((out.properties as { name: string }[]).map((p) => [p.name, p]));
    expect(byName['Telefon no']).toMatchObject({ type: 'phone_number' });
    expect(byName.Telefon).toBeUndefined();
    expect(byName.Etiketler).toMatchObject({ options: ['acil', 'sonra', 'yeni etiket', 'beklemede'] });
    expect(byName.Puan).toMatchObject({ type: 'select', options: expect.arrayContaining(['3', '5', '7']) });
    expect(byName.Notlar).toMatchObject({ type: 'rich_text' });
    expect(byName['Proje bütçesi']).toMatchObject({ type: 'rollup', rollup: { relation: 'Proje', property: 'Bütçe', function: 'max' } });
    // The values follow: a converted number reads as its option name.
    const q = await ok(memberToken, 'query', { database: gorevler(), filter: { property: 'Puan', condition: 'equals', value: '7' } });
    expect(q.rows.map((r: { title: string }) => r.title)).toEqual(['Toplantı']);
    // Both phone names are accepted; the title is changed with the schema.
    const t = await ok(memberToken, 'update-database', { id: gorevler(), title: 'İşler', changes: [{ change_type: { property: 'Telefon no', type: 'phone' } }, { delete: 'Notlar' }] });
    expect(t.page.title).toBe('İşler');
    expect(t.properties.map((p: { name: string }) => p.name)).not.toContain('Notlar');
    expect(await refused(memberToken, 'update-database', { id: gorevler(), changes: [{ rename: { property: 'Yok', name: 'x' } }] })).toBe('property_not_found');
  });

  it('update-database change_type passes relation.two_way: into a two-way relation, then back to one-way (Task 9b)', async () => {
    const hedef = await ok(memberToken, 'create-database', { parent: { type: 'teamspace', id: genel }, title: 'Hedefler' });
    const notlar = await ok(memberToken, 'create-database', { parent: { type: 'teamspace', id: genel }, title: 'Not defteri', properties: [{ name: 'Bağ', type: 'rich_text' }] });
    const on = await ok(memberToken, 'update-database', {
      id: notlar.page.id,
      changes: [{ change_type: { property: 'Bağ', type: 'relation', relation: { database: hedef.page.id, two_way: true } } }],
    });
    expect(on.properties.find((p: { name: string }) => p.name === 'Bağ')).toMatchObject({ type: 'relation', relation: { database: hedef.page.id, two_way: true } });
    const other = await ok(memberToken, 'fetch', { id: hedef.page.id });
    expect(other.properties.find((p: { type: string }) => p.type === 'relation')).toMatchObject({ name: 'Not defteri', relation: { database: notlar.page.id, two_way: true } });
    // false on the same relation removes the other side (and its values), as switching off does.
    const off = await ok(memberToken, 'update-database', {
      id: notlar.page.id,
      changes: [{ change_type: { property: 'Bağ', type: 'relation', relation: { database: hedef.page.id, two_way: false } } }],
    });
    expect(off.properties.find((p: { name: string }) => p.name === 'Bağ')).toMatchObject({ relation: { two_way: false } });
    expect((await ok(memberToken, 'fetch', { id: hedef.page.id })).properties.map((p: { type: string }) => p.type)).toEqual(['title']);
    // Only a relation is two-way.
    expect(await refused(memberToken, 'update-database', { id: notlar.page.id, changes: [{ change_type: { property: 'Bağ', type: 'number', relation: { database: hedef.page.id, two_way: true } } }] })).toBe('invalid_request');
  });

  it('update-page properties with a stale properties_if_unchanged_since → page_conflict with current_properties and properties_edited_at', async () => {
    const [r] = await newRows(memberToken, [{ title: 'Çakışma', properties: { Etiketler: ['acil'] } }]);
    const first = await ok(memberToken, 'fetch', { id: r!.id });
    await new Promise((res) => setTimeout(res, 5));
    const w = await ok(memberToken, 'update-page', { id: r!.id, properties: { Etiketler: ['sonra'] }, properties_if_unchanged_since: first.properties_edited_at });
    expect(w.properties.Etiketler).toEqual(['sonra']);
    expect(Date.parse(w.properties_edited_at)).toBeGreaterThan(Date.parse(first.properties_edited_at));
    const stale = await call(memberToken, 'update-page', { id: r!.id, properties: { Etiketler: ['acil'] }, properties_if_unchanged_since: first.properties_edited_at });
    expect(stale.isError).toBe(true);
    expect(stale.data.error.code).toBe('page_conflict');
    expect(stale.data.current_properties).toMatchObject({ Ad: 'Çakışma', Etiketler: ['sonra'] });
    expect(stale.data.properties_edited_at).toBe(w.properties_edited_at);
    expect(stale.data).not.toHaveProperty('current_markdown');
    expect(await refused(memberToken, 'update-page', { id: r!.id, properties: { Etiketler: ['acil'] }, properties_if_unchanged_since: 'dün' })).toBe('invalid_request');
  });

  it('update-page with a body-time if_unchanged_since and fresh properties_if_unchanged_since writes both (no false conflict)', async () => {
    const [r] = await newRows(memberToken, [{ title: 'İki saat', content: 'ilk gövde' }]);
    const body = await ok(memberToken, 'fetch', { id: r!.id });
    await new Promise((res) => setTimeout(res, 5));
    // The values move after the body: their clock is newer than the body's.
    const v = await ok(memberToken, 'update-page', { id: r!.id, properties: { Puan: '3' } });
    expect(Date.parse(v.properties_edited_at)).toBeGreaterThan(Date.parse(body.edited_at));
    const both = await ok(memberToken, 'update-page', {
      id: r!.id, properties: { Puan: '5' }, properties_if_unchanged_since: v.properties_edited_at, content: { mode: 'replace', markdown: 'yeni gövde' }, if_unchanged_since: body.edited_at,
    });
    expect(both.properties.Puan).toBe('5');
    expect(typeof both.edited_at).toBe('string');
    expect((await ok(memberToken, 'fetch', { id: r!.id })).content).toBe('yeni gövde');
  });

  it('update-page with properties and a stale content check writes the properties and returns PartialError naming them', async () => {
    const [r] = await newRows(memberToken, [{ title: 'Yarım', content: 'eski' }]);
    const old = await ok(memberToken, 'fetch', { id: r!.id });
    await new Promise((res) => setTimeout(res, 5));
    await ok(memberToken, 'update-page', { id: r!.id, content: { mode: 'replace', markdown: 'araya giren' }, if_unchanged_since: old.edited_at });
    const res = await call(memberToken, 'update-page', {
      id: r!.id, properties: { Etiketler: ['acil'] }, content: { mode: 'replace', markdown: 'benim' }, if_unchanged_since: old.edited_at,
    });
    expect(res.isError).toBe(true);
    expect(res.data.error.code).toBe('page_conflict');
    expect(res.data.properties).toBe('written');
    expect(res.data.current_markdown).toBe('araya giren');
    expect((await ok(memberToken, 'fetch', { id: r!.id })).properties.Etiketler).toEqual(['acil']);
  });

  it('a view-level agent cannot write properties (forbidden); an invisible database → page_not_found', async () => {
    // A database in the owner's private section, shared with the viewer to view.
    const mine = await ok(ownerToken, 'create-database', { parent: { type: 'private' }, title: 'Özel tablo', properties: [{ name: 'Not', type: 'rich_text' }, { name: 'No', type: 'unique_id', prefix: 'OZEL' }] });
    const [own] = (await ok(ownerToken, 'create-pages', { parent: { type: 'database', id: mine.page.id }, pages: [{ title: 'Gizli satır', properties: { Not: '**kalın**' } }] })).pages;
    expect((await send('PUT', `/api/pages/${mine.page.id}/share`, owner, { principal: `u:${viewer.id}`, level: 'view' })).status).toBe(200);
    // The viewer reads it, and cannot write values, rows or the schema.
    expect((await ok(viewerToken, 'fetch', { id: own.id })).properties).toMatchObject({ Ad: 'Gizli satır', Not: '**kalın**', No: { prefix: 'OZEL', number: 1 } });
    expect((await ok(viewerToken, 'query', { database: mine.page.id })).rows.map((r: { id: string }) => r.id)).toEqual([own.id]);
    expect(await refused(viewerToken, 'update-page', { id: own.id, properties: { Not: 'x' } })).toBe('forbidden');
    expect(await refused(viewerToken, 'create-pages', { parent: { type: 'database', id: mine.page.id }, pages: [{ title: 'X' }] })).toBe('forbidden');
    expect(await refused(viewerToken, 'update-database', { id: mine.page.id, changes: [{ delete: 'Not' }] })).toBe('forbidden');
    // Everyone else: not found, by id or by its row ID.
    expect(await refused(memberToken, 'fetch', { id: mine.page.id })).toBe('page_not_found');
    expect(await refused(memberToken, 'fetch', { id: 'OZEL-1' })).toBe('page_not_found');
    expect(await refused(memberToken, 'query', { database: mine.page.id })).toBe('page_not_found');
    expect(await refused(memberToken, 'create-pages', { parent: { type: 'database', id: mine.page.id }, pages: [{ title: 'X' }] })).toBe('page_not_found');
    expect(await refused(memberToken, 'update-database', { id: mine.page.id, changes: [{ add: { name: 'A', type: 'checkbox' } }] })).toBe('page_not_found');
    expect(await refused(memberToken, 'update-page', { id: own.id, properties: { Ad: 'x' } })).toBe('page_not_found');
  });

  it('a relation to a row the reader cannot see shows a hidden count, never its id; trash and restore of a row need edit_content', async () => {
    const [g] = await newRows(memberToken, [{ title: 'Gizli bağ', properties: { Proje: [projectRows[0]] } }]);
    // The owner adds the second project, which only the owner may see.
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(projectRows[1]),
      env.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${projectRows[1]}`, `u:${owner.id}`, 'full'),
    ]);
    await ok(ownerToken, 'update-page', { id: g!.id, properties: { Proje: [projectRows[0], projectRows[1]] } });
    const row = await call(memberToken, 'fetch', { id: g!.id });
    expect(row.isError, row.text).toBe(false);
    expect(row.data.properties.Proje).toEqual([`${ORIGIN}/p/${projectRows[0]}`]);
    expect(row.data.hidden_pages).toEqual({ Proje: 1 });
    expect(row.data.properties['Toplam bütçe']).toEqual({ error: 'restricted' });
    expect(row.text).not.toContain(projectRows[1]!);
    const q = await call(memberToken, 'query', { database: gorevler(), filter: { property: 'Ad', condition: 'equals', value: 'Gizli bağ' } });
    expect(q.data.rows[0].hidden_pages).toEqual({ Proje: 1 });
    expect(q.text).not.toContain(projectRows[1]!);
    // Writing the visible list back keeps the hidden project (the writer never saw it).
    await ok(memberToken, 'update-page', { id: g!.id, properties: { Proje: row.data.properties.Proje } });
    expect((await ok(ownerToken, 'fetch', { id: g!.id })).properties.Proje).toHaveLength(2);
    // A row: edit_content trashes and restores it; locked, it needs full.
    expect(await ok(memberToken, 'trash-page', { id: g!.id })).toEqual({ ok: true });
    expect(await ok(memberToken, 'restore-page', { id: g!.id })).toEqual({ ok: true });
    await env.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(g!.id).run();
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(g!.id),
      env.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${g!.id}`, `u:${member.id}`, 'edit_content'),
    ]);
    expect(await refused(memberToken, 'trash-page', { id: g!.id })).toBe('page_locked');
  });

  // --- fix round 1 (P4-R64) ---------------------------------------------------------------------

  it('emails resolve only among the people the caller may list: a hidden email and an unknown one answer alike (I1, M10)', async () => {
    const guest = await newUser(owner, 'misafir@mcp.test', 'guest');
    const guestToken = await mintToken(guest);
    await newUser(owner, 'gizli@mcp.test', 'member');
    const kapali = await newUser(owner, 'kapali@mcp.test', 'member');
    expect((await send('PATCH', `/api/users/${kapali.id}`, owner, { disabled: true })).status).toBe(200);
    // A real pending account: a users row with status 'pending' (migration 0009); an invite alone makes no row.
    const bekleyen = await newUser(owner, 'bekleyen@mcp.test', 'member');
    await env.DB.prepare(`UPDATE users SET status = 'pending' WHERE id = ?`).bind(bekleyen.id).run();
    expect((await send('PUT', `/api/pages/${gorevler()}/share`, owner, { principal: `u:${guest.id}`, level: 'edit_content' })).status).toBe(200);
    const [r] = await newRows(memberToken, [{ title: 'E-posta yoklaması' }]);
    const probe = async (token: string, email: string) => {
      const f = await call(token, 'query', { database: gorevler(), filter: { property: 'Sorumlu', condition: 'contains', value: email } });
      const w = await call(token, 'update-page', { id: r!.id, properties: { Sorumlu: [email] } });
      return { filter: f.text, write: w.text };
    };
    // A guest: an existing member it cannot list, an unknown address, a disabled and a pending account.
    const hidden = await probe(guestToken, 'gizli@mcp.test');
    expect(JSON.parse(hidden.filter).error).toMatchObject({ code: 'invalid_filter', params: { property: 'Sorumlu' } });
    expect(JSON.parse(hidden.write).error).toMatchObject({ code: 'invalid_property_value', params: { property: 'Sorumlu' } });
    expect(await probe(guestToken, 'yok@mcp.test')).toEqual(hidden);
    // A member lists every active account, never a disabled or pending one.
    const unknown = await probe(memberToken, 'yok@mcp.test');
    expect(await probe(memberToken, 'kapali@mcp.test')).toEqual(unknown);
    expect(await probe(memberToken, 'bekleyen@mcp.test')).toEqual(unknown);
    expect(JSON.parse(unknown.filter).error.code).toBe('invalid_filter');
    // The guest names itself; a member names an account created a moment ago, which reads back as its email.
    expect((await ok(guestToken, 'update-page', { id: r!.id, properties: { Sorumlu: ['misafir@mcp.test'] } })).properties.Sorumlu).toEqual(['misafir@mcp.test']);
    await newUser(owner, 'taze@mcp.test', 'member');
    expect((await ok(memberToken, 'update-page', { id: r!.id, properties: { Sorumlu: ['TAZE@mcp.test'] } })).properties.Sorumlu).toEqual(['taze@mcp.test']);
    const q = await ok(memberToken, 'query', { database: gorevler(), filter: { property: 'Sorumlu', condition: 'contains', value: 'taze@mcp.test' } });
    expect(q.rows.map((x: { id: string }) => x.id)).toEqual([r!.id]);
    // The guest sees Görevler but not Projeler: the relation does not name that database (M1).
    const asGuest = await call(guestToken, 'fetch', { id: gorevler() });
    expect(asGuest.data.properties.find((p: { name: string }) => p.name === 'Proje').relation).toEqual({ database: null, two_way: true, limit: null });
    expect(asGuest.text).not.toContain(projects.page.id);
    expect((await ok(memberToken, 'fetch', { id: gorevler() })).properties.find((p: { name: string }) => p.name === 'Proje').relation.database).toBe(projects.page.id);
  });

  it('people follow one rule: emails only of listable people, ids kept on write-back, filters by any id (P4-R65)', async () => {
    const guest = await newUser(owner, 'misafir2@mcp.test', 'guest');
    const guestToken = await mintToken(guest);
    const hiddenInCell = await newUser(owner, 'hucrede@mcp.test', 'member');
    const hiddenElsewhere = await newUser(owner, 'baska@mcp.test', 'member');
    const leaving = await newUser(owner, 'ayrilan@mcp.test', 'member');
    expect((await send('PUT', `/api/pages/${gorevler()}/share`, owner, { principal: `u:${guest.id}`, level: 'edit_content' })).status).toBe(200);
    const [r] = await newRows(memberToken, [{ title: 'Kişi kuralı', properties: { Sorumlu: ['hucrede@mcp.test'] } }]);

    // Read: the guest cannot list that member: `{id, name}`, never the email.
    const seen = await call(guestToken, 'fetch', { id: r!.id });
    expect(seen.data.properties.Sorumlu).toEqual([{ id: hiddenInCell.id, name: expect.any(String) }]);
    // (Test accounts are named "Kişi <email>": the email as a value is what must not appear.)
    expect(seen.text).not.toContain('"hucrede@mcp.test"');
    const grouped = await call(guestToken, 'query', { database: gorevler(), filter: { property: 'Ad', condition: 'equals', value: 'Kişi kuralı' }, group_by: { property: 'Sorumlu' } });
    expect(grouped.data.groups[0].key).toBe(hiddenInCell.id);
    expect(grouped.text).not.toContain('"hucrede@mcp.test"');

    // Write-back: the person already in the cell stays (as read), the guest adds itself.
    const back = await ok(guestToken, 'update-page', { id: r!.id, properties: { Sorumlu: [...seen.data.properties.Sorumlu, 'misafir2@mcp.test'] } });
    expect(back.properties.Sorumlu).toEqual([{ id: hiddenInCell.id, name: expect.any(String) }, 'misafir2@mcp.test']);
    expect((await ok(memberToken, 'fetch', { id: r!.id })).properties.Sorumlu).toEqual(['hucrede@mcp.test', 'misafir2@mcp.test']);

    // A new id the guest cannot list is refused exactly as an unknown id (N1): no email comes back.
    const hiddenId = await call(guestToken, 'update-page', { id: r!.id, properties: { Sorumlu: [hiddenElsewhere.id] } });
    const unknownId = await call(guestToken, 'update-page', { id: r!.id, properties: { Sorumlu: [crypto.randomUUID()] } });
    expect(hiddenId.isError).toBe(true);
    expect(hiddenId.text).toBe(unknownId.text);
    expect(hiddenId.text).not.toContain('baska@mcp.test');
    expect(seen.data.properties.Sorumlu[0].name).toBe('Kişi hucrede@mcp.test');
    const newRow = await call(guestToken, 'create-pages', { parent: { type: 'database', id: gorevler() }, pages: [{ title: 'x', properties: { Sorumlu: [hiddenElsewhere.id] } }] });
    expect(newRow.text).toBe((await call(guestToken, 'create-pages', { parent: { type: 'database', id: gorevler() }, pages: [{ title: 'x', properties: { Sorumlu: [crypto.randomUUID()] } }] })).text);

    // Filters: any well-formed id is accepted; the id shown to the guest finds the row, an unknown one nothing.
    const byId = await ok(guestToken, 'query', { database: gorevler(), filter: { property: 'Sorumlu', condition: 'contains', value: hiddenInCell.id } });
    expect(byId.rows.map((x: { id: string }) => x.id)).toEqual([r!.id]);
    expect((await ok(guestToken, 'query', { database: gorevler(), filter: { property: 'Sorumlu', condition: 'contains', value: crypto.randomUUID() } })).rows).toEqual([]);
    expect((await ok(guestToken, 'query', { database: gorevler(), filter: { property: 'Sorumlu', condition: 'contains', value: hiddenElsewhere.id } })).rows).toEqual([]);

    // A member's row with an assignee who is then disabled: shown as {id, name}, kept on write-back.
    await ok(memberToken, 'update-page', { id: r!.id, properties: { Sorumlu: ['ayrilan@mcp.test'] } });
    expect((await send('PATCH', `/api/users/${leaving.id}`, owner, { disabled: true })).status).toBe(200);
    const after = await ok(memberToken, 'fetch', { id: r!.id });
    expect(after.properties.Sorumlu).toEqual([{ id: leaving.id, name: expect.any(String) }]);
    const kept = await ok(memberToken, 'update-page', { id: r!.id, properties: { Sorumlu: [...after.properties.Sorumlu, 'member@mcp.test'] } });
    expect(kept.properties.Sorumlu).toEqual([{ id: leaving.id, name: expect.any(String) }, 'member@mcp.test']);
    // A disabled person who is not in the cell cannot be added back.
    await ok(memberToken, 'update-page', { id: r!.id, properties: { Sorumlu: [] } });
    expect(await refused(memberToken, 'update-page', { id: r!.id, properties: { Sorumlu: [leaving.id] } })).toBe('invalid_property_value');
  });

  it('group keys of formulas and rollups follow their result type; REST writes follow the people rule too (P4-R66)', async () => {
    const guest = await newUser(owner, 'qmisafir@mcp.test', 'guest');
    const guestToken = await mintToken(guest);
    const hidden = await newUser(owner, 'qbaska@mcp.test', 'member');
    const inCell = await newUser(owner, 'qgizli@mcp.test', 'member');
    const off = await newUser(owner, 'qkapali@mcp.test', 'member');
    expect((await send('PATCH', `/api/users/${off.id}`, owner, { disabled: true })).status).toBe(200);
    const pend = await newUser(owner, 'qbekleyen@mcp.test', 'member');
    await env.DB.prepare(`UPDATE users SET status = 'pending' WHERE id = ?`).bind(pend.id).run();
    expect((await send('PUT', `/api/pages/${gorevler()}/share`, owner, { principal: `u:${guest.id}`, level: 'edit_content' })).status).toBe(200);
    const upd = await ok(memberToken, 'update-database', { id: gorevler(), changes: [
      { add: { name: 'Metin', type: 'formula', expression: 'prop("Telefon no")' } },
      { add: { name: 'Projeler f', type: 'formula', expression: 'prop("Proje")' } },
    ] });
    const sorumlu = (upd.properties as { name: string; id: string }[]).find((p) => p.name === 'Sorumlu')!.id;
    const [a, b] = await newRows(memberToken, [
      { title: 'Q A', properties: { Sorumlu: ['qgizli@mcp.test'], Proje: [projectRows[0]] } },
      { title: 'Q B' },
    ]);
    const onlyQ = { property: 'Ad', condition: 'starts_with', value: 'Q ' };

    // N5: a text formula holding any user id groups as that text, whoever (if anyone) has the id.
    const groupsFor = async (text: string) => {
      await ok(guestToken, 'update-page', { id: b!.id, properties: { 'Telefon no': text } });
      const g = await ok(guestToken, 'query', { database: gorevler(), filter: onlyQ, group_by: { property: 'Metin' } });
      return JSON.stringify(g.groups).split(text).join('<id>');
    };
    const unknown = await groupsFor(crypto.randomUUID());
    for (const id of [hidden.id, off.id, pend.id, guest.id]) expect(await groupsFor(id)).toBe(unknown);
    expect(unknown).not.toContain('Kişi');

    // N6: a page formula groups by the page's link, with its title.
    const pages = await ok(memberToken, 'query', { database: gorevler(), filter: onlyQ, group_by: { property: 'Projeler f' } });
    expect(pages.groups).toContainEqual({ key: `${ORIGIN}/p/${projectRows[0]}`, value: 'Ana proje', count: 1 });

    // N7: a people filter takes an id in any case.
    const upper = await ok(guestToken, 'query', { database: gorevler(), filter: { property: 'Sorumlu', condition: 'contains', value: inCell.id.toUpperCase() } });
    expect(upper.rows.map((r: { id: string }) => r.id)).toEqual([a!.id]);

    // REST (a session and an API key alike): a new id the caller cannot list answers as an unknown one.
    const restWrite = async (auth: { who?: Who; token?: string }, row: string, ids: string[]) => {
      const res = auth.who
        ? await send('PATCH', `/api/pages/${row}/properties`, auth.who, { values: { [sorumlu]: ids } })
        : await SELF.fetch(`${ORIGIN}/api/pages/${row}/properties`, { method: 'PATCH', headers: { authorization: `Bearer ${auth.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ values: { [sorumlu]: ids } }) });
      return `${res.status} ${await res.text()}`;
    };
    for (const auth of [{ who: guest }, { token: guestToken }]) {
      const unknownText = await restWrite(auth, b!.id, [crypto.randomUUID()]);
      expect(unknownText).toMatch(/^400 .*invalid_property_value/);
      for (const id of [hidden.id, off.id, pend.id]) expect(await restWrite(auth, b!.id, [id])).toBe(unknownText);
      // Already in that cell: kept on write-back, with the guest added.
      expect(await restWrite(auth, a!.id, [inCell.id, guest.id])).toMatch(/^200 /);
    }
    expect((await ok(memberToken, 'fetch', { id: a!.id })).properties.Sorumlu).toEqual(['qgizli@mcp.test', 'qmisafir@mcp.test']);
    // A member: a disabled account is not added through REST rows either.
    const rowsWith = async (id: string) => {
      const res = await send('POST', `/api/databases/${gorevler()}/rows`, owner, { rows: [{ title: 'Q C', values: { [sorumlu]: [id] } }] });
      return `${res.status} ${await res.text()}`;
    };
    expect(await rowsWith(off.id)).toBe(await rowsWith(crypto.randomUUID()));
    expect(await rowsWith(inCell.id)).toMatch(/^201 /);
  });

  it('group_by keys read as values do: option names, emails, page links (I2)', async () => {
    const [a, b] = await newRows(memberToken, [
      { title: 'Grup A', properties: { Durum: 'Bitti', Etiketler: ['acil', 'sonra'], Sorumlu: ['member@mcp.test'], Proje: [projectRows[0]] } },
      { title: 'Grup B', properties: { Durum: 'Sürüyor' } },
    ]);
    const only = { property: 'Ad', condition: 'starts_with', value: 'Grup ' };
    const byStatus = await ok(memberToken, 'query', { database: gorevler(), filter: only, group_by: { property: 'Durum' } });
    expect(byStatus.groups.filter((g: { count: number }) => g.count > 0)).toEqual([
      { key: 'Sürüyor', value: 'Sürüyor', count: 1 },
      { key: 'Bitti', value: 'Bitti', count: 1 },
    ]);
    expect(Object.fromEntries(byStatus.rows.map((r: { id: string; group: string }) => [r.id, r.group]))).toEqual({ [a!.id]: 'Bitti', [b!.id]: 'Sürüyor' });
    const byTags = await ok(memberToken, 'query', { database: gorevler(), filter: only, group_by: { property: 'Etiketler' } });
    expect(byTags.rows.filter((r: { id: string }) => r.id === a!.id).map((r: { group: string }) => r.group).sort()).toEqual(['acil', 'sonra']);
    const byPerson = await ok(memberToken, 'query', { database: gorevler(), filter: only, group_by: { property: 'Sorumlu' } });
    expect(byPerson.groups.map((g: { key: string }) => g.key)).toEqual(['member@mcp.test', '']);
    const byProject = await ok(memberToken, 'query', { database: gorevler(), filter: only, group_by: { property: 'Proje' } });
    expect(byProject.groups[0]).toEqual({ key: `${ORIGIN}/p/${projectRows[0]}`, value: 'Ana proje', count: 1 });
    // No engine id reaches the agent.
    const optionIds = (await env.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(gorevler()).first<{ schema: string }>())!.schema
      .match(/"id":"[a-z0-9]{8}"/g)!.map((x) => x.slice(6, -1)).filter((x) => x !== 'title');
    for (const text of [JSON.stringify(byStatus), JSON.stringify(byTags)]) for (const id of optionIds) expect(text).not.toContain(`"${id}"`);
    expect(JSON.stringify(byPerson)).not.toContain(member.id);
  });

  it('create-database plans its subrequests and refuses up front over budget; a failure after it exists names what it wrote (I3)', async () => {
    const meCtx = (budget?: number) => ({
      db: env.DB, me: { id: member.id, email: 'member@mcp.test', name: 'Üye', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: 't:x', label: 'Bütçe' } } as AuthUser,
      origin: ORIGIN, env: env as unknown as Env, waitUntil: () => {}, ...(budget !== undefined ? { budget } : {}),
    });
    const args = {
      parent: { type: 'teamspace', id: genel }, title: 'Bütçe aşımı',
      properties: [
        { name: 'Toplam', type: 'rollup', rollup: { relation: 'Proje', property: 'Bütçe', function: 'sum' } },
        { name: 'Proje', type: 'relation', relation: { database: projects.page.id } },
      ],
    };
    const over = await runTool(meCtx(4), 'create-database', args);
    expect(over.isError).toBe(true);
    expect(JSON.parse(over.content[0]!.text).error).toMatchObject({ code: 'too_many_steps', params: { steps: 6, max: 4 } });
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE title = 'Bütçe aşımı'`).first<number>('n')).toBe(0);
    // Within the budget, relations go first: the rollup listed before its relation works (2 schema calls).
    const fine = await runTool(meCtx(6), 'create-database', args);
    expect(fine.isError, fine.content[0]!.text).toBe(false);
    expect(JSON.parse(fine.content[0]!.text).properties.map((p: { name: string }) => p.name)).toEqual(['Ad', 'Proje', 'Toplam']);
    // A rollup over a property the related database lacks: the database and its relation exist.
    const half = await call(memberToken, 'create-database', {
      parent: { type: 'teamspace', id: genel }, title: 'Yarım tablo',
      properties: [{ name: 'N', type: 'number' }, { name: 'Proje', type: 'relation', relation: { database: projects.page.id } }, { name: 'T', type: 'rollup', rollup: { relation: 'Proje', property: 'Yok', function: 'sum' } }],
    });
    expect(half.isError).toBe(true);
    expect(half.data.error).toMatchObject({ code: 'property_not_found', params: { property: 'Yok' } });
    expect(half.data).toMatchObject({ page: { title: 'Yarım tablo', kind: 'database' }, changes_applied: 1, changes_planned: 2 });
    expect((await ok(memberToken, 'fetch', { id: half.data.page.id })).properties.map((p: { name: string }) => p.name)).toEqual(['Ad', 'N', 'Proje']);
    // update-database: the relation's batch is written, the rollup naming a missing property is refused.
    const upd = await call(memberToken, 'update-database', {
      id: half.data.page.id,
      changes: [{ add: { name: 'İkinci', type: 'relation', relation: { database: projects.page.id } } }, { add: { name: 'T2', type: 'rollup', rollup: { relation: 'İkinci', property: 'Yok', function: 'sum' } } }],
    });
    expect(upd.data).toMatchObject({ error: { code: 'property_not_found' }, page: { id: half.data.page.id }, changes_applied: 1 });
    const updOver = await runTool(meCtx(1), 'update-database', { id: half.data.page.id, changes: [{ add: { name: 'C', type: 'checkbox' } }] });
    expect(JSON.parse(updOver.content[0]!.text).error.code).toBe('too_many_steps');
  });

  it('row IDs work in relation values and filters; create-pages answers unique IDs; a properties-only write answers the page fields (M4–M6, M9)', async () => {
    await ok(memberToken, 'update-database', { id: projects.page.id, changes: [{ add: { name: 'No', type: 'unique_id', prefix: 'PRJ' } }] });
    // The two projects were made in one call: which one is PRJ-1 is read back (equal times order by id).
    const num = async (id: string) => (await env.DB.prepare('SELECT unique_num AS n FROM pages WHERE id = ?').bind(id).first<number>('n'))!;
    const [seen, unseen] = [`PRJ-${await num(projectRows[0]!)}`, `PRJ-${await num(projectRows[1]!)}`];
    const made = await newRows(memberToken, [{ title: 'Adresli', properties: { Proje: [seen.toLowerCase()] } }]);
    expect(made[0]).toMatchObject({ unique_id: expect.stringMatching(/^GOREV-\d+$/), kind: 'row', locked: false });
    const row = await ok(memberToken, 'fetch', { id: made[0]!.id });
    expect(row.properties.Proje).toEqual([`${ORIGIN}/p/${projectRows[0]}`]);
    expect(row.unique_id).toBe((made[0] as unknown as { unique_id: string }).unique_id);
    const q = await ok(memberToken, 'query', { database: gorevler(), filter: { property: 'Proje', condition: 'contains', value: seen } });
    expect(q.rows.map((r: { id: string }) => r.id)).toContain(made[0]!.id);
    // The other project is one only the owner sees: refused exactly as an address that does not exist.
    const hidden = await call(memberToken, 'update-page', { id: made[0]!.id, properties: { Proje: [unseen] } });
    const none = await call(memberToken, 'update-page', { id: made[0]!.id, properties: { Proje: ['PRJ-999'] } });
    expect(hidden.text).toBe(none.text);
    expect(hidden.data.error.code).toBe('invalid_property_value');
    expect((await ok(memberToken, 'query', { database: gorevler(), filter: { property: 'Proje', condition: 'contains', value: unseen } })).rows).toEqual([]);
    // A properties-only write answers the page as every other tool shows pages.
    const w = await ok(memberToken, 'update-page', { id: made[0]!.id, properties: { Puan: '3' } });
    expect(w.page).toEqual({ id: made[0]!.id, title: 'Adresli', icon: null, kind: 'row', level: 'full', locked: false, url: `${ORIGIN}/p/${made[0]!.id}`, unique_id: row.unique_id });
    // add_options with a name the status already has keeps it once.
    const st = await ok(memberToken, 'update-database', { id: gorevler(), changes: [{ add_options: { property: 'Durum', options: ['Bitti', { name: 'Beklemede', group: 'in_progress' }] } }] });
    expect(st.properties.find((p: { name: string }) => p.name === 'Durum')).toMatchObject({
      options: ['Yapılacak', 'Sürüyor', 'Bitti', 'Beklemede'], groups: { to_do: ['Yapılacak'], in_progress: ['Sürüyor', 'Beklemede'], complete: ['Bitti'] },
    });
    expect(await refused(memberToken, 'query', { database: gorevler(), filter: { property: 'Sorumlu', condition: 'contains', value: 'kimse@mcp.test' } })).toBe('invalid_filter');
  });

  it('without read_user_email, fetch and query read people as {id, name}, never an email (P7-R51)', async () => {
    const res = await send('POST', '/api/tokens', member, { label: 'E-postasız', capabilities: ['read_content', 'read_user_info'] });
    const blind = ((await res.json()) as { token: string }).token;
    const [row] = await newRows(memberToken, [{ title: 'E-postasız satır', properties: { Sorumlu: ['member@mcp.test'] } }]);
    const shown = await ok(blind, 'fetch', { id: row!.id });
    expect(shown.properties.Sorumlu).toEqual([{ id: member.id, name: expect.any(String) }]);
    const q = await ok(blind, 'query', { database: gorevler(), filter: { property: 'Ad', condition: 'equals', value: 'E-postasız satır' }, group_by: { property: 'Sorumlu' } });
    expect(q.rows[0].properties.Sorumlu).toEqual([{ id: member.id, name: expect.any(String) }]);
    // (Test names hold the email after "Kişi "; the email itself is never a value or key.)
    expect(JSON.stringify(q)).not.toContain('"member@mcp.test"');
    expect(JSON.stringify(shown)).not.toContain('"member@mcp.test"');
    expect(q.groups).toEqual([{ key: member.id, value: expect.any(String), count: 1 }]);
    // With read_user_email the same reads show the email.
    expect((await ok(memberToken, 'fetch', { id: row!.id })).properties.Sorumlu).toEqual(['member@mcp.test']);

    // A formula's email() is an email too (rereview I3a): a token that may edit the schema adds one and still reads none.
    const editor = ((await (await send('POST', '/api/tokens', member, {
      label: 'E-postasız düzenleyici', capabilities: ['read_content', 'update_content', 'insert_content', 'read_user_info'],
    })).json()) as { token: string }).token;
    await ok(editor, 'update-database', { id: gorevler(), changes: [{ add: { name: 'Sorumlu e-posta', type: 'formula', expression: 'prop("Sorumlu").map(current.email()).join(",")' } }] });
    expect((await ok(editor, 'fetch', { id: row!.id })).properties['Sorumlu e-posta']).toEqual({ error: 'restricted' });
    const fq = await ok(editor, 'query', { database: gorevler(), filter: { property: 'Ad', condition: 'equals', value: 'E-postasız satır' } });
    expect(fq.rows[0].properties['Sorumlu e-posta']).toEqual({ error: 'restricted' });
    expect(JSON.stringify(fq)).not.toContain('"member@mcp.test"');
    const rest = await send('GET', `/api/pages/${row!.id}/properties`, null, undefined, { authorization: `Bearer ${editor}` });
    expect(rest.status).toBe(200);
    const restText = await rest.text();
    expect(restText).not.toContain('member@mcp.test"');
    expect(restText).toContain('"restricted"');
    // A token with read_user_email reads the formula's email.
    expect((await ok(memberToken, 'fetch', { id: row!.id })).properties['Sorumlu e-posta']).toBe('member@mcp.test');

    // Naming a person by email is refused as a missing capability, in a filter and in a write (rereview-2 m12):
    // a guessed email would otherwise answer with that person's id and name.
    for (const email of ['member@mcp.test', 'kimse@mcp.test']) {
      const f = await call(editor, 'query', { database: gorevler(), filter: { property: 'Sorumlu', condition: 'contains', value: email } });
      expect(f.data.error).toMatchObject({ code: 'capability_missing', status: 403, params: { capability: 'read_user_email' } });
      const w = await call(editor, 'update-page', { id: row!.id, properties: { Sorumlu: [email] } });
      expect(w.data.error).toMatchObject({ code: 'capability_missing', status: 403, params: { capability: 'read_user_email' } });
    }
    // By id both still work.
    expect((await ok(editor, 'query', { database: gorevler(), filter: { property: 'Sorumlu', condition: 'contains', value: member.id } })).rows.map((r: { id: string }) => r.id)).toContain(row!.id);
    await ok(editor, 'update-page', { id: row!.id, properties: { Sorumlu: [member.id] } });
    expect(await refused(memberToken, 'query', { database: gorevler(), filter: { property: 'Sorumlu', condition: 'contains', value: 'kimse@mcp.test' } })).toBe('invalid_filter');
    await ok(memberToken, 'update-database', { id: gorevler(), changes: [{ delete: 'Sorumlu e-posta' }] });
    await ok(memberToken, 'trash-page', { id: row!.id });
  });
});

describe('read cost per tool (spec §12)', () => {
  it('measures rows_read and stays bounded with 400 pages in the workspace', async () => {
    const lots = await createTeamspace(owner, 'Kalabalık', 'open');
    for (let i = 0; i < 400; i++) await insertPage({ title: `Kayıt ${i} ${i % 7 === 0 ? 'arama' : 'diğer'}`, createdBy: owner.id, teamspace: lots });
    const someone = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? LIMIT 1`).bind(lots).first<{ id: string }>())!.id;
    const mine = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND created_by = ? AND trashed_at IS NULL LIMIT 1`).bind(genel, member.id)
      .first<{ id: string }>())!.id;
    const me: AuthUser = { id: member.id, email: 'member@mcp.test', name: 'Üye', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: `t:${crypto.randomUUID()}`, label: 'Ölçüm' } };
    const measure = async (name: string, args: Record<string, unknown>) => {
      const counting = countingDb(env.DB);
      const out = await runTool({ db: counting.db, me, origin: ORIGIN, env: { ...(env as unknown as Env), DB: counting.db }, waitUntil: () => {} }, name, args);
      expect(out.isError, JSON.stringify(out)).toBe(false);
      return counting.rowsRead();
    };
    const rows: Record<string, number> = {
      search: await measure('search', { query: 'arama' }),
      fetch: await measure('fetch', { id: someone }),
      'get-self': await measure('get-self', {}),
      'list-teamspaces': await measure('list-teamspaces', {}),
      'get-teamspace': await measure('get-teamspace', { id: lots }),
      'get-share': await measure('get-share', { id: someone }),
      'list-users': await measure('list-users', {}),
      'create-pages': await measure('create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'Yeni' }] }),
      'update-page': await measure('update-page', { id: mine, title: 'Ölçülen ad' }),
      'update-page content append': await measure('update-page', { id: mine, content: { mode: 'append', markdown: 'Ölçülen satır.' } }),
      'fetch with content': await measure('fetch', { id: mine }),
    };
    // Databases (Plan 4 Task 8): the Worker's own reads; the DO's are in spec §12's database table.
    const db = (await env.DB.prepare(`SELECT page_id AS id FROM databases WHERE uid_prefix = 'GOREV'`).first<{ id: string }>())!.id;
    const row = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND trashed_at IS NULL AND locked = 0 AND perm_custom = 0 LIMIT 1`).bind(db)
      .first<{ id: string }>())!.id;
    const dbRows: Record<string, number> = {
      'fetch database': await measure('fetch', { id: db }),
      'fetch row': await measure('fetch', { id: row }),
      'fetch GOREV-n': await measure('fetch', { id: 'GOREV-1' }),
      query: await measure('query', { database: db, filter: { property: 'Puan', condition: 'is_not_empty' }, sorts: [{ property: 'Puan', direction: 'ascending' }] }),
      'create-pages rows': await measure('create-pages', { parent: { type: 'database', id: db }, pages: [{ title: 'Ölçüm satırı', properties: { Etiketler: ['acil'] } }] }),
      'update-page properties': await measure('update-page', { id: row, properties: { Etiketler: ['sonra'] } }),
      'create-database': await measure('create-database', { parent: { type: 'teamspace', id: genel }, title: 'Ölçüm', properties: [{ name: 'N', type: 'number' }] }),
      'update-database': await measure('update-database', { id: db, changes: [{ rename: { property: 'Etiketler', name: 'Etiket' } }] }),
    };
    console.log('MCP database rows_read', JSON.stringify(dbRows));
    for (const [k, n] of Object.entries(dbRows)) expect(n, k).toBeLessThan(300);
    console.log('MCP rows_read', JSON.stringify(rows));
    // Search reads at most its 200 FTS candidates plus the caller's ACLs, never every page.
    expect(rows.search).toBeLessThan(1500);
    expect(rows.fetch).toBeLessThan(200);
    // get-teamspace lists at most 100 top pages and stops reading there (400 in this teamspace).
    expect(rows['get-teamspace']).toBeLessThan(600);
    expect(rows['fetch with content']).toBeLessThan(200);
    for (const k of ['get-self', 'list-teamspaces', 'get-share', 'list-users', 'create-pages', 'update-page', 'update-page content append']) expect(rows[k], k).toBeLessThan(300);
  });
});

describe('search is bounded and never crowded out by hidden pages', () => {
  /** `count` pages titled `${prefix} <i>` inserted in one statement (the FTS trigger indexes each). */
  async function bulk(count: number, prefix: string, where: { teamspace?: string; privateOf?: string }, createdBy: string) {
    const [kind, space, acl] = where.teamspace ? ['teamspace', where.teamspace, `t:${where.teamspace}`] : ['private', where.privateOf!, `p:${where.privateOf}`];
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position,
                          created_by, created_at, edited_by, edited_at)
       SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
              ?3, ?2, ?2, ?3, ?4, ?5 || ' ' || i, lower(?5) || ' ' || i, '', 'a' || printf('%05d', i), ?6, 1, ?6, 1 FROM n`,
    ).bind(count, kind, space, acl, prefix, createdBy).run();
  }
  const me = (): AuthUser => ({ id: member.id, email: 'member@mcp.test', name: 'Üye', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: `t:${crypto.randomUUID()}`, label: 'Ölçüm' } });

  it('refuses queries too short to be bounded: one letter, two letters alone, only one-letter words', async () => {
    for (const query of ['a', 'ab', 'İş', 'a b c', '🧪']) expect(await refused(memberToken, 'search', { query }), query).toBe('search_too_short');
    // Two letters are fine next to another word; a three-letter prefix alone is fine.
    await ok(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'İş Ağacı kısa arama' }] });
    expect((await ok(memberToken, 'search', { query: 'is agaci' })).results.length).toBeGreaterThan(0);
    expect((await ok(memberToken, 'search', { query: 'agac' })).results.length).toBeGreaterThan(0);
  });

  it('finds a visible page even when 300 hidden pages match the same word better', async () => {
    const ts = await createTeamspace(owner, 'Arama', 'open');
    // The visible page first (oldest), with a weaker match than every hidden one.
    await insertPage({ title: 'Yolculuk notları ve uzun bir başlık', createdBy: owner.id, teamspace: ts });
    await bulk(300, 'yolculuk yolculuk', { privateOf: owner.id }, owner.id);
    const found = await ok(memberToken, 'search', { query: 'yolculuk' });
    expect(found.results.map((r: { title: string }) => r.title)).toEqual(['Yolculuk notları ve uzun bir başlık']);
  });

  it('reads rows in proportion to the 20 visible hits, not to the 3,000 matches', async () => {
    const ts = await createTeamspace(owner, 'Büyük arşiv', 'open');
    await bulk(3000, 'Belge', { teamspace: ts }, owner.id);
    for (const [query, max] of [['bel', 400], ['belge', 400], ['belge 17', 400]] as const) {
      const counting = countingDb(env.DB);
      const out = await runTool({ db: counting.db, me: me(), origin: ORIGIN, env: env as unknown as Env, waitUntil: () => {} }, 'search', { query });
      expect(out.isError, JSON.stringify(out)).toBe(false);
      const n = JSON.parse(out.content[0]!.text).results.length;
      console.log('search rows_read', query, counting.rowsRead(), 'results', n);
      expect(counting.rowsRead(), query).toBeLessThan(max);
      expect(n).toBeGreaterThan(0);
    }
  });
});

describe('comments, full search and backlinks (Plan 7 Task 6)', () => {
  async function tokenWith(who: Who, capabilities: string[]) {
    const res = await send('POST', '/api/tokens', who, { label: 'Görev 6', capabilities });
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }
  const para = (t: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: t, styles: {} }], children: [] });
  const setBody = (id: string, blocks: Block[]) =>
    env.DB.batch(flushStatements(env.DB, id, blocks, { lastEditAt: Date.now(), lastEditBy: owner.id } as RoomClock));

  it('search finds a body word with a snippet (title_only defaults to false); title_only: true keeps the title search', async () => {
    const page = await insertPage({ title: 'Toplantı notları', createdBy: owner.id, teamspace: genel });
    await setBody(page, [para('Bu hafta zeytinyağı tedarikini konuştuk ve karar verdik.')]);
    const found = await ok(memberToken, 'search', { query: 'zeytinyagi' });
    const hit = found.results.find((r: { id: string }) => r.id === page);
    expect(hit).toMatchObject({ id: page, title: 'Toplantı notları', hit: 'body', url: `${ORIGIN}/p/${page}` });
    expect(hit.snippet).toContain('zeytinyağı');
    expect((await ok(memberToken, 'search', { query: 'zeytinyagi', title_only: true })).results).toEqual([]);
    // Filters and a sort reach the shared search.
    expect((await ok(memberToken, 'search', { query: 'zeytinyagi', filters: { teamspaces: [genel], created_by: [owner.id] }, sort: 'edited_desc' })).results.map((r: { id: string }) => r.id)).toEqual([page]);
    expect((await ok(memberToken, 'search', { query: 'zeytinyagi', filters: { created_by: [member.id] } })).results).toEqual([]);
    // A body word of a page the caller cannot see: nothing, not even a snippet.
    const secret = await insertPage({ title: 'Sahibin notu', createdBy: owner.id, privateOf: owner.id });
    await setBody(secret, [para('Gizli kestaneşekeri tarifi.')]);
    expect((await ok(memberToken, 'search', { query: 'kestanesekeri' })).results).toEqual([]);
  });

  it('search query_type users finds a person by email prefix (read_user_info; email only with read_user_email)', async () => {
    const people = await ok(memberToken, 'search', { query: 'viewer@mcp', query_type: 'users' });
    expect(people.users).toEqual([{ id: viewer.id, name: expect.any(String), email: 'viewer@mcp.test' }]);
    // By a folded name prefix.
    await env.DB.prepare(`UPDATE users SET name = 'Şükrü İnce' WHERE id = ?`).bind(viewer.id).run();
    expect((await ok(memberToken, 'search', { query: 'ince', query_type: 'users' })).users.map((u: { id: string }) => u.id)).toEqual([viewer.id]);
    expect((await ok(memberToken, 'search', { query: 'sukru', query_type: 'users' })).users.map((u: { id: string }) => u.id)).toEqual([viewer.id]);
    const blind = await tokenWith(member, ['read_content', 'read_user_info']);
    const named = await ok(blind, 'search', { query: 'sukru', query_type: 'users' });
    expect(named.users).toEqual([{ id: viewer.id, name: 'Şükrü İnce' }]);
    // Without read_user_email nobody is found by email (the address is never confirmed).
    expect(await refused(blind, 'search', { query: 'viewer@mcp', query_type: 'users' })).toBe('capability_missing');
    expect(await refused(await tokenWith(member, ['read_content']), 'search', { query: 'sukru', query_type: 'users' })).toBe('capability_missing');
  });

  it('fetch lists backlinks: visible linking pages, newest first, hidden ones never named', async () => {
    const target = await insertPage({ title: 'Hedef sayfa', createdBy: owner.id, teamspace: genel });
    const a = await insertPage({ title: 'Bağlayan A', createdBy: owner.id, teamspace: genel });
    const b = await insertPage({ title: 'Bağlayan B', createdBy: owner.id, teamspace: genel });
    const hidden = await insertPage({ title: 'Gizli bağlayan', createdBy: owner.id, privateOf: owner.id });
    await env.DB.batch([
      ...[a, b, hidden].map((f) => env.DB.prepare('INSERT INTO page_links (from_id, to_id) VALUES (?, ?)').bind(f, target)),
      env.DB.prepare('UPDATE pages SET edited_at = 1000 WHERE id = ?').bind(a),
      env.DB.prepare('UPDATE pages SET edited_at = 2000 WHERE id = ?').bind(b),
    ]);
    const page = await ok(memberToken, 'fetch', { id: target });
    expect(page.backlinks).toEqual([
      { id: b, title: 'Bağlayan B', url: `${ORIGIN}/p/${b}` },
      { id: a, title: 'Bağlayan A', url: `${ORIGIN}/p/${a}` },
    ]);
    expect(page.backlinks_more).toBe(false);
    expect(JSON.stringify(page)).not.toContain(hidden);
    // Over 50: the newest 50 and backlinks_more.
    const many = await insertPage({ title: 'Çok bağlanan', createdBy: owner.id, teamspace: genel });
    const linkers: string[] = [];
    for (let i = 0; i < 51; i++) linkers.push(await insertPage({ title: `Bağ ${i}`, createdBy: owner.id, teamspace: genel }));
    await env.DB.batch(linkers.map((f) => env.DB.prepare('INSERT INTO page_links (from_id, to_id) VALUES (?, ?)').bind(f, many)));
    const big = await ok(memberToken, 'fetch', { id: many });
    expect(big.backlinks).toHaveLength(50);
    expect(big.backlinks_more).toBe(true);
  });

  it('create-comment then set-discussion-resolved hides it from get-comments without include_resolved', async () => {
    const page = (await ok(memberToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'Yorum masası' }] })).pages[0].id;
    const made = await ok(memberToken, 'create-comment', { page, markdown: 'İlk **önemli** not' });
    expect(made).toMatchObject({ id: expect.any(String), discussion: expect.any(String), page });
    const reply = await ok(memberToken, 'create-comment', { page, discussion: made.discussion, markdown: 'Cevap' });
    expect(reply.discussion).toBe(made.discussion);
    const listed = await ok(memberToken, 'get-comments', { page });
    expect(listed.discussions).toHaveLength(1);
    expect(listed.discussions[0]).toMatchObject({ id: made.discussion, resolved: false });
    expect(listed.discussions[0].comments.map((c: { id: string; markdown: string }) => [c.id, c.markdown])).toEqual([[made.id, 'İlk **önemli** not'], [reply.id, 'Cevap']]);
    expect(listed.discussions[0].comments[0].author).toEqual({ id: member.id, name: expect.any(String) });
    await ok(memberToken, 'set-discussion-resolved', { discussion: made.discussion, resolved: true });
    expect((await ok(memberToken, 'get-comments', { page })).discussions).toEqual([]);
    expect((await ok(memberToken, 'get-comments', { page, include_resolved: true })).discussions[0]).toMatchObject({ id: made.discussion, resolved: true });
    expect((await ok(memberToken, 'get-comments', { page, discussion: made.discussion, include_resolved: true })).discussions).toHaveLength(1);
    // Edit, react and delete one's own comment.
    await ok(memberToken, 'update-comment', { comment: reply.id, markdown: 'Cevap, düzeltildi' });
    await ok(memberToken, 'set-comment-reaction', { comment: reply.id, emoji: '👍', on: true });
    const after = (await ok(memberToken, 'get-comments', { page, include_resolved: true })).discussions[0].comments[1];
    expect(after).toMatchObject({ markdown: 'Cevap, düzeltildi', reactions: [{ emoji: '👍', count: 1 }] });
    await ok(memberToken, 'delete-comment', { comment: reply.id });
    expect((await ok(memberToken, 'get-comments', { page, include_resolved: true })).discussions[0].comments.map((c: { id: string }) => c.id)).toEqual([made.id]);
  });

  it('get-comments never names a page the caller cannot see (mention, link and its id in the text: P7-R65); create-comment cannot mention one', async () => {
    const page = (await ok(ownerToken, 'create-pages', { parent: { type: 'teamspace', id: genel }, pages: [{ title: 'Bahisli yorumlar' }] })).pages[0].id;
    const secret = await insertPage({ title: 'Gizli Maaşlar', createdBy: owner.id, privateOf: owner.id });
    const body = [{ type: 'paragraph', content: [
      { type: 'text', text: 'Bak ', styles: {} },
      { type: 'mention', props: { kind: 'page', id: secret, label: 'Gizli Maaşlar', date: '' } },
      { type: 'text', text: ' ve ', styles: {} },
      { type: 'link', href: `${ORIGIN}/p/${secret}`, content: [{ type: 'text', text: `${ORIGIN}/p/${secret}`, styles: {} }] },
      { type: 'text', text: ' ile ', styles: {} },
      { type: 'link', href: `/p/${secret}`, content: [{ type: 'text', text: 'şu belge', styles: {} }] },
    ] }];
    expect((await send('POST', `/api/pages/${page}/threads`, owner, { initialComment: { body }, metadata: { anchor: 'page' } })).status).toBe(200);
    const read = await ok(memberToken, 'get-comments', { page });
    const text = JSON.stringify(read);
    expect(text).not.toContain(secret);
    expect(text).not.toContain('Maaş');
    expect(read.discussions[0].comments[0].markdown).toBe('Bak Erişilemeyen sayfa ve Erişilemeyen sayfa ile şu belge');
    // The owner, who sees it, reads the mention.
    expect(JSON.stringify(await ok(ownerToken, 'get-comments', { page }))).toContain(secret);
    expect(await refused(memberToken, 'create-comment', { page, markdown: `Bak <mention-page id="${secret}"></mention-page>` })).toBe('hidden_reference_changed');
  });

  it('comment tools need read_comments / insert_comments; a page or comment the caller cannot see is not found', async () => {
    const page = (await ok(ownerToken, 'create-pages', { parent: { type: 'private' }, pages: [{ title: 'Sahibin yorumlu sayfası' }] })).pages[0].id;
    const mine = await ok(ownerToken, 'create-comment', { page, markdown: 'Sahip yazdı' });
    expect(await refused(memberToken, 'get-comments', { page })).toBe('page_not_found');
    expect(await refused(memberToken, 'get-comments', { page: crypto.randomUUID() })).toBe('page_not_found');
    expect(await refused(memberToken, 'create-comment', { page, markdown: 'x' })).toBe('page_not_found');
    expect(await refused(memberToken, 'update-comment', { comment: mine.id, markdown: 'x' })).toBe('comment_not_found');
    expect(await refused(memberToken, 'update-comment', { comment: crypto.randomUUID(), markdown: 'x' })).toBe('comment_not_found');
    expect(await refused(memberToken, 'delete-comment', { comment: mine.id })).toBe('comment_not_found');
    expect(await refused(memberToken, 'set-discussion-resolved', { discussion: mine.discussion, resolved: true })).toBe('thread_not_found');
    const reader = await tokenWith(owner, ['read_content']);
    expect(await refused(reader, 'get-comments', { page })).toBe('capability_missing');
    expect(await refused(reader, 'create-comment', { page, markdown: 'x' })).toBe('capability_missing');
  });
});

describe('views, files, versions and favorites (Plan 7 Task 7)', () => {
  let place = '';
  let db = '';
  let reader = '';
  let writer = '';

  /** A gzip Yjs version of `blocks` on page `pageId`, inserted as the room writes it. */
  async function addVersion(pageId: string, blocks: Block[], at = Date.now() - 60_000): Promise<string> {
    const d = new Y.Doc();
    writeBlocks(d, blocks, 'replace');
    const gz = await new Response(new Response(Y.encodeStateAsUpdate(d)).body!.pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
    const id = crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO history (id, page_id, at, actors, kind, snapshot, bytes) VALUES (?1, ?2, ?3, ?4, 'auto', ?5, ?6)`)
      .bind(id, pageId, at, JSON.stringify([owner.id]), gz, gz.byteLength).run();
    return id;
  }

  beforeAll(async () => {
    place = await insertPage({ title: 'Görünüm yeri', createdBy: owner.id, teamspace: genel });
    const res = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: place }, title: 'İşler', properties: [{ name: 'Durum', type: 'status' }, { name: 'Puan', type: 'number' }] });
    expect(res.status).toBe(201);
    db = ((await res.json()) as { page: { id: string } }).page.id;
    const r = await send('POST', '/api/tokens', owner, { label: 'Okur', capabilities: ['read_content'] });
    reader = ((await r.json()) as { token: string }).token;
    const w = await send('POST', '/api/tokens', owner, { label: 'Yalnız ekler', capabilities: ['insert_content'] });
    writer = ((await w.json()) as { token: string }).token;
  });

  it('create-view adds a board by property names; update-view changes and deletes it; a reader cannot', async () => {
    const made = await ok(ownerToken, 'create-view', { database: db, type: 'board', name: 'Pano', group_by: { property: 'Durum' }, filter: { property: 'Puan', condition: 'greater_than', value: 2 }, sorts: [{ property: 'Puan', direction: 'ascending' }] });
    // Answered as get-view reads it: by property name, as the input takes it.
    expect(made.view).toMatchObject({ type: 'board', name: 'Pano', database: db, filter: { property: 'Puan', condition: 'greater_than', value: 2 }, sorts: [{ property: 'Puan', direction: 'ascending' }] });
    expect(made.view.group_by).toMatchObject({ property: 'Durum' });
    expect(made.view).not.toHaveProperty('default_template');
    expect(made.view.settings).not.toHaveProperty('default_template');
    expect(await ok(ownerToken, 'get-view', { view: made.view.id })).toEqual(made);
    const changed = await ok(ownerToken, 'update-view', { view: made.view.id, name: 'Pano 2', filter: null });
    expect(changed.view).toMatchObject({ name: 'Pano 2', filter: null });
    expect(await refused(reader, 'create-view', { database: db, type: 'list', name: 'Liste' })).toBe('capability_missing');
    expect(await refused(ownerToken, 'create-view', { database: db, type: 'list', name: 'Liste', filter: { property: 'Yok', condition: 'equals', value: 1 } })).toBe('invalid_filter');
    expect(await refused(reader, 'update-view', { view: made.view.id, name: 'x' })).toBe('capability_missing');
    expect(await refused(writer, 'get-view', { view: made.view.id })).toBe('capability_missing');
    expect(await ok(ownerToken, 'update-view', { view: made.view.id, delete: true })).toEqual({ deleted: true, view: made.view.id });
    expect(await refused(ownerToken, 'update-view', { view: made.view.id, name: 'x' })).toBe('view_not_found');
    expect(await refused(ownerToken, 'get-view', { view: made.view.id })).toBe('view_not_found');
    expect(await refused(memberToken, 'create-view', { database: ownerPrivate, type: 'table', name: 'x' })).toBe('page_not_found');
  });

  it('get-view gives a filter naming a hidden page as {"$hidden": n}; update-view with it keeps the stored id; a forged one is invalid_view', async () => {
    const hidden = await insertPage({ title: 'Gizli hedef satır', createdBy: owner.id, privateOf: owner.id });
    const visible = await insertPage({ title: 'Açık hedef', createdBy: owner.id, teamspace: genel });
    const res = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: place }, title: 'Bağlı işler', properties: [] });
    const linked = ((await res.json()) as { page: { id: string } }).page.id;
    const sch = await send('PATCH', `/api/databases/${linked}/schema`, owner, { ops: [{ op: 'add', property: { name: 'Hedef', type: 'relation', config: { target: db } } }] });
    const hedef = ((await sch.json()) as { schema: { properties: { id: string; name: string }[] } }).schema.properties.find((p) => p.name === 'Hedef')!.id;
    const filter = { or: [{ property: hedef, condition: 'contains', value: hidden }, { property: hedef, condition: 'contains', value: visible }] };
    const added = await send('PATCH', `/api/databases/${linked}/views`, owner, { ops: [{ op: 'add', view: { type: 'table', name: 'Hedefe göre', filter } }] });
    const viewId = ((await added.json()) as { views: { id: string }[] }).views[1]!.id;

    const read = await call(memberToken, 'get-view', { view: viewId });
    expect(read.isError, read.text).toBe(false);
    expect(read.text).not.toContain(hidden);
    expect(read.data.view.filter).toEqual({ or: [{ property: 'Hedef', condition: 'contains', value: { $hidden: 0 } }, { property: 'Hedef', condition: 'contains', value: visible }] });
    // Written back with a new name: the hidden condition keeps its stored id.
    const kept = await call(memberToken, 'update-view', { view: viewId, name: 'Yeni', filter: read.data.view.filter });
    expect(kept.isError, kept.text).toBe(false);
    expect(kept.text).not.toContain(hidden);
    const stored = JSON.parse((await env.DB.prepare('SELECT views FROM databases WHERE page_id = ?').bind(linked).first<{ views: string }>())!.views) as { filter: unknown; name: string }[];
    expect(stored[1]).toMatchObject({ name: 'Yeni', filter });
    // A placeholder with no stored match.
    expect(await refused(memberToken, 'update-view', { view: viewId, filter: { property: 'Hedef', condition: 'contains', value: { $hidden: 3 } } })).toBe('invalid_view');
    expect(await refused(memberToken, 'create-view', { database: linked, type: 'list', name: 'Sahte', filter: { property: 'Hedef', condition: 'contains', value: { $hidden: 0 } } })).toBe('invalid_view');
  });

  it('create-attachment stores base64 bytes on a page and gives its media tag; get-file-download-urls gives signed addresses only for files the caller sees', async () => {
    const bytes = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
    const b64 = btoa(String.fromCharCode(...bytes));
    const out = await ok(ownerToken, 'create-attachment', { page: place, name: 'grafik.png', data_base64: b64 });
    expect(out.file).toMatchObject({ name: 'grafik.png', mime: 'image/png', size: 300 });
    // A signed address (P7-R76): it downloads with no credential at all.
    expect(out.url).toMatch(new RegExp(`^${ORIGIN}/api/files/${place}/${out.file.id}\\?exp=\\d+&sig=`));
    expect(Date.parse(out.expiry_time)).toBeGreaterThan(Date.now() + 59 * 60_000);
    expect(out.markdown).toBe(`<image src="/api/files/${place}/${out.file.id}" name="grafik.png"/>`);
    expect(new Uint8Array(await (await SELF.fetch(out.url)).arrayBuffer())).toEqual(bytes);
    // The URL alphabet (base64url) decodes too.
    const url64 = await ok(ownerToken, 'create-attachment', { page: place, name: 'b.bin', data_base64: btoa(String.fromCharCode(251, 255, 254)).replace(/\+/g, '-').replace(/\//g, '_') });
    expect(new Uint8Array(await (await SELF.fetch(url64.url)).arrayBuffer())).toEqual(new Uint8Array([251, 255, 254]));
    expect(await refused(ownerToken, 'create-attachment', { page: place, name: 'a.txt', data_base64: 'not base64 at all!' })).toBe('invalid_file');
    expect(await refused(reader, 'create-attachment', { page: place, name: 'a.txt', data_base64: 'YQ==' })).toBe('capability_missing');
    expect(await refused(memberToken, 'create-attachment', { page: ownerPrivate, name: 'a.txt', data_base64: 'YQ==' })).toBe('page_not_found');
    expect(await refused(ownerToken, 'create-attachment', { page: place, name: 'a.txt', url: 'https://127.0.0.1/a.txt' })).toBe('invalid_file');

    const secret = await ok(ownerToken, 'create-attachment', { page: ownerPrivate, name: 'gizli.txt', data_base64: 'Z2l6bGk=' });
    const own = `/api/files/${place}/${out.file.id}`;
    const urls = await ok(memberToken, 'get-file-download-urls', { urls: [own, secret.url, 'https://example.com/x.png'] });
    expect(urls.files).toEqual([{ url: own, download_url: expect.stringMatching(new RegExp(`^${ORIGIN}${own}\\?exp=\\d+&sig=`)), expiry_time: expect.any(String) }]);
    expect(Number(new URL(urls.files[0].download_url).searchParams.get('exp'))).toBe(Date.parse(urls.files[0].expiry_time));
    expect(new Uint8Array(await (await SELF.fetch(urls.files[0].download_url)).arrayBuffer())).toEqual(bytes);
    expect(urls.unresolved.map((u: { url: string }) => u.url)).toEqual([secret.url, 'https://example.com/x.png']);
    expect(await refused(writer, 'get-file-download-urls', { urls: [own] })).toBe('capability_missing');
    // A file of a page in the trash gets no address (N1).
    await env.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now(), place).run();
    try {
      const trashed = await ok(memberToken, 'get-file-download-urls', { urls: [own] });
      expect(trashed).toEqual({ files: [], unresolved: [{ url: own, reason: 'file_not_found' }] });
    } finally {
      await env.DB.prepare('UPDATE pages SET trashed_at = NULL WHERE id = ?').bind(place).run();
    }
  });

  it('create-attachment takes at most 1 MB of data_base64 (P7-R89): just under is stored, just over is the tool\'s own file_too_large', async () => {
    const MB1 = 1024 * 1024;
    const b64 = (n: number) => {
      const bytes = new Uint8Array(n);
      let bin = '';
      for (let i = 0; i < n; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(bin);
    };
    const under = await call(ownerToken, 'create-attachment', { page: place, name: 'bir.bin', data_base64: b64(MB1) });
    expect(under.isError, under.text.slice(0, 300)).toBe(false);
    expect(under.data.file.size).toBe(MB1);
    const over = await call(ownerToken, 'create-attachment', { page: place, name: 'fazla.bin', data_base64: b64(MB1 + 3) });
    expect(over.isError).toBe(true);
    expect(over.data.error).toMatchObject({ code: 'file_too_large', params: { max: 1 } });
  });

  it('without FILE_URL_SECRET a production host gives no file addresses: 503 file_urls_unavailable, and nothing is stored (P7-R89)', async () => {
    const prod = 'https://ernation.example.com';
    const me = { id: owner.id, email: 'owner@mcp.test', name: 'Sahip', role: 'owner', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: 't:x', label: 'Üretim' } } as AuthUser;
    const ctx = { db: env.DB, me, origin: prod, env: env as unknown as Env, waitUntil: () => {} };
    const made = await ok(ownerToken, 'create-attachment', { page: place, name: 'var.txt', data_base64: 'dmFy' });
    const urls = await runTool(ctx, 'get-file-download-urls', { urls: [`/api/files/${place}/${made.file.id}`] });
    expect(urls.isError).toBe(true);
    expect(JSON.parse(urls.content[0]!.text).error).toMatchObject({ code: 'file_urls_unavailable', status: 503 });
    const count = () => env.DB.prepare('SELECT COUNT(*) AS n FROM files WHERE page_id = ?').bind(place).first<number>('n');
    const before = await count();
    const att = await runTool(ctx, 'create-attachment', { page: place, name: 'yok.txt', data_base64: 'eW9r' });
    expect(JSON.parse(att.content[0]!.text).error).toMatchObject({ code: 'file_urls_unavailable', status: 503 });
    expect(await count()).toBe(before);
    // The helper /v1 file objects sign with refuses the same way.
    const { signFileUrls } = await import('../src/files/signed');
    await expect(signFileUrls(env as unknown as Env, prod, [`/api/files/${place}/${made.file.id}`])).rejects.toMatchObject({ status: 503 });
  });

  it('list-versions, get-version (hidden references masked) and restore-version; a page the caller cannot see is page_not_found', async () => {
    const page = await insertPage({ title: 'Sürümlü', createdBy: owner.id, teamspace: genel });
    const mention: Block = {
      id: crypto.randomUUID(), type: 'paragraph', props: {}, children: [],
      content: [{ type: 'text', text: 'Bkz. ', styles: {} }, { type: 'mention', props: { kind: 'page', id: ownerPrivate, date: '', label: 'Sahibin gizli planı' }, content: undefined }],
    } as unknown as Block;
    const vid = await addVersion(page, [{ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'İlk hâl', styles: {} }], children: [] } as unknown as Block, mention]);
    const listed = await ok(memberToken, 'list-versions', { page });
    expect(listed.versions).toEqual([expect.objectContaining({ id: vid, kind: 'auto', at: expect.any(String) })]);
    expect(listed.next).toBeNull();

    const seen = await ok(memberToken, 'get-version', { page, version: vid });
    expect(seen.content).toContain('İlk hâl');
    expect(seen.content).toContain('Erişilemeyen sayfa');
    expect(seen.content).not.toContain(ownerPrivate);
    expect(seen.content).not.toContain('Sahibin gizli planı');
    expect((await ok(ownerToken, 'get-version', { page, version: vid })).content).toContain(ownerPrivate);
    expect(await refused(memberToken, 'get-version', { page, version: crypto.randomUUID() })).toBe('version_not_found');
    expect(await refused(memberToken, 'list-versions', { page: ownerPrivate })).toBe('page_not_found');
    expect(await refused(memberToken, 'get-version', { page: ownerPrivate, version: vid })).toBe('page_not_found');

    expect(await refused(reader, 'restore-version', { page, version: vid })).toBe('capability_missing');
    const restored = await ok(ownerToken, 'restore-version', { page, version: vid });
    expect(restored).toMatchObject({ restored: true, page });
    expect(await refused(memberToken, 'restore-version', { page: ownerPrivate, version: vid })).toBe('page_not_found');
  });

  it('list-favorites and update-favorites: add, keep the order, remove; a page the caller cannot see is page_not_found and nothing is written', async () => {
    const a = await insertPage({ title: 'Favori A', createdBy: owner.id, teamspace: genel });
    const b = await insertPage({ title: 'Favori B', createdBy: owner.id, teamspace: genel });
    const first = await ok(memberToken, 'update-favorites', { add: [a, b] });
    expect(first.favorites.map((f: { id: string }) => f.id)).toEqual([a, b]);
    expect((await ok(memberToken, 'list-favorites')).favorites.map((f: { title: string }) => f.title)).toEqual(['Favori A', 'Favori B']);
    // The app reads the same favorites.
    const tree = (await (await send('GET', '/api/tree', member)).json()) as { favorites: string[] };
    expect(tree.favorites).toEqual([a, b]);

    expect(await refused(memberToken, 'update-favorites', { add: [ownerPrivate], remove: [a] })).toBe('page_not_found');
    expect((await ok(memberToken, 'list-favorites')).favorites.map((f: { id: string }) => f.id)).toEqual([a, b]);
    const after = await ok(memberToken, 'update-favorites', { remove: [a] });
    expect(after.favorites.map((f: { id: string }) => f.id)).toEqual([b]);
    expect(await refused(reader, 'update-favorites', { add: [a] })).toBe('capability_missing');
    expect(await refused(writer, 'list-favorites')).toBe('capability_missing');
    // A favorite of a page the member then loses access to is left out of their list, and removing
    // it answers as removing an id of nothing.
    const c = await insertPage({ title: 'Sonra gizlenen', createdBy: owner.id, teamspace: genel });
    expect((await ok(memberToken, 'update-favorites', { add: [c] })).favorites.map((f: { id: string }) => f.id)).toEqual([b, c]);
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(c),
      env.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'full')`).bind(`c:${c}`, `u:${owner.id}`),
    ]);
    expect(await env.DB.prepare('SELECT 1 AS f FROM favorites WHERE user_id = ? AND page_id = ?').bind(member.id, c).first('f')).toBe(1);
    const listed = await call(memberToken, 'list-favorites');
    expect(listed.text).not.toContain(c);
    expect(listed.data.favorites.map((f: { id: string }) => f.id)).toEqual([b]);
    const gone = crypto.randomUUID();
    expect(await ok(memberToken, 'update-favorites', { remove: [c] })).toEqual(await ok(memberToken, 'update-favorites', { remove: [gone] }));
  });
});

describe('row_access through MCP (Plan 5b Task 5)', () => {
  /** A page where the owner has full and the member edit (custom ACL, nobody else). */
  async function page(title: string, members: [Who, string][] = [[member, 'edit']]) {
    const id = await insertPage({ title, createdBy: owner.id, teamspace: genel });
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
      env.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'full')`).bind(`c:${id}`, `u:${owner.id}`),
      ...members.map(([who, level]) => env.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, ?3)`).bind(`c:${id}`, `u:${who.id}`, level)),
    ]);
    return id;
  }
  const withAccess = (parent: string, title: string) => ({
    parent: { type: 'page', id: parent }, title, properties: [{ name: 'Sorumlu', type: 'people', row_access: 'view' }],
  });

  it('create-database with row_access needs full on the parent', async () => {
    const edit = await page('Düzenleme üstü');
    expect(await refused(memberToken, 'create-database', withAccess(edit, 'Yetkisiz'))).toBe('forbidden');
    const made = await ok(ownerToken, 'create-database', withAccess(edit, 'Yetkili'));
    expect(made.properties.find((p: { name: string }) => p.name === 'Sorumlu')).toMatchObject({ type: 'people', row_access: 'view' });
    // The member may create one that grants nothing under the same page.
    await ok(memberToken, 'create-database', { parent: { type: 'page', id: edit }, title: 'Düz', properties: [{ name: 'Sorumlu', type: 'people' }] });
  });

  it('update-database: setting or changing row_access needs full; limit-free changes and a hidden database follow the usual refusals', async () => {
    const edit = await page('Düzenleme güncelle');
    const made = await ok(ownerToken, 'create-database', { parent: { type: 'page', id: edit }, title: 'Güncellenecek', properties: [{ name: 'Sorumlu', type: 'people' }, { name: 'Not', type: 'rich_text' }] });
    const change = (property: string, row_access: string | null) => ({ id: made.page.id, changes: [{ change_type: { property, type: 'people', row_access } }] });
    expect(await refused(memberToken, 'update-database', change('Sorumlu', 'edit'))).toBe('forbidden');
    expect(await refused(memberToken, 'update-database', change('Not', 'view'))).toBe('forbidden');
    expect(await refused(memberToken, 'update-database', { id: made.page.id, changes: [{ add: { name: 'Gözden geçiren', type: 'people', row_access: 'view' } }] })).toBe('forbidden');
    const set = await ok(ownerToken, 'update-database', change('Sorumlu', 'edit'));
    expect(set.properties.find((p: { name: string }) => p.name === 'Sorumlu')).toMatchObject({ row_access: 'edit' });
    // A member keeps what the owner set when changing something else, and may delete the property.
    const kept = await ok(memberToken, 'update-database', { id: made.page.id, changes: [{ add: { name: 'Ek', type: 'rich_text' } }] });
    expect(kept.properties.find((p: { name: string }) => p.name === 'Sorumlu')).toMatchObject({ row_access: 'edit' });
    const gone = await ok(memberToken, 'update-database', { id: made.page.id, changes: [{ delete: 'Sorumlu' }] });
    expect(gone.properties.map((p: { name: string }) => p.name)).not.toContain('Sorumlu');
    // A database the caller cannot see is a missing page, whatever the change.
    const hidden = await page('Gizli güncelle', []);
    const secret = await ok(ownerToken, 'create-database', { parent: { type: 'page', id: hidden }, title: 'Gizli', properties: [{ name: 'Sorumlu', type: 'people' }] });
    expect(await refused(memberToken, 'update-database', { id: secret.page.id, changes: [{ change_type: { property: 'Sorumlu', type: 'people', row_access: 'view' } }] })).toBe('page_not_found');
  });
});
