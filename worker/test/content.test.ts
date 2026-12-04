import { env, runInDurableObject } from 'cloudflare:test';
import { blocksToText, MAX_MARKDOWN_CHARS, readBlocks, writeBlocks, type Block, type Level } from '@ernation/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { room, roomStub, type PageRoom } from '../src/rooms/page-room';
import { bootstrapOwner, createTeamspace, insertPage, newUser, send, type Who } from './helpers';
import { connectRoom, until, type RoomClient } from './room-client';

// Page content over REST (Plan 3 Task 4): GET/PUT /api/pages/:id/content read the D1 copy and
// write through the page's room (one Yjs transaction, so connected editors get it live), then
// D1 is copied at once. A content save is not a tree change: no `changes` row, no meta.seq (§17).

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@icerik.test');
  ali = await newUser(owner, 'ali@icerik.test', 'member');
  bea = await newUser(owner, 'bea@icerik.test', 'member');
  ts = await createTeamspace(owner, 'İçerik alanı', 'closed');
});

/** A page of the teamspace with its own ACL: exactly the given people at the given levels. */
async function pageFor(grants: [Who, Level][], opts: { kind?: 'page' | 'database' } = {}): Promise<string> {
  const id = await insertPage({ title: 'İçerik sayfası', createdBy: owner.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1, kind = ?2 WHERE id = ?1`).bind(id, opts.kind ?? 'page'),
    ...grants.map(([who, level]) =>
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}

const put = (who: Who, id: string, body: unknown) => send('PUT', `/api/pages/${id}/content`, who, body);
const get = (who: Who, id: string, format = 'markdown') => send('GET', `/api/pages/${id}/content?format=${format}`, who);
async function errorOf(res: Response) {
  return { status: res.status, code: ((await res.json()) as { code: string }).code };
}
async function markdownOf(who: Who, id: string): Promise<string> {
  const res = await get(who, id);
  expect(res.status).toBe(200);
  return ((await res.json()) as { content: string }).content;
}
const roomText = (pageId: string) =>
  runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(pageId)), (inst: PageRoom) => blocksToText(readBlocks(inst.document)));

const para = (text: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
const columns = (left: string, right: string): Block => ({
  id: crypto.randomUUID(), type: 'columnList', props: {}, children: [
    { id: crypto.randomUUID(), type: 'column', props: { width: 1 }, children: [para(left)] },
    { id: crypto.randomUUID(), type: 'column', props: { width: 1 }, children: [para(right)] },
  ],
});

describe('PUT and GET /api/pages/:id/content', () => {
  it('PUT replace then GET markdown returns it', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const res = await put(ali, page, { mode: 'replace', markdown: '# Plan\n\nİlk **kalın** satır.' });
    expect(res.status).toBe(200);
    const { edited_at } = (await res.json()) as { edited_at: number };
    expect(edited_at).toBeGreaterThan(0);
    const got = await get(ali, page);
    expect(got.status).toBe(200);
    const body = (await got.json()) as { content: string; edited_at: number; edited_by: string };
    expect(body).toEqual({ content: '# Plan\nİlk **kalın** satır.', edited_at, edited_by: ali.id });
    // The JSON form is the source copy, as text.
    const json = (await (await get(ali, page, 'json')).json()) as { content: string };
    expect((JSON.parse(json.content) as Block[]).map((b) => b.type)).toEqual(['heading', 'paragraph']);
  });

  it('append keeps existing blocks and columns', async () => {
    const page = await pageFor([[ali, 'edit_content']]);
    expect((await put(ali, page, { mode: 'replace', blocks: [para('Önce'), columns('Sol', 'Sağ')] })).status).toBe(200);
    expect((await put(ali, page, { mode: 'append', markdown: 'Sonra eklendi.' })).status).toBe(200);
    const md = await markdownOf(ali, page);
    expect(md).toMatch(/^Önce\n/);
    expect(md).toContain('<columns>');
    expect(md).toContain('Sol');
    expect(md).toContain('Sağ');
    expect(md.trimEnd().endsWith('Sonra eklendi.')).toBe(true);
  });

  it('viewer PUT → 403', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'view']]);
    expect(await errorOf(await put(bea, page, { mode: 'append', markdown: 'x' }))).toEqual({ status: 403, code: 'forbidden' });
    // A comment level does not write the body either; reading it needs only view.
    const p2 = await pageFor([[bea, 'comment']]);
    expect(await errorOf(await put(bea, p2, { mode: 'append', markdown: 'x' }))).toEqual({ status: 403, code: 'forbidden' });
    expect((await get(bea, page)).status).toBe(200);
    expect((await get(owner, crypto.randomUUID())).status).toBe(404);
  });

  it('locked → 409 page_locked', async () => {
    const page = await pageFor([[ali, 'full']]);
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(page).run();
    expect(await errorOf(await put(ali, page, { mode: 'append', markdown: 'x' }))).toEqual({ status: 409, code: 'page_locked' });
  });

  it('trashed → 404', async () => {
    const page = await pageFor([[ali, 'full']]);
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now(), page).run();
    expect(await errorOf(await put(ali, page, { mode: 'append', markdown: 'x' }))).toEqual({ status: 404, code: 'page_not_found' });
  });

  it('database → 400', async () => {
    const db = await pageFor([[ali, 'full']], { kind: 'database' });
    expect(await errorOf(await put(ali, db, { mode: 'append', markdown: 'x' }))).toEqual({ status: 400, code: 'database_has_no_content' });
    expect(await errorOf(await get(ali, db))).toEqual({ status: 400, code: 'database_has_no_content' });
  });

  it('> 200 000 chars → 413 content_too_large', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const res = await put(ali, page, { mode: 'replace', markdown: 'a'.repeat(MAX_MARKDOWN_CHARS + 1) });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'content_too_large', params: { max: MAX_MARKDOWN_CHARS } });
  });

  it('GET content of a trashed page stays readable (trash preview); PUT does not', async () => {
    const page = await pageFor([[ali, 'full']]);
    expect((await put(ali, page, { mode: 'replace', markdown: 'Çöpteki metin.' })).status).toBe(200);
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now(), page).run();
    expect(await markdownOf(ali, page)).toBe('Çöpteki metin.');
  });

  it('both markdown and blocks → 400 invalid_content', async () => {
    const page = await pageFor([[ali, 'edit']]);
    expect(await errorOf(await put(ali, page, { mode: 'replace', markdown: 'x', blocks: [para('y')] }))).toEqual({ status: 400, code: 'invalid_content' });
    expect(await errorOf(await put(ali, page, { mode: 'replace' }))).toEqual({ status: 400, code: 'invalid_content' });
    expect(await errorOf(await put(ali, page, { mode: 'merge', markdown: 'x' }))).toEqual({ status: 400, code: 'invalid_content' });
    // Blocks BlockNote cannot hold (a lone column) are refused by the room, the document untouched.
    const lone = { id: crypto.randomUUID(), type: 'column', props: {}, children: [para('z')] };
    expect(await errorOf(await put(ali, page, { mode: 'replace', blocks: [lone] }))).toEqual({ status: 400, code: 'invalid_content' });
  });

  it('a content write leaves changes and meta.seq untouched', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const count = async () => [
      await e.DB.prepare('SELECT COUNT(*) AS n FROM changes').first('n'),
      await e.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first('value'),
    ];
    const before = await count();
    expect((await put(ali, page, { mode: 'replace', markdown: 'Ağaç değişmez.' })).status).toBe(200);
    expect((await put(ali, page, { mode: 'append', markdown: 'Yine değişmez.' })).status).toBe(200);
    expect(await count()).toEqual(before);
  });

  it('if_unchanged_since older than the last content edit → 409 page_conflict with the current markdown', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const first = (await (await put(ali, page, { mode: 'replace', markdown: 'Bir.' })).json()) as { edited_at: number };
    // A title change is not a content edit: it does not make the content stale.
    expect((await send('PATCH', `/api/pages/${page}`, ali, { title: 'Yeni ad' })).status).toBe(200);
    expect((await put(ali, page, { mode: 'append', markdown: 'İki.', if_unchanged_since: first.edited_at })).status).toBe(200);
    const res = await put(ali, page, { mode: 'replace', markdown: 'Üzerine.', if_unchanged_since: first.edited_at });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; params: { edited_at: number }; current_markdown: string; edited_at: string };
    expect(body.code).toBe('page_conflict');
    // As MCP's (spec §8): `current_markdown` and the ISO time; `params.edited_at` (ms) is what REST's if_unchanged_since takes.
    expect(body.params.edited_at).toBeGreaterThan(first.edited_at);
    expect(body.edited_at).toBe(new Date(body.params.edited_at).toISOString());
    expect(body.current_markdown).toBe('Bir.\nİki.');
    expect(body).not.toHaveProperty('current');
    expect(await markdownOf(ali, page)).toBe('Bir.\nİki.');
  });

  it('a room whose D1 content could not be read refuses writes: 409 page_content_frozen', async () => {
    const page = await pageFor([[ali, 'edit']]);
    await e.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind('[{"bozuk":', page).run();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await errorOf(await put(ali, page, { mode: 'replace', markdown: 'Düzeltme' }))).toEqual({ status: 409, code: 'page_content_frozen' });
    vi.restoreAllMocks();
    expect(await e.DB.prepare('SELECT content_json FROM pages WHERE id = ?').bind(page).first('content_json')).toBe('[{"bozuk":');
  });

  it('content D1 could not hold is refused (413 page_content_full), and the room keeps its document', async () => {
    const page = await pageFor([[ali, 'edit']]);
    expect((await put(ali, page, { mode: 'replace', markdown: 'Küçük.' })).status).toBe(200);
    // ~190 000 characters a time: under the markdown limit, but five of them pass the D1 row budget.
    const chunk = Array.from({ length: 1900 }, (_, i) => `Satır ${i} ${'x'.repeat(90)}`).join('\n\n');
    let refused: Response | null = null;
    for (let i = 0; i < 12 && !refused; i++) {
      const res = await put(ali, page, { mode: 'append', markdown: chunk });
      if (res.status !== 200) refused = res;
    }
    expect(refused).not.toBeNull();
    expect(await errorOf(refused!)).toEqual({ status: 413, code: 'page_content_full' });
    const d1 = (await markdownOf(ali, page)).length;
    // Nothing D1 never got: the room holds what D1 holds.
    expect((await roomText(page)).length).toBeLessThanOrEqual(d1);
  });
});

describe('PageRoom.editContent (Plan 7 Task 4)', () => {
  const edit = (page: string, e2: Parameters<PageRoom['editContent']>[0], opts: Partial<Parameters<PageRoom['editContent']>[2]> = {}, who: Who = ali) =>
    roomStub(e, page).editContent(e2, { id: who.id }, { pageId: page, origin: 'https://ernation.test', lang: 'tr', ...opts });

  it('an update splice reaches a connected editor as one Yjs update and is copied to D1 at once (markdown, text, search body)', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'view']]);
    expect((await put(ali, page, { mode: 'replace', markdown: '# Plan\nEski satır burada.' })).status).toBe(200);
    const client: RoomClient = await connectRoom(page, { cookie: bea.cookie });
    await client.synced;
    const r = await edit(page, { mode: 'update', updates: [{ old_str: 'Eski', new_str: 'Yepyeni' }] });
    expect(r).toMatchObject({ ok: true, warnings: [] });
    await until(() => blocksToText(readBlocks(client.doc)).includes('Yepyeni satır burada.'), 3000, 'the splice in the editor');
    client.close();
    const row = await e.DB.prepare('SELECT content_md, content_text, search_body, content_edited_by FROM pages WHERE id = ?').bind(page).first<Record<string, string>>();
    expect(row).toMatchObject({ content_md: '# Plan\nYepyeni satır burada.', content_edited_by: ali.id });
    expect(row!.content_text).toContain('Yepyeni');
    expect(row!.search_body).toContain('yepyeni');
    // No change rows for a content edit (spec §17).
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM changes WHERE page_id = ? AND kind = 'update'`).bind(page).first<number>('n')).toBe(0);
  });

  it('a stale ifUnchangedSince is refused with the current markdown as the writer may see it; a frozen room refuses every edit', async () => {
    const secret = await insertPage({ title: 'Gizli', createdBy: owner.id, privateOf: owner.id });
    const page = await pageFor([[ali, 'edit']]);
    const first = (await (await put(ali, page, { mode: 'replace', markdown: `Bir <mention-page id="${secret}">Gizli</mention-page>` })).json()) as { edited_at: number };
    expect((await put(ali, page, { mode: 'append', markdown: 'İki' })).status).toBe(200);
    const r = await edit(page, { mode: 'insert', markdown: 'x' }, { ifUnchangedSince: first.edited_at });
    expect(r).toMatchObject({ ok: false, status: 409, code: 'page_conflict', markdown: 'Bir <hidden-page>Erişilemeyen sayfa</hidden-page>\nİki' });
    const frozen = await pageFor([[ali, 'edit']]);
    await e.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind('[{"bozuk":', frozen).run();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await edit(frozen, { mode: 'insert', markdown: 'x' })).toMatchObject({ ok: false, status: 409, code: 'page_content_frozen' });
    vi.restoreAllMocks();
    // A stub of another page refuses.
    expect(await roomStub(e, page).editContent({ mode: 'insert', markdown: 'x' }, { id: ali.id }, { pageId: frozen, origin: 'https://ernation.test', lang: 'tr' })).toMatchObject({ ok: false, status: 404, code: 'page_not_found' });
  });

  it('a room refuses token edits with 429 room_busy once they used more than 2 s of its CPU in 10 s; web editors never (P7-R70)', async () => {
    const page = await pageFor([[ali, 'edit']]);
    expect((await put(ali, page, { mode: 'replace', markdown: 'Bir' })).status).toBe(200);
    // A fake clock and a fixed cost per edit: 600 ms each.
    let now = 1_000_000;
    await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(page)), (inst: PageRoom) => {
      inst.budgetNow = () => now;
      inst.editCostMs = () => 600;
    });
    const agent = (markdown: string) => roomStub(e, page).editContent({ mode: 'insert', markdown }, { id: ali.id, agent: true }, { pageId: page, origin: 'https://ernation.test', lang: 'tr' });
    // 4 × 600 ms = 2.4 s: the fourth crosses the budget; the fifth waits for the window.
    for (let i = 0; i < 4; i++) {
      expect(await agent(`t${i}`)).toMatchObject({ ok: true });
      now += 1_000;
    }
    const busy = await agent('t4');
    expect(busy).toMatchObject({ ok: false, status: 429, code: 'room_busy' });
    // The oldest edit (at 1,000,000) leaves the window at 1,010,000: now is 1,004,000, so 6 s.
    expect((busy as { retryAfter?: number }).retryAfter).toBe(6);
    // A web editor's write (the app's session path) is never counted or refused.
    expect((await put(ali, page, { mode: 'append', markdown: 'oturum' })).status).toBe(200);
    expect(await edit(page, { mode: 'insert', markdown: 'oturumlu edit' })).toMatchObject({ ok: true });
    now += 6_000;
    expect(await agent('t5')).toMatchObject({ ok: true });
  });

  it('content D1 could not hold is refused before the document is touched (413 page_content_full)', async () => {
    const page = await pageFor([[ali, 'edit']]);
    const chunk = Array.from({ length: 1900 }, (_, i) => `Satır ${i} ${'x'.repeat(90)}`).join('\n\n');
    let refused: Awaited<ReturnType<typeof edit>> | null = null;
    for (let i = 0; i < 12 && !refused; i++) {
      const r = await edit(page, { mode: 'insert', markdown: chunk });
      if (!r.ok) refused = r;
    }
    expect(refused).toMatchObject({ ok: false, status: 413, code: 'page_content_full' });
    expect((await roomText(page)).length).toBeLessThanOrEqual((await markdownOf(ali, page)).length);
  });
});

