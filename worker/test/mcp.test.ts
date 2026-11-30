import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { runTool, TOOL_NAMES } from '../src/mcp/tools';
import type { AuthUser } from '../src/auth/session';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, UUID_V4, type Who } from './helpers';
import { call, initialize, ok, refused, rpc } from './mcp-helpers';
import { blocksToMarkdown, blocksToText, markdownToBlocks, readBlocks, writeBlocks, type Block } from '@ernation/shared';
import type { Env } from '../src/env';
import { connectRoom, until } from './room-client';

// The MCP connector (Task 17, spec §8): every tool runs with the connecting
// person's permissions, through the same functions as the REST routes. A page
// the caller cannot see is "not found" everywhere, also in search results and
// breadcrumbs (Review Focus 1).

const EXPECTED_TOOLS = [
  'search', 'fetch', 'create-pages', 'update-page', 'move-pages', 'trash-page', 'restore-page',
  'list-teamspaces', 'get-teamspace', 'get-share', 'share-page', 'unshare-page', 'list-users', 'get-self',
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
  const memberMe = (): AuthUser => ({ id: member.id, email: 'member@mcp.test', name: 'Üye', role: 'member', status: 'active', via: 'token', connection: { id: `t:${crypto.randomUUID()}`, label: 'Sayım' } });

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

describe('read cost per tool (spec §12)', () => {
  it('measures rows_read and stays bounded with 400 pages in the workspace', async () => {
    const lots = await createTeamspace(owner, 'Kalabalık', 'open');
    for (let i = 0; i < 400; i++) await insertPage({ title: `Kayıt ${i} ${i % 7 === 0 ? 'arama' : 'diğer'}`, createdBy: owner.id, teamspace: lots });
    const someone = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? LIMIT 1`).bind(lots).first<{ id: string }>())!.id;
    const mine = (await env.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND created_by = ? AND trashed_at IS NULL LIMIT 1`).bind(genel, member.id)
      .first<{ id: string }>())!.id;
    const me: AuthUser = { id: member.id, email: 'member@mcp.test', name: 'Üye', role: 'member', status: 'active', via: 'token', connection: { id: `t:${crypto.randomUUID()}`, label: 'Ölçüm' } };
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
  const me = (): AuthUser => ({ id: member.id, email: 'member@mcp.test', name: 'Üye', role: 'member', status: 'active', via: 'token', connection: { id: `t:${crypto.randomUUID()}`, label: 'Ölçüm' } });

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
