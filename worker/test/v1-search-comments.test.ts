import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { ALL_CAPABILITIES, type Block, type Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AuthUser } from '../src/auth/session';
import type { Env } from '../src/env';
import { app } from '../src/app';
import { runTool } from '../src/mcp/tools';
import { dbHelpers, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';

// Plan 7 Task 6: Notion-shaped search (POST /v1/search) and comments (/v1/comments) over Plan 6's
// search and comment threads, with agent comments attributed to their connection (comments.via).
// Hidden and missing answer the same everywhere: results, snippets, comment lists and writes.

const V = '2025-09-03';
const e = env as unknown as Env;
let owner: Who;
let member: Who;
let genel = '';
let memberToken = '';
let memberTokenId = '';

const { newDb } = dbHelpers(() => ({ owner, teamspace: genel }));

async function mint(who: Who, label: string, capabilities?: string[]): Promise<string> {
  const res = await send('POST', '/api/tokens', who, { label, ...(capabilities ? { capabilities } : {}) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}
const tokenIdOf = async (token: string) =>
  (await e.DB.prepare('SELECT id FROM api_tokens WHERE token_hash = ?').bind(await sha256Hex(token)).first<{ id: string }>())!.id;

/** A /v1 call with the token and Notion-Version. */
function v1(method: string, path: string, token: string, body?: unknown) {
  return SELF.fetch(ORIGIN + path, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'notion-version': V,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
async function ok(res: Response, status = 200): Promise<any> {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
}
async function notionError(res: Response, status: number, code: string, ernation: string) {
  const body = (await res.json()) as { status: number; code: string; ernation_code: string };
  expect(res.status, JSON.stringify(body)).toBe(status);
  expect(body).toMatchObject({ object: 'error', status, code, ernation_code: ernation });
}
const search = async (token: string, body: Record<string, unknown>) => ok(await v1('POST', '/v1/search', token, body));

const para = (t: string, id: string = crypto.randomUUID()): Block => ({ id, type: 'paragraph', props: {}, content: [{ type: 'text', text: t, styles: {} }], children: [] });
const commentBody = (t: string) => [{ type: 'paragraph', content: [{ type: 'text', text: t, styles: {} }] }];
const rich = (t: string) => [{ type: 'text', text: { content: t } }];

/** A teamspace page with its own ACL: exactly the given people at the given levels. */
async function pageFor(grants: [Who, Level][], title = 'Yorumlu sayfa'): Promise<string> {
  const id = await insertPage({ title, createdBy: owner.id, teamspace: genel });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}
/** A session thread (Plan 6's REST route). */
async function sessionThread(who: Who, page: string, metadata: unknown = { anchor: 'page' }, t = 'Oturum yorumu'): Promise<{ id: string; comments: { id: string }[] }> {
  const res = await send('POST', `/api/pages/${page}/threads`, who, { initialComment: { body: commentBody(t) }, metadata });
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body as { id: string; comments: { id: string }[] };
}
const viaOf = async (comment: string) => (await e.DB.prepare('SELECT via FROM comments WHERE id = ?').bind(comment).first<{ via: string | null }>())!.via;

beforeAll(async () => {
  owner = await bootstrapOwner('owner@v1search.test');
  member = await newUser(owner, 'member@v1search.test', 'member');
  genel = await createTeamspace(owner, 'Genel', 'open');
  memberToken = await mint(member, 'Atlas');
  memberTokenId = await tokenIdOf(memberToken);
});

describe('POST /v1/search', () => {
  it("Atlas's diagnose search: filter object data_source returns the visible databases' data sources with title[].plain_text", async () => {
    const { id: seen } = await newDb(owner, 'Görev Takibi', [], [[member, 'view']]);
    const { id: hidden } = await newDb(owner, 'Gizli Bütçe Tablosu', []);
    const out = await search(memberToken, { filter: { property: 'object', value: 'data_source' } });
    expect(out).toMatchObject({ object: 'list', type: 'page_or_data_source', page_or_data_source: {} });
    expect(out.results.every((r: { object: string }) => r.object === 'data_source')).toBe(true);
    const ds = out.results.find((r: { id: string }) => r.id === seen);
    expect(ds).toMatchObject({ object: 'data_source', parent: { type: 'database_id', database_id: seen }, in_trash: false });
    expect(ds.title.map((t: { plain_text: string }) => t.plain_text).join('')).toBe('Görev Takibi');
    expect(Object.values(ds.properties).some((p: any) => p.type === 'title')).toBe(true);
    expect(out.results.map((r: { id: string }) => r.id)).not.toContain(hidden);
    // A query narrows it the same way (title search).
    const named = await search(memberToken, { query: 'gorev takibi', filter: { property: 'object', value: 'data_source' } });
    expect(named.results.map((r: { id: string }) => r.id)).toEqual([seen]);
    const none = await search(memberToken, { query: 'gizli butce', filter: { property: 'object', value: 'data_source' } });
    expect(none.results).toEqual([]);
  });

  it('data sources and rows name the data source id (COALESCE(data_source_id, page_id)) and answer what GET /v1/data_sources answers (Task 3 merge)', async () => {
    const a = await newDb(owner, 'Kaynaklı Liste', [], [[member, 'edit_content']]);
    const b = await newDb(owner, 'Bağlı Liste', [], [[member, 'view']]);
    await send('PATCH', `/api/databases/${b.id}/schema`, owner, { ops: [{ op: 'add', property: { name: 'Kaynağa', type: 'relation', config: { target: a.id } } }] });
    const ds = crypto.randomUUID();
    await env.DB.prepare('UPDATE databases SET data_source_id = ? WHERE page_id = ?').bind(ds, a.id).run();
    const [row] = await rows<{ id: string }>(owner, a.id, [{ title: 'Kaynaklı satır' }]);
    const sources = await search(memberToken, { query: 'liste', filter: { property: 'object', value: 'data_source' } });
    const got = sources.results.find((r: { parent: { database_id: string } }) => r.parent.database_id === a.id);
    expect(got.id).toBe(ds);
    expect(got).toEqual(await ok(await v1('GET', `/v1/data_sources/${ds}`, memberToken)));
    const other = sources.results.find((r: { id: string }) => r.id === b.id);
    expect(other).toEqual(await ok(await v1('GET', `/v1/data_sources/${b.id}`, memberToken)));
    expect(other.properties.Kaynağa.relation).toMatchObject({ data_source_id: ds, database_id: a.id });
    const pages = await search(memberToken, { query: 'kaynakli satir', filter: { property: 'object', value: 'page' } });
    expect(pages.results.find((r: { id: string }) => r.id === row!.id).parent).toEqual({ type: 'data_source_id', data_source_id: ds, database_id: a.id });
    // The empty-query list names it the same way.
    const recent = await search(memberToken, { filter: { property: 'object', value: 'data_source' }, page_size: 50 });
    expect(recent.results.map((r: { id: string }) => r.id)).toContain(ds);
  });

  it('a query finds a page by a folded title', async () => {
    const page = await insertPage({ title: 'İş Ağacı Planı', createdBy: owner.id, teamspace: genel });
    const out = await search(memberToken, { query: 'is agaci', filter: { property: 'object', value: 'page' } });
    const hit = out.results.find((r: { id: string }) => r.id === page);
    expect(hit).toMatchObject({ object: 'page', id: page, url: `${ORIGIN}/p/${page}`, in_trash: false, parent: { type: 'workspace', workspace: true } });
    expect(hit.properties.title.title[0].plain_text).toBe('İş Ağacı Planı');
  });

  it('a page the token cannot see is never returned (query and the empty-query list)', async () => {
    const secret = await insertPage({ title: 'Gizli Fener Notu', createdBy: owner.id, privateOf: owner.id });
    const seen = await insertPage({ title: 'Açık Fener Notu', createdBy: owner.id, teamspace: genel });
    const found = await search(memberToken, { query: 'fener notu' });
    expect(found.results.map((r: { id: string }) => r.id)).toEqual([seen]);
    // The empty query lists recent pages: newest first, the hidden one nowhere.
    const recent = await search(memberToken, { page_size: 50 });
    const ids = recent.results.map((r: { id: string }) => r.id);
    expect(ids[0]).toBe(seen);
    expect(ids).not.toContain(secret);
    // A row of a database the token cannot see names no database (workspace parent).
    expect(JSON.stringify(recent)).not.toContain('Gizli');
  });

  it('page_size 100 answers 50 results and has_more', async () => {
    const ts = await createTeamspace(owner, 'Sayfalama alanı', 'open');
    for (let i = 0; i < 60; i++) await insertPage({ title: `Sayfalama ${i}`, createdBy: owner.id, teamspace: ts });
    const first = await search(memberToken, { query: 'sayfalama', page_size: 100 });
    expect(first.results).toHaveLength(50);
    expect(first.has_more).toBe(true);
    expect(typeof first.next_cursor).toBe('string');
    const second = await search(memberToken, { query: 'sayfalama', page_size: 100, start_cursor: first.next_cursor });
    expect(second.results).toHaveLength(10);
    expect(second.has_more).toBe(false);
    expect(second.next_cursor).toBeNull();
    expect(new Set([...first.results, ...second.results].map((r: { id: string }) => r.id)).size).toBe(60);
    // The empty-query list pages the same way.
    const recent = await search(memberToken, { page_size: 100 });
    expect(recent.results).toHaveLength(50);
    expect(recent.has_more).toBe(true);
    const next = await search(memberToken, { page_size: 100, start_cursor: recent.next_cursor });
    expect(new Set([...recent.results, ...next.results].map((r: { id: string }) => r.id)).size).toBe(recent.results.length + next.results.length);
  });

  it('a 2-character CJK query finds a page; a 2-letter Latin query answers an empty list', async () => {
    const page = await insertPage({ title: '東京 計画', createdBy: owner.id, teamspace: genel });
    const cjk = await search(memberToken, { query: '東京' });
    expect(cjk.results.map((r: { id: string }) => r.id)).toContain(page);
    expect(await search(memberToken, { query: 'ab' })).toMatchObject({ object: 'list', results: [], next_cursor: null, has_more: false });
  });

  it('sort by last_edited_time ascending orders the matches; a malformed body → 400 validation_error', async () => {
    const a = await insertPage({ title: 'Sıralı kayıt bir', createdBy: owner.id, teamspace: genel });
    const b = await insertPage({ title: 'Sıralı kayıt iki', createdBy: owner.id, teamspace: genel });
    await e.DB.batch([
      e.DB.prepare('UPDATE pages SET edited_at = 2000 WHERE id = ?').bind(a),
      e.DB.prepare('UPDATE pages SET edited_at = 1000 WHERE id = ?').bind(b),
    ]);
    const asc = await search(memberToken, { query: 'sirali kayit', sort: { timestamp: 'last_edited_time', direction: 'ascending' } });
    expect(asc.results.map((r: { id: string }) => r.id)).toEqual([b, a]);
    const desc = await search(memberToken, { query: 'sirali kayit', sort: { timestamp: 'last_edited_time', direction: 'descending' } });
    expect(desc.results.map((r: { id: string }) => r.id)).toEqual([a, b]);
    await notionError(await v1('POST', '/v1/search', memberToken, { filter: { property: 'object', value: 'database' } }), 400, 'validation_error', 'invalid_request');
    await notionError(await v1('POST', '/v1/search', memberToken, { page_size: 0 }), 400, 'validation_error', 'invalid_request');
  });

  it('a template and the pages under it never appear (P7-R57)', async () => {
    const { id: db } = await newDb(owner, 'Şablonlu tablo', [], [[member, 'edit']]);
    const res = await send('POST', `/api/databases/${db}/templates`, owner, { title: 'Yıldız şablonu' });
    expect(res.status, await res.clone().text()).toBe(201);
    const recent = await search(memberToken, { page_size: 50 });
    expect(JSON.stringify(recent)).not.toContain('Yıldız şablonu');
    expect((await search(memberToken, { query: 'yildiz sablonu' })).results).toEqual([]);
  });

  it('needs read_content', async () => {
    const token = await mint(member, 'Yorum okur', ['read_comments']);
    await notionError(await v1('POST', '/v1/search', token, {}), 403, 'restricted_resource', 'capability_missing');
  });
});

describe('/v1/comments', () => {
  it('POST a page comment, reply by discussion_id, GET lists both with the same discussion_id', async () => {
    const page = await pageFor([[member, 'comment']]);
    const first = await ok(await v1('POST', '/v1/comments', memberToken, { parent: { page_id: page }, rich_text: rich('İlk not') }));
    expect(first).toMatchObject({
      object: 'comment', parent: { type: 'page_id', page_id: page }, created_by: { object: 'user', id: member.id },
      display_name: { type: 'user', resolved_name: expect.any(String) },
    });
    expect(first.rich_text.map((t: { plain_text: string }) => t.plain_text).join('')).toBe('İlk not');
    const second = await ok(await v1('POST', '/v1/comments', memberToken, { discussion_id: first.discussion_id, rich_text: rich('Cevap') }));
    expect(second.discussion_id).toBe(first.discussion_id);
    const list = await ok(await v1('GET', `/v1/comments?block_id=${page}`, memberToken));
    expect(list).toMatchObject({ object: 'list', type: 'comment', has_more: false, next_cursor: null });
    expect(list.results.map((c: { id: string }) => c.id)).toEqual([first.id, second.id]);
    expect(new Set(list.results.map((c: { discussion_id: string }) => c.discussion_id))).toEqual(new Set([first.discussion_id]));
    expect(list.results[0].resolved).toBe(false);
    // Undashed ids (as Notion writes them) read the same.
    const undashed = await ok(await v1('GET', `/v1/comments?block_id=${page.replace(/-/g, '')}`, memberToken));
    expect(undashed.results).toHaveLength(2);
    // The author by id and current name, never by email (test names hold the address: strip the name first).
    expect(list.results[0].display_name.resolved_name).toBe(`Kişi member@v1search.test`);
    expect(JSON.stringify(list.results.map((r: { display_name: unknown }) => ({ ...r, display_name: null })))).not.toContain('@v1search.test');
  });

  it('resolved threads are listed only with include_resolved=true, open threads first', async () => {
    const page = await pageFor([[member, 'comment']]);
    const t1 = await sessionThread(member, page, { anchor: 'page' }, 'Bir');
    const t2 = await sessionThread(member, page, { anchor: 'page' }, 'İki');
    expect((await send('POST', `/api/pages/${page}/threads/${t1.id}/resolve`, member)).status).toBe(200);
    const open = await ok(await v1('GET', `/v1/comments?block_id=${page}`, memberToken));
    expect(open.results.map((c: { discussion_id: string }) => c.discussion_id)).toEqual([t2.id]);
    const all = await ok(await v1('GET', `/v1/comments?block_id=${page}&include_resolved=true`, memberToken));
    expect(all.results.map((c: { discussion_id: string; resolved: boolean }) => [c.discussion_id, c.resolved])).toEqual([[t2.id, false], [t1.id, true]]);
  });

  it('page_size pages through the comments with start_cursor', async () => {
    const page = await pageFor([[member, 'comment']]);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await sessionThread(member, page, { anchor: 'page' }, `Yorum ${i}`)).comments[0]!.id);
    const a = await ok(await v1('GET', `/v1/comments?block_id=${page}&page_size=2`, memberToken));
    expect(a.results).toHaveLength(2);
    expect(a.has_more).toBe(true);
    const b = await ok(await v1('GET', `/v1/comments?block_id=${page}&page_size=2&start_cursor=${a.next_cursor}`, memberToken));
    const c = await ok(await v1('GET', `/v1/comments?block_id=${page}&page_size=2&start_cursor=${b.next_cursor}`, memberToken));
    expect([...a.results, ...b.results, ...c.results].map((x: { id: string }) => x.id)).toEqual(ids);
    expect(c.has_more).toBe(false);
  });

  it('GET /v1/comments?block_id=<leaf paragraph with a thread> lists it; a leaf block with no thread → an empty list', async () => {
    const page = await pageFor([[member, 'comment'], [owner, 'full']]);
    const [withThread, without] = [crypto.randomUUID(), crypto.randomUUID()];
    expect((await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks: [para('Birinci', withThread), para('İkinci', without)] })).status).toBe(200);
    const t = await sessionThread(member, page, { anchor: 'block', block: withThread }, 'Bloğa not');
    const listed = await ok(await v1('GET', `/v1/comments?block_id=${withThread}`, memberToken));
    expect(listed.results).toHaveLength(1);
    expect(listed.results[0]).toMatchObject({ id: t.comments[0]!.id, discussion_id: t.id, parent: { type: 'block_id', block_id: withThread } });
    expect((await ok(await v1('GET', `/v1/comments?block_id=${without}`, memberToken))).results).toEqual([]);
    // The page lists its block threads too.
    expect((await ok(await v1('GET', `/v1/comments?block_id=${page}`, memberToken))).results.map((c: { id: string }) => c.id)).toEqual([t.comments[0]!.id]);
  });

  it('hidden and missing look the same: a page or block the token cannot see lists nothing, as an unknown id', async () => {
    const hidden = await pageFor([[owner, 'full']]);
    const block = crypto.randomUUID();
    expect((await send('PUT', `/api/pages/${hidden}/content`, owner, { mode: 'replace', blocks: [para('Gizli', block)] })).status).toBe(200);
    await sessionThread(owner, hidden, { anchor: 'page' }, 'Gizli sayfa yorumu');
    await sessionThread(owner, hidden, { anchor: 'block', block }, 'Gizli blok yorumu');
    const answers = await Promise.all([hidden, block, crypto.randomUUID()].map(async (id) => {
      const res = await v1('GET', `/v1/comments?block_id=${id}`, memberToken);
      return { status: res.status, body: { ...(await res.json() as Record<string, unknown>) } };
    }));
    expect(answers[0]).toEqual(answers[2]);
    expect(answers[1]).toEqual(answers[2]);
    expect(answers[2]).toMatchObject({ status: 200, body: { results: [] } });
  });

  it('GET needs read_comments; a missing block_id → 400', async () => {
    const page = await pageFor([[member, 'comment']]);
    const token = await mint(member, 'Salt içerik', ['read_content']);
    await notionError(await v1('GET', `/v1/comments?block_id=${page}`, token), 403, 'restricted_resource', 'capability_missing');
    await notionError(await v1('GET', '/v1/comments', memberToken), 400, 'validation_error', 'invalid_request');
  });

  it("a token comment stores via 't:<id>'", async () => {
    const page = await pageFor([[member, 'comment']]);
    const c = await ok(await v1('POST', '/v1/comments', memberToken, { parent: { page_id: page }, rich_text: rich('Anahtarla') }));
    expect(await viaOf(c.id)).toBe(`t:${memberTokenId}`);
  });

  it("an OAuth comment stores via 'o:<id>'", async () => {
    const page = await pageFor([[member, 'comment']]);
    const me: AuthUser = { id: member.id, email: 'member@v1search.test', name: 'Üye', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'oauth', connection: { id: 'o:grant-test-1', label: 'Claude — OAuth' } };
    const out = await runTool({ db: e.DB, me, origin: ORIGIN, env: e, waitUntil: () => {} }, 'create-comment', { page, markdown: 'OAuth ile' });
    expect(out.isError, out.content[0]!.text).toBe(false);
    expect(await viaOf(JSON.parse(out.content[0]!.text).id)).toBe('o:grant-test-1');
  });

  it('a session comment stores via NULL', async () => {
    const page = await pageFor([[member, 'comment']]);
    const t = await sessionThread(member, page);
    expect(await viaOf(t.comments[0]!.id)).toBeNull();
  });

  it('the comment notification names the connection', async () => {
    const page = await pageFor([[member, 'comment'], [owner, 'full']]);
    const c = await ok(await v1('POST', '/v1/comments', memberToken, { parent: { page_id: page }, rich_text: rich('Sahibe haber') }));
    const inbox = (await (await send('GET', '/api/inbox', owner)).json()) as { items: { comment_id: string; actor: { id: string; via: string | null } }[] };
    const item = inbox.items.find((i) => i.comment_id === c.id);
    expect(item?.actor).toMatchObject({ id: member.id, via: 'Atlas' });
    // A session comment names no connection.
    const t = await sessionThread(member, page, { anchor: 'page' }, 'Tarayıcıdan');
    const again = (await (await send('GET', '/api/inbox', owner)).json()) as typeof inbox;
    expect(again.items.find((i) => i.comment_id === t.comments[0]!.id)?.actor.via).toBeNull();
  });

  it("PATCH another person's comment → 403 restricted_resource; the author's PATCH and DELETE work", async () => {
    const page = await pageFor([[member, 'comment'], [owner, 'full']]);
    const theirs = await sessionThread(owner, page, { anchor: 'page' }, 'Sahibin yorumu');
    await notionError(await v1('PATCH', `/v1/comments/${theirs.comments[0]!.id}`, memberToken, { rich_text: rich('Değiştir') }), 403, 'restricted_resource', 'forbidden');
    const mine = await ok(await v1('POST', '/v1/comments', memberToken, { parent: { page_id: page }, rich_text: rich('Benim') }));
    const edited = await ok(await v1('PATCH', `/v1/comments/${mine.id}`, memberToken, { rich_text: rich('Benim, düzeltildi') }));
    expect(edited.rich_text.map((t: { plain_text: string }) => t.plain_text).join('')).toBe('Benim, düzeltildi');
    const gone = await ok(await v1('DELETE', `/v1/comments/${mine.id}`, memberToken));
    expect(gone).toMatchObject({ object: 'comment', id: mine.id, deleted: true });
    const list = await ok(await v1('GET', `/v1/comments?block_id=${page}`, memberToken));
    expect(list.results.map((x: { id: string }) => x.id)).toEqual([theirs.comments[0]!.id]);
  });

  it('a read_content token cannot POST comments (restricted_resource, ernation_code capability_missing)', async () => {
    const page = await pageFor([[member, 'comment']]);
    const token = await mint(member, 'Okur', ['read_content', 'read_comments']);
    await notionError(await v1('POST', '/v1/comments', token, { parent: { page_id: page }, rich_text: rich('Yazamam') }), 403, 'restricted_resource', 'capability_missing');
  });

  it('a comment on a page the token cannot see → 404, as on an unknown page; an unknown or hidden discussion or comment too', async () => {
    const hidden = await pageFor([[owner, 'full']]);
    await notionError(await v1('POST', '/v1/comments', memberToken, { parent: { page_id: hidden }, rich_text: rich('x') }), 404, 'object_not_found', 'page_not_found');
    await notionError(await v1('POST', '/v1/comments', memberToken, { parent: { page_id: crypto.randomUUID() }, rich_text: rich('x') }), 404, 'object_not_found', 'page_not_found');
    const t = await sessionThread(owner, hidden, { anchor: 'page' }, 'Gizli');
    await notionError(await v1('POST', '/v1/comments', memberToken, { discussion_id: t.id, rich_text: rich('x') }), 404, 'object_not_found', 'thread_not_found');
    await notionError(await v1('POST', '/v1/comments', memberToken, { discussion_id: crypto.randomUUID(), rich_text: rich('x') }), 404, 'object_not_found', 'thread_not_found');
    await notionError(await v1('PATCH', `/v1/comments/${t.comments[0]!.id}`, memberToken, { rich_text: rich('x') }), 404, 'object_not_found', 'comment_not_found');
    await notionError(await v1('PATCH', `/v1/comments/${crypto.randomUUID()}`, memberToken, { rich_text: rich('x') }), 404, 'object_not_found', 'comment_not_found');
    await notionError(await v1('DELETE', `/v1/comments/${t.comments[0]!.id}`, memberToken), 404, 'object_not_found', 'comment_not_found');
  });

  it('a mention of a page the token cannot see reads as a placeholder, and a new one is refused', async () => {
    const page = await pageFor([[member, 'comment'], [owner, 'full']]);
    const hidden = await insertPage({ title: 'Kasa Şifreleri', createdBy: owner.id, privateOf: owner.id });
    const res = await send('POST', `/api/pages/${page}/threads`, owner, {
      initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Bak: ', styles: {} }, { type: 'mention', props: { kind: 'page', id: hidden, label: 'Kasa Şifreleri', date: '' } }] }] },
      metadata: { anchor: 'page' },
    });
    expect(res.status).toBe(200);
    const list = await ok(await v1('GET', `/v1/comments?block_id=${page}`, memberToken));
    const text = JSON.stringify(list);
    expect(text).not.toContain(hidden);
    expect(text).not.toContain('Kasa');
    expect(list.results[0].rich_text.map((t: { plain_text: string }) => t.plain_text).join('')).toBe('Bak: Erişilemeyen sayfa');
    const refusedRes = await v1('POST', '/v1/comments', memberToken, { parent: { page_id: page }, rich_text: [{ type: 'mention', mention: { type: 'page', page: { id: hidden } } }] });
    expect(refusedRes.status).toBe(409);
    expect(((await refusedRes.json()) as { ernation_code: string }).ernation_code).toBe('hidden_reference_changed');
  });

  it('comments under a template read as missing (P7-R57)', async () => {
    const { id: db } = await newDb(owner, 'Şablon yorum tablosu', [], [[member, 'edit']]);
    const created = await send('POST', `/api/databases/${db}/templates`, owner, { title: 'Yorumlu şablon' });
    expect(created.status).toBe(201);
    const tpl = ((await created.json()) as { template: { id: string } }).template.id;
    await sessionThread(owner, tpl, { anchor: 'page' }, 'Şablonda yorum');
    expect((await ok(await v1('GET', `/v1/comments?block_id=${tpl}`, memberToken))).results).toEqual([]);
    await notionError(await v1('POST', '/v1/comments', memberToken, { parent: { page_id: tpl }, rich_text: rich('x') }), 404, 'object_not_found', 'page_not_found');
  });
});

describe('the capability table names the /v1 routes (P7-R51)', () => {
  it('each Task 6 route has its own row', async () => {
    const { apiCapabilityRow } = await import('../src/v1/api-capability');
    const id = crypto.randomUUID();
    expect(apiCapabilityRow('POST', '/v1/search')?.caps).toEqual(['read_content']);
    expect(apiCapabilityRow('GET', '/v1/comments')?.caps).toEqual(['read_comments']);
    expect(apiCapabilityRow('POST', '/v1/comments')?.caps).toEqual(['insert_comments']);
    expect(apiCapabilityRow('PATCH', `/v1/comments/${id}`)?.caps).toEqual(['insert_comments']);
    expect(apiCapabilityRow('DELETE', `/v1/comments/${id}`)?.caps).toEqual(['insert_comments']);
  });
});

describe('read cost (spec §12)', () => {
  /** rows_read and D1 calls of one /v1 call (the door's token lookup included; the room's own batch is not). */
  async function cost(method: string, path: string, body?: unknown) {
    const counted = countingDb(env.DB);
    const ctx = createExecutionContext();
    const req = new Request(ORIGIN + path, {
      method,
      headers: { authorization: `Bearer ${memberToken}`, 'notion-version': V, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const res = await app.fetch(req, { ...env, DB: counted.db } as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status, await res.clone().text()).toBe(200);
    return { reads: counted.rowsRead(), calls: counted.calls(), body: (await res.json()) as any };
  }

  it('a search, the recent list and a comments read stay bounded with 400 matching pages and 90 comments', async () => {
    const ts = await createTeamspace(owner, 'Ölçüm alanı', 'open');
    for (let i = 0; i < 400; i++) await insertPage({ title: `Ölçüm kaydı ${i}`, createdBy: owner.id, teamspace: ts });
    const page = await pageFor([[member, 'comment']], 'Ölçülen yorumlar');
    for (let t = 0; t < 30; t++) {
      const th = await sessionThread(member, page, { anchor: 'page' }, `Dizi ${t}`);
      for (let r = 0; r < 2; r++) {
        const res = await send('POST', `/api/pages/${page}/threads/${th.id}/comments`, member, { comment: { body: commentBody(`Cevap ${r}`) } });
        expect(res.status).toBe(200);
      }
    }
    const found = await cost('POST', '/v1/search', { query: 'olcum kaydi', page_size: 100 });
    expect(found.body.results).toHaveLength(50);
    const recent = await cost('POST', '/v1/search', { page_size: 100 });
    const sources = await cost('POST', '/v1/search', { filter: { property: 'object', value: 'data_source' } });
    const comments = await cost('GET', `/v1/comments?block_id=${page}`);
    expect(comments.body.results).toHaveLength(90);
    const posted = await cost('POST', '/v1/comments', { parent: { page_id: page }, rich_text: rich('Ölçülen yorum') });
    const out = Object.fromEntries(Object.entries({ found, recent, sources, comments, posted }).map(([k, v]) => [k, { reads: v.reads, calls: v.calls }]));
    console.log('v1 rows_read', JSON.stringify(out));
    // A search reads its ~50 FTS matches and the pages it answers, plus the reader's ACLs.
    expect(found.reads).toBeLessThan(500);
    expect(found.calls).toBe(2);
    // The recent list reads one page through its keyset index (P7-R80), not every visible page.
    expect(recent.calls).toBe(2);
    expect(recent.reads).toBeLessThan(800);
    expect(sources.reads).toBeLessThan(300);
    expect(comments.calls).toBe(2);
    expect(comments.reads).toBeLessThan(600);
    expect(posted.calls).toBe(2);
  });
});

describe('review round 1', () => {
  const b64 = (v: unknown) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(v)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const texts = (rt: { plain_text: string }[]) => rt.map((t) => t.plain_text).join('');

  it("I1, P7-R86: an agent connection has its own 200-per-hour budget, apart from the person's browser budget (both ways)", async () => {
    const page = await pageFor([[member, 'comment'], [owner, 'full']], 'Bütçeli yorumlar');
    const mine = await insertPage({ title: 'Üyenin paylaştığı', createdBy: member.id, privateOf: member.id });
    const fresh = async (tag: string) => newUser(owner, `${tag}-${crypto.randomUUID().slice(0, 8)}@v1search.test`, 'member');
    const toOwner = async () => (await e.DB.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE page_id = ? AND user_id = ? AND via IS NOT 'dolgu'`).bind(page, owner.id).first<number>('n'))!;
    const sharedWith = async (who: Who) => (await e.DB.prepare(`SELECT via FROM notifications WHERE user_id = ? AND kind = 'share'`).bind(who.id).all<{ via: string | null }>()).results;
    const share = (who: Who, auth?: string) =>
      send('PUT', `/api/pages/${mine}/share`, auth ? null : member, { principal: `u:${who.id}`, level: 'view' }, auth ? { authorization: `Bearer ${auth}` } : {});
    /** 200 notifications of the member's in the last hour: through `via` (a connection) or from the browser (null). */
    const fill = (via: string | null) =>
      e.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
         INSERT INTO notifications (id, user_id, kind, page_id, thread_id, comment_id, actor_id, snippet, created_at, read_at, archived_at, via)
         SELECT lower(hex(randomblob(16))), ?1, ?2, 'dolgu-sayfa', ?3, ?3, ?4, '', ?5, ?5, ?5, ?6 FROM n`,
      ).bind(owner.id, via === null ? 'mention' : 'comment', via === null ? null : 'dolgu', member.id, Date.now(), via).run();
    const unfill = () => e.DB.prepare(`DELETE FROM notifications WHERE page_id = 'dolgu-sayfa'`).run();
    const other = await mint(member, 'İkinci ajan');
    const otherId = await tokenIdOf(other);

    // An agent comment's notifications carry its connection.
    const first = await ok(await v1('POST', '/v1/comments', memberToken, { parent: { page_id: page }, rich_text: rich('Bütçeden') }));
    expect(await e.DB.prepare('SELECT via FROM notifications WHERE comment_id = ?').bind(first.id).first<string>('via')).toBe(`t:${memberTokenId}`);

    // 1. This connection's hour is full: its comments land and notify nobody…
    await fill(`t:${memberTokenId}`);
    let before = await toOwner();
    const over = await ok(await v1('POST', '/v1/comments', memberToken, { parent: { page_id: page }, rich_text: rich('Bütçe doldu') }));
    expect(await viaOf(over.id)).toBe(`t:${memberTokenId}`);
    expect(await toOwner()).toBe(before);
    // …while another connection of the same person, an OAuth one, the person's browser comment and
    // the person's own browser share still notify.
    await ok(await v1('POST', '/v1/comments', other, { parent: { page_id: page }, rich_text: rich('Öteki anahtar') }));
    expect(await toOwner()).toBe(before + 1);
    const me: AuthUser = { id: member.id, email: 'member@v1search.test', name: 'Üye', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'oauth', connection: { id: 'o:grant-budget', label: 'Claude — OAuth' } };
    const mcpOut = await runTool({ db: e.DB, me, origin: ORIGIN, env: e, waitUntil: () => {} }, 'create-comment', { page, markdown: 'MCP ayrı bütçe' });
    expect(mcpOut.isError, mcpOut.content[0]!.text).toBe(false);
    expect(await toOwner()).toBe(before + 2);
    await sessionThread(member, page, { anchor: 'page' }, 'Tarayıcıdan');
    expect(await toOwner()).toBe(before + 3);
    const a = await fresh('a');
    expect((await share(a)).status).toBe(200);
    expect(await sharedWith(a)).toEqual([{ via: null }]);
    await unfill();

    // 2. The person's browser hour is full: their browser share is dropped, but agents keep their own budget.
    await fill(null);
    const b = await fresh('b');
    expect((await share(b)).status).toBe(200);
    expect(await sharedWith(b)).toEqual([]);
    before = await toOwner();
    await ok(await v1('POST', '/v1/comments', memberToken, { parent: { page_id: page }, rich_text: rich('Ajan bütçesi ayrı') }));
    expect(await toOwner()).toBe(before + 1);
    const c = await fresh('c');
    expect((await share(c, other)).status).toBe(200);
    expect(await sharedWith(c)).toEqual([{ via: `t:${otherId}` }]);
    await unfill();
  });

  it('F6: the Inbox names the connection from the comment row, also after the token or grant row is gone', async () => {
    const page = await pageFor([[member, 'comment'], [owner, 'full']], 'Etiketli yorumlar');
    const token = await mint(member, 'Silinecek ajan');
    const c = await ok(await v1('POST', '/v1/comments', token, { parent: { page_id: page }, rich_text: rich('Etiket kalsın') }));
    expect(await e.DB.prepare('SELECT via_label FROM comments WHERE id = ?').bind(c.id).first<string>('via_label')).toBe('Silinecek ajan');
    await e.DB.prepare('DELETE FROM api_tokens WHERE token_hash = ?').bind(await sha256Hex(token)).run();
    const inbox = (await (await send('GET', '/api/inbox', owner)).json()) as { items: { comment_id: string; actor: { via: string | null } }[] };
    expect(inbox.items.find((i) => i.comment_id === c.id)?.actor.via).toBe('Silinecek ajan');
  });

  it('F3: /v1 comments never show a hidden page through a link (URL, bare or undashed id as its text); the placeholder writes back unchanged', async () => {
    const page = await pageFor([[member, 'comment'], [owner, 'full']], 'Bağlantılı yorumlar');
    const secret = await insertPage({ title: 'Paylaşılıp geri alınan', createdBy: owner.id, privateOf: owner.id });
    expect((await send('PUT', `/api/pages/${secret}/share`, owner, { principal: `u:${member.id}`, level: 'view' })).status).toBe(200);
    const url = `${ORIGIN}/p/${secret}`;
    const link = (href: string, text: string) => ({ type: 'text', text: { content: text, link: { url: href } } });
    const made = await ok(await v1('POST', '/v1/comments', memberToken, {
      parent: { page_id: page },
      rich_text: [{ type: 'text', text: { content: 'A ' } }, link(url, url), { type: 'text', text: { content: ' B ' } }, link(`/p/${secret}`, `kimlik ${secret}`),
        { type: 'text', text: { content: ' C ' } }, link(url, secret.replace(/-/g, '').toUpperCase()), { type: 'text', text: { content: ' D ' } }, link(url, 'şu sayfa')],
    }));
    expect((await send('DELETE', `/api/pages/${secret}/share/u:${member.id}`, owner)).status).toBe(200);
    const list = await ok(await v1('GET', `/v1/comments?block_id=${page}`, memberToken));
    const shown = list.results.find((r: { id: string }) => r.id === made.id);
    const text = JSON.stringify(shown);
    expect(text.toLowerCase()).not.toContain(secret);
    expect(text.toLowerCase()).not.toContain(secret.replace(/-/g, ''));
    expect(texts(shown.rich_text)).toBe('A Erişilemeyen sayfa B Erişilemeyen sayfa C Erişilemeyen sayfa D şu sayfa');
    // Sending the placeholders back as read keeps every hidden link as stored.
    const edited = shown.rich_text.map((t: { plain_text: string; $hidden?: number }) => (t.$hidden === undefined && t.plain_text === 'A ' ? { ...t, text: { content: 'A2 ', link: null }, plain_text: 'A2 ' } : t));
    const res = await v1('PATCH', `/v1/comments/${made.id}`, memberToken, { rich_text: edited });
    expect(res.status, await res.clone().text()).toBe(200);
    const stored = JSON.parse((await e.DB.prepare('SELECT body FROM comments WHERE id = ?').bind(made.id).first<string>('body'))!);
    const runs = stored.flatMap((b: { content: unknown[] }) => b.content) as { type: string; href?: string; text?: string; content?: { text: string }[] }[];
    expect(runs[0]).toMatchObject({ type: 'text', text: 'A2 ' });
    expect(runs.filter((r) => r.type === 'link').map((r) => [r.href, r.content![0]!.text])).toEqual([
      [url, url], [`/p/${secret}`, `kimlik ${secret}`], [url, secret.replace(/-/g, '').toUpperCase()], [url, 'şu sayfa'],
    ]);
  });

  it('F4: MCP search snippets never show the address or id of a page the caller cannot see', async () => {
    const secret = await insertPage({ title: 'Gizli bütçe planı', createdBy: owner.id, privateOf: owner.id });
    const open = await insertPage({ title: 'Açık hedef sayfa', createdBy: owner.id, teamspace: genel });
    const page = await insertPage({ title: 'Kaynak notlar', createdBy: owner.id, teamspace: genel });
    const body = `mandalinaözeti ${ORIGIN}/p/${secret} ve ${secret.replace(/-/g, '')} ile ${ORIGIN}/p/${open}`;
    await e.DB.prepare('UPDATE pages SET content_text = ?2, search_body = ?3 WHERE id = ?1').bind(page, body, body.toLowerCase().replace(/ö/g, 'o')).run();
    const me: AuthUser = { id: member.id, email: 'member@v1search.test', name: 'Üye', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: `t:${memberTokenId}`, label: 'Atlas' } };
    const out = await runTool({ db: e.DB, me, origin: ORIGIN, env: e, waitUntil: () => {} }, 'search', { query: 'mandalinaozeti' });
    expect(out.isError, out.content[0]!.text).toBe(false);
    const hit = JSON.parse(out.content[0]!.text).results.find((r: { id: string }) => r.id === page);
    expect(hit.hit).toBe('body');
    expect(hit.snippet.toLowerCase()).not.toContain(secret);
    expect(hit.snippet.toLowerCase()).not.toContain(secret.replace(/-/g, ''));
    expect(hit.snippet).toContain('Erişilemeyen sayfa');
    expect(hit.snippet).toContain(`${ORIGIN}/p/${open}`);
    // An access token reading /api/search gets the same snippet masking.
    const res = await SELF.fetch(`${ORIGIN}/api/search`, { method: 'POST', headers: { authorization: `Bearer ${memberToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ q: 'mandalinaozeti' }) });
    expect((await res.text()).toLowerCase()).not.toContain(secret);
  });

  it('F5: a search cursor at a template, trashed or hidden page answers like one at an unknown id', async () => {
    const { id: db } = await newDb(owner, 'İmleç şablon tablosu', [], [[member, 'edit']]);
    const tpl = ((await (await send('POST', `/api/databases/${db}/templates`, owner, { title: 'İmleç kayıt şablonu' })).json()) as { template: { id: string } }).template.id;
    for (let i = 0; i < 3; i++) await insertPage({ title: `İmleç kayıt ${i}`, createdBy: owner.id, teamspace: genel });
    const trashed = await insertPage({ title: 'İmleç kayıt çöpte', createdBy: owner.id, teamspace: genel });
    await e.DB.prepare('UPDATE pages SET trashed_at = 1 WHERE id = ?').bind(trashed).run();
    const hidden = await insertPage({ title: 'İmleç kayıt gizli', createdBy: owner.id, privateOf: owner.id });
    const at = async (id: string) => {
      const res = await v1('POST', '/v1/search', memberToken, { query: 'imlec kayit', start_cursor: b64({ p: 1, id }) });
      return { status: res.status, results: ((await res.json()) as { results?: { id: string }[] }).results?.map((r) => r.id) ?? null };
    };
    const unknown = await at(crypto.randomUUID());
    for (const id of [tpl, trashed, hidden]) expect(await at(id), id).toEqual(unknown);
  });

  it("F7: a data source's relation to a database the token cannot see names neither it nor its data source", async () => {
    const { id: hiddenDb } = await newDb(owner, 'Gizli hedef tablo', []);
    const { id: seenDb } = await newDb(owner, 'Görünen kaynak tablo', [], [[member, 'view']]);
    const s = await send('PATCH', `/api/databases/${seenDb}/schema`, owner, { ops: [{ op: 'add', property: { name: 'Gizli bağ', type: 'relation', config: { target: hiddenDb } } }] });
    expect(s.status, await s.clone().text()).toBe(200);
    const out = await search(memberToken, { query: 'gorunen kaynak', filter: { property: 'object', value: 'data_source' } });
    const ds = out.results.find((r: { id: string }) => r.id === seenDb);
    expect(ds.properties['Gizli bağ']).toMatchObject({ type: 'relation', relation: { type: 'single_property' } });
    expect(JSON.stringify(out)).not.toContain(hiddenDb);
    // The owner, who sees both, reads the target.
    const mine = await search(await mint(owner, 'Sahip araması'), { query: 'gorunen kaynak', filter: { property: 'object', value: 'data_source' } });
    expect(mine.results.find((r: { id: string }) => r.id === seenDb).properties['Gizli bağ'].relation.database_id).toBe(hiddenDb);
  });

  it('I2: the recent list pages by its keyset index: the 2nd and the 10th page read about one page each, not every visible page', async () => {
    const ts = await createTeamspace(owner, 'Sayfalı yakın alan', 'open');
    // 3,000 visible pages in one statement (edited one millisecond apart, the newest first).
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
       SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
              ?1, 'teamspace', 'teamspace', ?1, 't:' || ?1, 'Yakın ' || i, 'yakin ' || i, '', 'a' || printf('%05d', i), ?2, ?3 + i, ?2, ?3 + i FROM n`,
    ).bind(ts, owner.id, Date.now() + 1_000_000).run();
    const visible = (await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE trashed_at IS NULL').first<number>('n'))!;
    expect(visible).toBeGreaterThan(3000);
    const seen = new Set<string>();
    let cursor: string | null = null;
    const reads: number[] = [];
    for (let n = 1; n <= 10; n++) {
      const counted = countingDb(env.DB);
      const ctx = createExecutionContext();
      const req = new Request(`${ORIGIN}/v1/search`, {
        method: 'POST',
        headers: { authorization: `Bearer ${memberToken}`, 'notion-version': V, 'content-type': 'application/json' },
        body: JSON.stringify({ page_size: 20, ...(cursor ? { start_cursor: cursor } : {}) }),
      });
      const res = await app.fetch(req, { ...env, DB: counted.db } as never, ctx);
      await waitOnExecutionContext(ctx);
      const body = (await res.json()) as { results: { id: string }[]; next_cursor: string | null; has_more: boolean };
      expect(res.status).toBe(200);
      expect(body.results).toHaveLength(20);
      for (const r of body.results) {
        expect(seen.has(r.id)).toBe(false);
        seen.add(r.id);
      }
      reads.push(counted.rowsRead());
      cursor = body.next_cursor;
    }
    console.log('recent rows_read per page', JSON.stringify(reads));
    // One page: ≤ 21 index entries per ACL and kind, the 20 pages answered and the reader's ACLs (this
    // member holds ~40 ACLs from the file's shared pages), never the 3,000+ visible pages; and the 10th
    // page costs what the 2nd does.
    expect(reads[1]).toBeLessThan(800);
    expect(reads[9]).toBeLessThan(800);
    expect(Math.abs(reads[9]! - reads[1]!)).toBeLessThan(50);
  });
});

describe('review round 3: the empty-query keyset cursor (N1)', () => {
  const b64 = (v: unknown) => btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(v)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  /** Later than any other page of this file: the tie group comes first (descending) or alone (ascending from just before it). */
  const T = Date.now() + 5_000_000_000;
  const tie: string[] = [];
  const dbs: string[] = [];
  const excluded: Record<'template' | 'trashed' | 'row', string> = { template: '', trashed: '', row: '' };

  /**
   * The list from `start`, `page_size` 20, to its end or for at most `max` calls (the rest of the file's
   * workspace holds thousands of older pages): the ids in order and how many calls.
   */
  async function walk(body: Record<string, unknown>, start?: string, max = 400) {
    const ids: string[] = [];
    let cursor: string | null | undefined = start;
    let calls = 0;
    do {
      const out = await search(memberToken, { page_size: 20, ...body, ...(cursor ? { start_cursor: cursor } : {}) });
      ids.push(...out.results.map((r: { id: string }) => r.id));
      cursor = out.next_cursor;
      calls++;
    } while (cursor && calls < max);
    return { ids, calls };
  }

  beforeAll(async () => {
    // 120 pages at one edited_at in two ACLs: 60 in the open teamspace, 60 under a page with its own ACL.
    const own = await pageFor([[member, 'view']], 'Bağ kökü');
    for (let i = 0; i < 60; i++) tie.push(await insertPage({ title: `Eşit ${i}`, createdBy: owner.id, teamspace: genel }));
    for (let i = 0; i < 60; i++) tie.push(await insertPage({ title: `Eşit alt ${i}`, createdBy: owner.id, parent: own }));
    expect(new Set((await e.DB.prepare(`SELECT acl_id FROM pages WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(tie)).all<{ acl_id: string }>()).results.map((r) => r.acl_id)).size).toBe(2);
    // Two databases at the same time; a template, a trashed page and a row too, which the list never shows.
    for (const name of ['Eşit tablo 1', 'Eşit tablo 2']) dbs.push((await newDb(owner, name, [], [[member, 'edit']])).id);
    const tpl = await send('POST', `/api/databases/${dbs[0]}/templates`, owner, { title: 'Eşit şablon' });
    excluded.template = ((await tpl.json()) as { template: { id: string } }).template.id;
    excluded.trashed = await insertPage({ title: 'Eşit çöpte', createdBy: owner.id, teamspace: genel });
    const made = await send('POST', `/api/databases/${dbs[0]}/rows`, owner, { rows: [{ title: 'Eşit satır' }] });
    expect(made.status).toBe(201);
    excluded.row = ((await made.json()) as { rows: { id: string }[] }).rows[0]!.id;
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET edited_at = ?1 WHERE id IN (SELECT value FROM json_each(?2))`).bind(T, JSON.stringify([...tie, ...dbs, ...Object.values(excluded)])),
      e.DB.prepare('UPDATE pages SET trashed_at = 1 WHERE id = ?').bind(excluded.trashed),
    ]);
  });

  it('120 pages sharing one edited_at come once each, newest-first by id, with no skip and no repeat (pages of 20)', async () => {
    // 8 pages of 20: the 122 of the group, then older pages.
    const { ids } = await walk({}, undefined, 8);
    expect(ids).toHaveLength(160);
    const group = ids.slice(0, tie.length + dbs.length);
    expect(new Set(group)).toEqual(new Set([...tie, ...dbs]));
    expect(new Set(ids).size).toBe(ids.length);
    // Ties are ordered by id, descending.
    expect(group).toEqual([...group].sort().reverse());
    for (const id of Object.values(excluded)) expect(ids).not.toContain(id);
  });

  it('ascending from just before the tie walks the same 122 once each, by id ascending, then ends', async () => {
    const start = b64({ e: T - 1, id: 'ffffffff-ffff-4fff-bfff-ffffffffffff' });
    const { ids, calls } = await walk({ sort: { timestamp: 'last_edited_time', direction: 'ascending' } }, start);
    expect(ids).toEqual([...tie, ...dbs].sort());
    expect(calls).toBe(7);
    for (const id of Object.values(excluded)) expect(ids).not.toContain(id);
  });

  it("kinds: filter page walks the 120 pages without the databases; filter data_source gives the 2 databases first", async () => {
    const pages = await walk({ filter: { property: 'object', value: 'page' } }, undefined, 7);
    expect(new Set(pages.ids.slice(0, tie.length))).toEqual(new Set(tie));
    expect(new Set(pages.ids).size).toBe(pages.ids.length);
    for (const id of [...dbs, ...Object.values(excluded)]) expect(pages.ids).not.toContain(id);
    const sources = await walk({ filter: { property: 'object', value: 'data_source' } }, undefined, 3);
    expect(sources.ids.slice(0, 2)).toEqual([...dbs].sort().reverse());
    for (const id of [...tie, ...Object.values(excluded)]) expect(sources.ids).not.toContain(id);
  });

  it('a cursor at a template, trashed or row page answers exactly like one at a missing id (both directions)', async () => {
    // Each excluded page at a time no listed page has: a cursor names only a position, never a page.
    const times = { template: T + 10, trashed: T + 20, row: T + 30 };
    for (const [k, id] of Object.entries(excluded)) await e.DB.prepare('UPDATE pages SET edited_at = ? WHERE id = ?').bind(times[k as keyof typeof times], id).run();
    for (const [k, id] of Object.entries(excluded)) {
      const at = times[k as keyof typeof times];
      for (const sort of [undefined, { timestamp: 'last_edited_time', direction: 'ascending' }]) {
        const answer = async (cursorId: string) => {
          const res = await v1('POST', '/v1/search', memberToken, { page_size: 20, start_cursor: b64({ e: at, id: cursorId }), ...(sort ? { sort } : {}) });
          return { status: res.status, body: await res.json() };
        };
        expect(await answer(id), k).toEqual(await answer(crypto.randomUUID()));
      }
    }
    // A malformed cursor is refused the same way whatever it names.
    await notionError(await v1('POST', '/v1/search', memberToken, { start_cursor: b64({ e: 'x', id: excluded.template }) }), 400, 'validation_error', 'invalid_cursor');
  });
});