describe('writes reach open rooms and parents', () => {
  it('a write while a room is open reaches the connected client as a Yjs update', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'view']]);
    const client: RoomClient = await connectRoom(page, { cookie: bea.cookie });
    await client.synced;
    expect((await put(ali, page, { mode: 'append', markdown: 'Canlı geldi.' })).status).toBe(200);
    await until(() => blocksToText(readBlocks(client.doc)).includes('Canlı geldi.'), 3000, 'the live update');
    // The D1 copy is written at once, without waiting for the 30 s flush.
    expect(await markdownOf(bea, page)).toContain('Canlı geldi.');
    client.close();
  });

  it('creating a child page appends a subpage block to its parent', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    expect((await put(ali, parent, { mode: 'replace', markdown: 'Üst sayfa metni.' })).status).toBe(200);
    const before = await e.DB.prepare('SELECT COUNT(*) AS n FROM changes').first<number>('n');
    const res = await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: parent }, title: 'Alt sayfa' });
    expect(res.status).toBe(201);
    const child = ((await res.json()) as { page: { id: string } }).page.id;
    const stub = await room(e, parent);
    await until(
      () => runInDurableObject(stub, (inst: PageRoom) => readBlocks(inst.document).some((b) => b.type === 'subpage' && b.props.pageId === child)),
      3000,
      'the subpage block',
    );
    const blocks = await runInDurableObject(stub, (inst: PageRoom) => readBlocks(inst.document));
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'subpage']);
    // By id only (P5b-R45): the editor draws the child's title per reader.
    expect(blocks[1]!.props).toMatchObject({ pageId: child, label: '' });
    await until(async () => ((await markdownOf(ali, parent)).includes(child)), 3000, 'the D1 copy');
    // Only the child's own create is logged: the parent's content append adds no row.
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM changes').first<number>('n')).toBe((before ?? 0) + 1);
  });

  it('subpage_block: false creates the child page without appending its subpage block (the editor writes it in place)', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    expect((await put(ali, parent, { mode: 'replace', markdown: 'Üst sayfa metni.' })).status).toBe(200);
    const res = await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: parent }, title: 'Yerinde alt', subpage_block: false });
    expect(res.status).toBe(201);
    const child = ((await res.json()) as { page: { id: string } }).page.id;
    // A second, ordinary child does append its block: once it is there, the first one never came.
    const other = await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: parent }, title: 'Normal alt' });
    const otherId = ((await other.json()) as { page: { id: string } }).page.id;
    const stub = await room(e, parent);
    await until(
      () => runInDurableObject(stub, (inst: PageRoom) => readBlocks(inst.document).some((b) => b.type === 'subpage' && b.props.pageId === otherId)),
      3000,
      'the ordinary subpage block',
    );
    const blocks = await runInDurableObject(stub, (inst: PageRoom) => readBlocks(inst.document));
    expect(blocks.filter((b) => b.type === 'subpage').map((b) => b.props.pageId)).toEqual([otherId]);
    expect(blocks.some((b) => b.props.pageId === child)).toBe(false);
  });

  it('moving a page to another parent moves its subpage block: out of the old parent, into the new one (F7)', async () => {
    const from = await pageFor([[ali, 'full']]);
    const to = await pageFor([[ali, 'full']]);
    expect((await put(ali, from, { mode: 'replace', markdown: 'Eski üst.' })).status).toBe(200);
    expect((await put(ali, to, { mode: 'replace', markdown: 'Yeni üst.' })).status).toBe(200);
    const res = await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: from }, title: 'Gezen' });
    const child = ((await res.json()) as { page: { id: string } }).page.id;
    const subpages = (id: string) =>
      runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(id)), (inst: PageRoom) =>
        readBlocks(inst.document).filter((b) => b.type === 'subpage').map((b) => b.props.pageId));
    await until(async () => (await subpages(from)).includes(child), 3000, 'the first subpage block');
    expect((await send('POST', `/api/pages/${child}/move`, ali, { parent: { kind: 'page', id: to } })).status).toBe(200);
    await until(async () => (await subpages(to)).includes(child) && !(await subpages(from)).includes(child), 3000, 'the block moving along');
    expect(await roomText(from)).toBe('Eski üst.');
    expect(await subpages(to)).toEqual([child]);
    // D1 holds it too (search, MCP fetch).
    await until(async () => (await markdownOf(ali, to)).includes(child) && !(await markdownOf(ali, from)).includes(child), 3000, 'the D1 copies');
    // A move inside the same parent (a new position) changes no block; moving it back adds one block only.
    expect((await send('POST', `/api/pages/${child}/move`, ali, { parent: { kind: 'page', id: to }, after: null })).status).toBe(200);
    expect((await send('POST', `/api/pages/${child}/move`, ali, { parent: { kind: 'page', id: from } })).status).toBe(200);
    await until(async () => (await subpages(from)).length === 1 && (await subpages(to)).length === 0, 3000, 'the block back');
    // To the top of a section (here Ali's private one): only the old parent loses it.
    expect((await send('POST', `/api/pages/${child}/move`, ali, { parent: { kind: 'private', id: ali.id } })).status).toBe(200);
    await until(async () => (await subpages(from)).length === 0, 3000, 'the block gone');
  });

  it('restoring a page from the trash puts its subpage block back in the parent when it is missing, never twice (F7)', async () => {
    const parent = await pageFor([[ali, 'full']]);
    const res = await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: parent }, title: 'Geri gelen' });
    const child = ((await res.json()) as { page: { id: string } }).page.id;
    const subpages = () =>
      runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(parent)), (inst: PageRoom) =>
        readBlocks(inst.document).filter((b) => b.type === 'subpage').map((b) => b.props.pageId));
    await until(async () => (await subpages()).includes(child), 3000, 'the subpage block');
    // Its block was deleted in the editor (which trashed the page): the room no longer has it.
    await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(parent)), async (inst: PageRoom) => {
      const { removeSubpageBlocks } = await import('@ernation/shared');
      removeSubpageBlocks(inst.document, child, { uid: ali.id });
    });
    expect((await send('DELETE', `/api/pages/${child}`, ali)).status).toBe(200);
    expect((await send('POST', `/api/pages/${child}/restore`, ali, {})).status).toBe(200);
    await until(async () => (await subpages()).includes(child), 3000, 'the block back');
    // Trashed and restored again with the block still there: still one.
    expect((await send('DELETE', `/api/pages/${child}`, ali)).status).toBe(200);
    expect((await send('POST', `/api/pages/${child}/restore`, ali, {})).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(await subpages()).toEqual([child]);
  });

  it('restoring with subpage_block: false adds no block: the editor that brought it back writes it (⌘Z racing its own update)', async () => {
    const parent = await pageFor([[ali, 'full']]);
    const res = await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: parent }, title: 'Geri alınan' });
    const child = ((await res.json()) as { page: { id: string } }).page.id;
    const subpages = () =>
      runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(parent)), (inst: PageRoom) =>
        readBlocks(inst.document).filter((b) => b.type === 'subpage').map((b) => b.props.pageId));
    await until(async () => (await subpages()).includes(child), 3000, 'the subpage block');
    await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(parent)), async (inst: PageRoom) => {
      const { removeSubpageBlocks } = await import('@ernation/shared');
      removeSubpageBlocks(inst.document, child, { uid: ali.id });
    });
    expect((await send('DELETE', `/api/pages/${child}`, ali)).status).toBe(200);
    // The editor's update has not reached the room yet: the room must not append one of its own.
    expect((await send('POST', `/api/pages/${child}/restore`, ali, { subpage_block: false })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(await subpages()).toEqual([]);
    expect((await send('POST', `/api/pages/${child}/restore`, ali, { subpage_block: 'no' })).status).toBe(400);
  });

  it('subpage_block must be a boolean', async () => {
    const parent = await pageFor([[ali, 'edit']]);
    const res = await send('POST', '/api/pages', ali, { parent: { kind: 'page', id: parent }, title: 'X', subpage_block: 'no' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_request');
  });

  it('a room write merges with a connected editor typing at the same time', async () => {
    const page = await pageFor([[ali, 'edit'], [bea, 'edit']]);
    const b = await connectRoom(page, { cookie: bea.cookie });
    await b.synced;
    writeBlocks(b.doc, [para('Bea yazıyor')], 'append');
    expect((await put(ali, page, { mode: 'append', markdown: 'Ali ekledi.' })).status).toBe(200);
    await until(async () => {
      const t = await roomText(page);
      return t.includes('Bea yazıyor') && t.includes('Ali ekledi.');
    }, 3000, 'both edits');
    b.close();
  });
});
