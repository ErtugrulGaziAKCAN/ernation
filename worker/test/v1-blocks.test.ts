import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { applyBlockOps, blocksToText, FRAGMENT, readBlocks, tableRowId, type Block, type InlineContent, type Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { dbHelpers } from './db-helpers';
import { bootstrapOwner, createTeamspace, insertPage, newUser, ORIGIN, send, type Who } from './helpers';
import { connectRoom, until } from './room-client';

// /v1/blocks (Plan 7 Task 5, spec §8): Notion's block objects read from the page room's document,
// block writes through one Yjs transaction, and the container index (migration 0030) that resolves a
// block id to its page. Only blocks with children are indexed: a leaf answers 404 `block_not_found`
// (a documented deviation, P7-R4) and is read through its parent's children.

const e = env as unknown as Env;
const V = '2025-09-03';
let owner: Who;
let ali: Who;
let bea: Who;
let ts = '';
let aliToken = '';
let beaToken = '';
let readToken = '';

async function mint(who: Who, capabilities?: string[]): Promise<string> {
  const res = await send('POST', '/api/tokens', who, { label: 'v1 blok', ...(capabilities ? { capabilities } : {}) });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}
function v1(method: string, path: string, token: string, body?: unknown) {
  return SELF.fetch(ORIGIN + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'notion-version': V, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
async function ok(res: Response, status = 200): Promise<any> {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
}
async function refused(res: Response): Promise<{ status: number; code: string; ernation_code: string }> {
  const body = (await res.json()) as { object: string; code: string; ernation_code: string };
  expect(body.object).toBe('error');
  return { status: res.status, code: body.code, ernation_code: body.ernation_code };
}

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@v1blok.test');
  ali = await newUser(owner, 'ali@v1blok.test', 'member');
  bea = await newUser(owner, 'bea@v1blok.test', 'member');
  ts = await createTeamspace(owner, 'v1 blok alanı', 'closed');
  aliToken = await mint(ali);
  beaToken = await mint(bea);
  readToken = await mint(bea, ['read_content']);
});

const { pageFor, newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

const t = (text: string): InlineContent => ({ type: 'text', text, styles: {} });
const b = (type: Block['type'], content?: Block['content'], children: Block[] = [], props: Block['props'] = {}): Block =>
  ({ id: crypto.randomUUID(), type, props, ...(content !== undefined ? { content } : {}), children }) as Block;
const p = (text: string, children: Block[] = []) => b('paragraph', [t(text)], children);
const cell = (text: string) => ({ type: 'tableCell', props: {}, content: [t(text)] });
const mention = (id: string, label: string): InlineContent => ({ type: 'mention', props: { kind: 'page', id, date: '', label }, content: undefined });

/** A page under a fresh page ali owns (bea at `level`), with `blocks` as its body (through the room, as the app writes it). */
async function bodyPage(blocks: Block[], level: Level = 'edit'): Promise<string> {
  const parent = await pageFor([[ali, 'full'], [bea, level]]);
  const id = await insertPage({ title: 'Bloklu sayfa', createdBy: ali.id, parent });
  const res = await send('PUT', `/api/pages/${id}/content`, ali, { mode: 'replace', blocks });
  expect(res.status, await res.clone().text()).toBe(200);
  return id;
}
const roomOf = (page: string) => e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(page));
const roomBlocks = (page: string) => runInDurableObject(roomOf(page), (inst: PageRoom) => readBlocks(inst.document));
const d1Blocks = async (page: string) => JSON.parse((await e.DB.prepare('SELECT content_json FROM pages WHERE id = ?').bind(page).first<string>('content_json'))!) as Block[];
const indexed = async (page: string) =>
  (await e.DB.prepare('SELECT block_id FROM block_index WHERE page_id = ? ORDER BY block_id').bind(page).all<{ block_id: string }>()).results.map((r) => r.block_id);
const plain = (rich: { plain_text: string }[]) => rich.map((r) => r.plain_text).join('');
/** Every child of `id`, page after page (what notion-export's `children()` does). */
async function children(token: string, id: string, size?: number): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | null = null;
  do {
    const q = new URLSearchParams({ ...(size ? { page_size: String(size) } : {}), ...(cursor ? { start_cursor: cursor } : {}) });
    const list = await ok(await v1('GET', `/v1/blocks/${id}/children?${q}`, token));
    expect(list).toMatchObject({ object: 'list', type: 'block', block: {} });
    out.push(...list.results);
    cursor = list.has_more ? list.next_cursor : null;
  } while (cursor);
  return out;
}

describe('GET /v1/blocks', () => {
  it("notion-export's walk: children of the page, then of a toggle, a column_list, each column and a table, all reachable by id", async () => {
    const toggle = b('toggleListItem', [t('Aç beni')], [p('İçerideki'), b('bulletListItem', [t('madde')])]);
    const left = b('column', undefined, [p('Sol')]);
    const right = b('column', undefined, [p('Sağ'), b('checkListItem', [t('iş')], [], { checked: true })]);
    const columns = b('columnList', undefined, [left, right]);
    const table = b('table', { type: 'tableContent', columnWidths: [null, null], headerRows: 1, rows: [{ cells: [cell('Ad'), cell('Puan')] }, { cells: [cell('Ali'), cell('9')] }] } as never);
    const page = await bodyPage([p('Giriş'), toggle, columns, table]);

    const top = await children(beaToken, page);
    expect(top.map((x) => x.type)).toEqual(['paragraph', 'toggle', 'column_list', 'table']);
    expect(top.map((x) => x.has_children)).toEqual([false, true, true, true]);
    expect(top[0]).toMatchObject({ object: 'block', parent: { type: 'page_id', page_id: page }, in_trash: false, created_by: { object: 'user', id: ali.id } });
    expect(plain(top[1].toggle.rich_text)).toBe('Aç beni');

    const inToggle = await children(beaToken, toggle.id);
    expect(inToggle.map((x) => [x.type, x.parent])).toEqual([['paragraph', { type: 'block_id', block_id: toggle.id }], ['bulleted_list_item', { type: 'block_id', block_id: toggle.id }]]);
    const cols = await children(beaToken, columns.id);
    expect(cols.map((x) => [x.id, x.type])).toEqual([[left.id, 'column'], [right.id, 'column']]);
    expect((await children(beaToken, left.id)).map((x) => plain(x.paragraph.rich_text))).toEqual(['Sol']);
    expect((await children(beaToken, right.id)).map((x) => x.type)).toEqual(['paragraph', 'to_do']);
    const rows = await children(beaToken, table.id);
    expect(top[3].table).toEqual({ table_width: 2, has_column_header: true, has_row_header: false });
    expect(rows.map((r) => r.table_row.cells.map(plain))).toEqual([['Ad', 'Puan'], ['Ali', '9']]);

    // Each container is a block of its own; a page id names its child_page block.
    expect(await ok(await v1('GET', `/v1/blocks/${toggle.id}`, beaToken))).toMatchObject({ id: toggle.id, type: 'toggle', has_children: true, parent: { type: 'page_id', page_id: page } });
    expect(await ok(await v1('GET', `/v1/blocks/${right.id}`, beaToken))).toMatchObject({ id: right.id, type: 'column', parent: { type: 'block_id', block_id: columns.id } });
    expect(await ok(await v1('GET', `/v1/blocks/${page}`, beaToken))).toMatchObject({ id: page, type: 'child_page', child_page: { title: 'Bloklu sayfa' }, has_children: true });
    // Undashed ids work as Notion's do.
    expect((await children(beaToken, toggle.id.replace(/-/g, ''))).length).toBe(2);
    // A leaf is not indexed (documented deviation): read through its parent, 404 by id.
    const leaf = await refused(await v1('GET', `/v1/blocks/${top[0].id}`, beaToken));
    expect(leaf).toEqual({ status: 404, code: 'object_not_found', ernation_code: 'block_not_found' });
  });

  it('paging 150 blocks in 100 + 50', async () => {
    const page = await bodyPage(Array.from({ length: 150 }, (_, i) => p(`Satır ${i}`)));
    const first = await ok(await v1('GET', `/v1/blocks/${page}/children`, beaToken));
    expect(first.results).toHaveLength(100);
    expect(first.has_more).toBe(true);
    expect(typeof first.next_cursor).toBe('string');
    const second = await ok(await v1('GET', `/v1/blocks/${page}/children?start_cursor=${first.next_cursor}&page_size=100`, beaToken));
    expect(second.results).toHaveLength(50);
    expect(second).toMatchObject({ has_more: false, next_cursor: null });
    expect(plain(second.results[49].paragraph.rich_text)).toBe('Satır 149');
    // A page size over 100, or a cursor that is not one of ours, is refused.
    expect((await refused(await v1('GET', `/v1/blocks/${page}/children?page_size=101`, beaToken))).status).toBe(400);
    expect((await refused(await v1('GET', `/v1/blocks/${page}/children?start_cursor=abc`, beaToken))).status).toBe(400);
  });

  it('a block of a page the token cannot see → 404 object_not_found, as a missing id', async () => {
    const toggle = b('toggleListItem', [t('gizli')], [p('içerik')]);
    const parent = await pageFor([[ali, 'full']]);
    const page = await insertPage({ title: 'Ali’nin', createdBy: ali.id, parent });
    expect((await send('PUT', `/api/pages/${page}/content`, ali, { mode: 'replace', blocks: [toggle] })).status).toBe(200);
    const missing = await refused(await v1('GET', `/v1/blocks/${crypto.randomUUID()}/children`, beaToken));
    expect(missing).toEqual({ status: 404, code: 'object_not_found', ernation_code: 'block_not_found' });
    for (const path of [`/v1/blocks/${page}`, `/v1/blocks/${page}/children`, `/v1/blocks/${toggle.id}`, `/v1/blocks/${toggle.id}/children`]) {
      expect(await refused(await v1('GET', path, beaToken)), path).toEqual(missing);
    }
    for (const [method, path, body] of [
      ['PATCH', `/v1/blocks/${toggle.id}/children`, { children: [{ type: 'paragraph', paragraph: { rich_text: [] } }] }],
      ['PATCH', `/v1/blocks/${toggle.id}`, { toggle: { rich_text: [] } }],
      ['DELETE', `/v1/blocks/${toggle.id}`, undefined],
    ] as const) expect(await refused(await v1(method, path, beaToken, body)), `${method} ${path}`).toEqual(missing);
    expect((await ok(await v1('GET', `/v1/blocks/${toggle.id}/children`, aliToken))).results).toHaveLength(1);
  });

  it('a database page → 400 database_has_no_content; its block is a child_database', async () => {
    const db = await newDb(ali, 'Görevler', [], [[bea, 'edit']]);
    expect(await refused(await v1('GET', `/v1/blocks/${db.id}/children`, beaToken))).toEqual({ status: 400, code: 'validation_error', ernation_code: 'database_has_no_content' });
    expect(await ok(await v1('GET', `/v1/blocks/${db.id}`, beaToken))).toMatchObject({ id: db.id, type: 'child_database', child_database: { title: 'Görevler' }, has_children: false });
  });

  it('a page never opened since deploy serves a toggle’s children (the backfill not done, P7-R25/F18)', async () => {
    // A body as D1 held it before migration 0030: no room, no index row.
    const toggle = b('toggleListItem', [t('Eski')], [p('Eski içerik')]);
    const parent = await pageFor([[ali, 'full'], [bea, 'view']]);
    const page = await insertPage({ title: 'Hiç açılmamış', createdBy: ali.id, parent });
    await e.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind(JSON.stringify([p('Önce'), toggle]), page).run();
    expect(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'block_index_backfill'`).first('value')).not.toBe('done');
    expect(await indexed(page)).toEqual([]);
    // The walk starts at the page: the room seeds from content_json once and writes its container rows.
    const top = await children(beaToken, page);
    expect(top.map((x) => [x.type, x.has_children])).toEqual([['paragraph', false], ['toggle', true]]);
    expect(await indexed(page)).toEqual([toggle.id]);
    expect((await children(beaToken, toggle.id)).map((x) => plain(x.paragraph.rich_text))).toEqual(['Eski içerik']);
  });
});

describe('block writes', () => {
  it('append 3 blocks after a given block appears live in an open room, and in D1', async () => {
    const first = p('Bir');
    const second = p('İki');
    const page = await bodyPage([first, second, p('Son')]);
    const client = await connectRoom(page, { cookie: ali.cookie });
    await client.synced;
    const list = await ok(await v1('PATCH', `/v1/blocks/${page}/children`, beaToken, {
      after: second.id.replace(/-/g, ''),
      children: [
        { type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: 'Yeni 1' } }] } },
        { type: 'to_do', to_do: { rich_text: [{ text: { content: 'Yeni 2' } }], checked: true } },
        { type: 'toggle', toggle: { rich_text: [{ text: { content: 'Yeni 3' } }], children: [{ type: 'paragraph', paragraph: { rich_text: [{ text: { content: 'iç' } }] } }] } },
      ],
    }));
    expect(list).toMatchObject({ object: 'list', type: 'block', has_more: false, next_cursor: null });
    expect(list.results.map((x: any) => [x.type, x.has_children, x.parent])).toEqual([
      ['paragraph', false, { type: 'page_id', page_id: page }], ['to_do', false, { type: 'page_id', page_id: page }], ['toggle', true, { type: 'page_id', page_id: page }],
    ]);
    const order = ['Bir', 'İki', 'Yeni 1', 'Yeni 2', 'Yeni 3', 'Son'];
    await until(() => readBlocks(client.doc).map((x) => blocksToText([{ ...x, children: [] }])).join('|') === order.join('|'), 3000, 'the live append');
    client.close();
    expect((await d1Blocks(page)).map((x) => blocksToText([{ ...x, children: [] }]))).toEqual(order);
    // The new toggle is a container: indexed with the copy, its children reachable.
    expect(await indexed(page)).toEqual([list.results[2].id]);
    expect((await children(beaToken, list.results[2].id)).map((x) => plain(x.paragraph.rich_text))).toEqual(['iç']);
    // Into a container, at its end.
    const added = await ok(await v1('PATCH', `/v1/blocks/${list.results[2].id}/children`, beaToken, { children: [{ type: 'quote', quote: { rich_text: [{ text: { content: 'alıntı' } }] } }] }));
    expect(added.results[0]).toMatchObject({ type: 'quote', parent: { type: 'block_id', block_id: list.results[2].id } });
    expect((await children(beaToken, list.results[2].id)).map((x) => x.type)).toEqual(['paragraph', 'quote']);
    // `after` must be a child of the parent.
    expect(await refused(await v1('PATCH', `/v1/blocks/${page}/children`, beaToken, { after: crypto.randomUUID(), children: [{ type: 'divider', divider: {} }] }))).toMatchObject({ status: 400 });
  });

  it("update a paragraph's rich_text (a paragraph with children: a container); its children and id stay", async () => {
    const para = p('Eski metin', [p('alt satır')]);
    const page = await bodyPage([para]);
    const out = await ok(await v1('PATCH', `/v1/blocks/${para.id}`, beaToken, { paragraph: { rich_text: [{ type: 'text', text: { content: 'Yeni metin' }, annotations: { bold: true } }], color: 'blue' } }));
    expect(out).toMatchObject({ id: para.id, type: 'paragraph', has_children: true, paragraph: { color: 'blue' } });
    expect(plain(out.paragraph.rich_text)).toBe('Yeni metin');
    const stored = (await d1Blocks(page))[0]!;
    expect(stored).toMatchObject({ id: para.id, content: [{ type: 'text', text: 'Yeni metin', styles: { bold: true } }], props: expect.objectContaining({ textColor: 'blue' }) });
    expect(stored.children.map((c) => c.id)).toEqual([para.children[0]!.id]);
    // The type must be the block's own.
    expect(await refused(await v1('PATCH', `/v1/blocks/${para.id}`, beaToken, { toggle: { rich_text: [] } }))).toMatchObject({ status: 400, ernation_code: 'invalid_block' });
  });

  it('delete a block: it leaves the page, the index and every reader', async () => {
    const toggle = b('toggleListItem', [t('Silinecek')], [p('iç')]);
    const page = await bodyPage([p('Kalan'), toggle]);
    expect(await indexed(page)).toEqual([toggle.id]);
    const out = await ok(await v1('DELETE', `/v1/blocks/${toggle.id}`, beaToken));
    expect(out).toMatchObject({ id: toggle.id, type: 'toggle', in_trash: true, archived: true });
    expect((await roomBlocks(page)).map((x) => x.id)).not.toContain(toggle.id);
    expect((await d1Blocks(page)).map((x) => x.id)).not.toContain(toggle.id);
    expect(await indexed(page)).toEqual([]);
    expect(await refused(await v1('GET', `/v1/blocks/${toggle.id}`, beaToken))).toMatchObject({ status: 404, ernation_code: 'block_not_found' });
    // PATCH in_trash does the same.
    const other = b('toggleListItem', [t('Bu da')], [p('iç')]);
    const page2 = await bodyPage([other]);
    expect(await ok(await v1('PATCH', `/v1/blocks/${other.id}`, beaToken, { in_trash: true }))).toMatchObject({ in_trash: true });
    expect((await d1Blocks(page2)).map((x) => x.id)).not.toContain(other.id);
  });

  it('capabilities and levels: a read-only token cannot write; a viewer gets 403; a locked page 409', async () => {
    const toggle = b('toggleListItem', [t('T')], [p('iç')]);
    const page = await bodyPage([toggle], 'view');
    const append = { children: [{ type: 'paragraph', paragraph: { rich_text: [] } }] };
    expect((await refused(await v1('PATCH', `/v1/blocks/${toggle.id}/children`, readToken, append))).status).toBe(403);
    expect(await refused(await v1('PATCH', `/v1/blocks/${toggle.id}/children`, beaToken, append))).toMatchObject({ status: 403, ernation_code: 'forbidden' });
    expect((await ok(await v1('GET', `/v1/blocks/${toggle.id}/children`, readToken))).results).toHaveLength(1);
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(page).run();
    expect(await refused(await v1('PATCH', `/v1/blocks/${toggle.id}/children`, aliToken, append))).toMatchObject({ status: 409, ernation_code: 'page_locked' });
  });

  it('invalid input is refused before anything is written: unknown types, 101 blocks, a file upload (until Task 7)', async () => {
    const page = await bodyPage([p('Tek')]);
    const before = JSON.stringify(await d1Blocks(page));
    const para = { type: 'paragraph', paragraph: { rich_text: [] } };
    expect(await refused(await v1('PATCH', `/v1/blocks/${page}/children`, beaToken, { children: [{ type: 'synced_block', synced_block: {} }] }))).toMatchObject({ status: 400, ernation_code: 'invalid_block' });
    expect(await refused(await v1('PATCH', `/v1/blocks/${page}/children`, beaToken, { children: Array(101).fill(para) }))).toMatchObject({ status: 400, ernation_code: 'too_many_blocks' });
    // An upload that is not the caller's (or none at all): Task 7's resolver answers 404 upload_not_found.
    expect(await refused(await v1('PATCH', `/v1/blocks/${page}/children`, beaToken, { children: [{ type: 'image', image: { type: 'file_upload', file_upload: { id: crypto.randomUUID() } } }] }))).toMatchObject({ status: 404, ernation_code: 'upload_not_found' });
    expect(await refused(await v1('PATCH', `/v1/blocks/${page}/children`, beaToken, { nope: [] }))).toMatchObject({ status: 400 });
    expect(JSON.stringify(await d1Blocks(page))).toBe(before);
  });

  it('agents’ block writes count against the room’s budget (P7-R70): past it, 429 room_busy with Retry-After', async () => {
    const page = await bodyPage([p('Bir')]);
    await runInDurableObject(roomOf(page), (inst: PageRoom) => {
      inst.editCostMs = () => 2_500;
    });
    const append = { children: [{ type: 'paragraph', paragraph: { rich_text: [{ text: { content: 'ajan' } }] } }] };
    await ok(await v1('PATCH', `/v1/blocks/${page}/children`, beaToken, append));
    const busy = await v1('PATCH', `/v1/blocks/${page}/children`, beaToken, append);
    expect(busy.status).toBe(429);
    expect(Number(busy.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await refused(busy)).ernation_code).toBe('room_busy');
    // People are never refused: the app's write still lands.
    expect((await send('PUT', `/api/pages/${page}/content`, ali, { mode: 'append', markdown: 'kişi' })).status).toBe(200);
  });
});

describe('hidden references in blocks (P7-R12/F5, P7-R52)', () => {
  /** A toggle holding a mention of ali's private page (bea cannot see it), on a page bea edits. */
  async function hiddenToggle() {
    const secret = await insertPage({ title: 'Gizli bordro', createdBy: ali.id, privateOf: ali.id });
    const toggle = b('toggleListItem', [t('Bak '), mention(secret, 'Gizli bordro')], [p('iç'), b('subpage', undefined, [], { pageId: secret, label: 'Gizli bordro' })]);
    const page = await bodyPage([toggle]);
    return { secret, toggle, page };
  }

  it('reads show placeholders, never the page; the same as a missing page', async () => {
    const { secret, toggle, page } = await hiddenToggle();
    const top = await children(beaToken, page);
    const kids = await children(beaToken, toggle.id);
    const text = JSON.stringify([top, kids]);
    expect(text).not.toContain(secret);
    expect(text).not.toContain('Gizli');
    expect(top[0].toggle.rich_text[1]).toMatchObject({ plain_text: 'Erişilemeyen sayfa', $hidden: 0 });
    expect(kids[1]).toMatchObject({ type: 'child_page', child_page: { title: 'Erişilemeyen sayfa' }, has_children: false });
    // ali sees it.
    expect((await children(aliToken, toggle.id))[1]).toMatchObject({ id: secret, child_page: { title: 'Gizli bordro' } });
  });

  it('a write keeps a hidden reference or refuses with 409 hidden_reference_changed; nothing is written then', async () => {
    const { secret, toggle, page } = await hiddenToggle();
    const stored = JSON.stringify(await d1Blocks(page));
    const read = (await children(beaToken, page))[0].toggle.rich_text;
    // Deleting the toggle would delete the hidden mention and sub-page block.
    expect(await refused(await v1('DELETE', `/v1/blocks/${toggle.id}`, beaToken))).toEqual({ status: 409, code: 'conflict_error', ernation_code: 'hidden_reference_changed' });
    // Its text without the placeholder, a forged placeholder, a new mention of the hidden page.
    for (const rich of [
      [{ text: { content: 'Bak ' } }],
      [...read, { type: 'text', text: { content: 'x' }, $hidden: 1 }],
      [{ text: { content: 'Bak ' } }, { type: 'mention', mention: { type: 'page', page: { id: secret } } }],
    ]) expect(await refused(await v1('PATCH', `/v1/blocks/${toggle.id}`, beaToken, { toggle: { rich_text: rich } }))).toMatchObject({ status: 409, ernation_code: 'hidden_reference_changed' });
    // Appending a mention of it, or a link to it.
    for (const block of [
      { type: 'paragraph', paragraph: { rich_text: [{ type: 'mention', mention: { type: 'page', page: { id: secret } } }] } },
      { type: 'paragraph', paragraph: { rich_text: [{ text: { content: 'bağ', link: { url: `${ORIGIN}/p/${secret}` } } }] } },
      { type: 'link_to_page', link_to_page: { type: 'page_id', page_id: secret } },
      { type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: 'Erişilemeyen sayfa' }, $hidden: 0 }] } },
    ]) expect(await refused(await v1('PATCH', `/v1/blocks/${page}/children`, beaToken, { children: [block] })), JSON.stringify(block)).toMatchObject({ status: 409, ernation_code: 'hidden_reference_changed' });
    expect(JSON.stringify(await d1Blocks(page))).toBe(stored);
    // The text around a kept placeholder may change: the stored mention comes back in its place.
    const out = await ok(await v1('PATCH', `/v1/blocks/${toggle.id}`, beaToken, { toggle: { rich_text: [{ text: { content: 'Şuna bak: ' } }, read[1]] } }));
    expect(plain(out.toggle.rich_text)).toBe('Şuna bak: Erişilemeyen sayfa');
    // The stored mention comes back by its id only (P5b-R45).
    expect((await d1Blocks(page))[0]!.content).toEqual([t('Şuna bak: '), mention(secret, '')]);
  });
});

describe('POST /v1/pages with children', () => {
  it('the new page’s body is the blocks; a hidden reference refuses before the page exists', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'edit']]);
    const page = await ok(await v1('POST', '/v1/pages', beaToken, {
      parent: { page_id: parent },
      properties: { title: { title: [{ text: { content: 'Bloklarla' } }] } },
      children: [
        { type: 'heading_1', heading_1: { rich_text: [{ text: { content: 'Başlık' } }] } },
        { type: 'toggle', toggle: { rich_text: [{ text: { content: 'T' } }], children: [{ type: 'paragraph', paragraph: { rich_text: [{ text: { content: 'iç' } }] } }] } },
      ],
    }));
    const top = await children(beaToken, page.id);
    expect(top.map((x) => x.type)).toEqual(['heading_1', 'toggle']);
    expect((await children(beaToken, top[1].id)).map((x) => plain(x.paragraph.rich_text))).toEqual(['iç']);
    const secret = await insertPage({ title: 'Gizli', createdBy: ali.id, privateOf: ali.id });
    const count = async () => Number(await e.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE parent_id = ?').bind(parent).first('n'));
    const before = await count();
    expect(await refused(await v1('POST', '/v1/pages', beaToken, {
      parent: { page_id: parent }, properties: {}, children: [{ type: 'link_to_page', link_to_page: { type: 'page_id', page_id: secret } }],
    }))).toMatchObject({ status: 409, ernation_code: 'hidden_reference_changed' });
    expect(await refused(await v1('POST', '/v1/pages', beaToken, { parent: { page_id: parent }, properties: {}, children: [{ type: 'nope' }] }))).toMatchObject({ status: 400, ernation_code: 'invalid_block' });
    expect(await refused(await v1('POST', '/v1/pages', beaToken, { parent: { page_id: parent }, properties: {}, children: [], markdown: 'iki' }))).toMatchObject({ status: 400 });
    expect(await count()).toBe(before);
  });
});

describe('review round 1: cursors are block ids (P7-R94)', () => {
  const v1md = (page: string, body: unknown) => v1('PATCH', `/v1/pages/${page}/markdown`, aliToken, body);
  const deleteInRoom = (page: string, id: string) =>
    runInDurableObject(roomOf(page), (inst: PageRoom) => applyBlockOps(inst.document, [{ op: 'delete', id }], { uid: ali.id }));

  it('blocks inserted before the cursor between two calls are not read again; the cursor is the next block’s id', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => p(`Satır ${i}`));
    const page = await bodyPage(rows);
    const first = await ok(await v1('GET', `/v1/blocks/${page}/children`, beaToken));
    expect(first.next_cursor).toBe(rows[100]!.id);
    expect((await ok(await v1md(page, { type: 'insert_content', insert_content: { content: 'Yeni A\n\nYeni B\n\nYeni C', before: 'Satır 0' } }))).object).toBe('page_markdown');
    const second = await ok(await v1('GET', `/v1/blocks/${page}/children?start_cursor=${first.next_cursor.replace(/-/g, '')}`, beaToken));
    const seen = [...first.results, ...second.results].map((x: any) => plain(x.paragraph.rich_text));
    expect(seen).toEqual(rows.map((_, i) => `Satır ${i}`));
  });

  it('a cursor whose block was deleted falls back to the position it was issued at: nothing skipped', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => p(`Satır ${i}`));
    const page = await bodyPage(rows);
    const first = await ok(await v1('GET', `/v1/blocks/${page}/children`, beaToken));
    await deleteInRoom(page, rows[100]!.id);
    const second = await ok(await v1('GET', `/v1/blocks/${page}/children?start_cursor=${first.next_cursor}`, beaToken));
    expect(second.results.map((x: any) => plain(x.paragraph.rich_text))).toEqual(rows.slice(101).map((_, i) => `Satır ${i + 101}`));
    // A cursor this room never issued (or not an id at all) is refused.
    expect(await refused(await v1('GET', `/v1/blocks/${page}/children?start_cursor=${crypto.randomUUID()}`, beaToken))).toMatchObject({ status: 400, ernation_code: 'invalid_request' });
    expect((await refused(await v1('GET', `/v1/blocks/${page}/children?start_cursor=100`, beaToken))).status).toBe(400);
  });

  it('a table’s rows page by row id', async () => {
    const table = b('table', { type: 'tableContent', columnWidths: [null], rows: Array.from({ length: 150 }, (_, i) => ({ cells: [cell(`r${i}`)] })) } as never);
    await bodyPage([table]);
    const first = await ok(await v1('GET', `/v1/blocks/${table.id}/children`, beaToken));
    expect(first.next_cursor).toBe(first.results.length === 100 ? tableRowId(table.id, 100) : null);
    const second = await ok(await v1('GET', `/v1/blocks/${table.id}/children?start_cursor=${first.next_cursor}`, beaToken));
    expect([...first.results, ...second.results].map((r: any) => plain(r.table_row.cells[0]))).toEqual(Array.from({ length: 150 }, (_, i) => `r${i}`));
  });
});

describe('review round 1: block writes (P7-R98)', () => {
  /** An inline comment by ali on characters from..to of the page's first text (Plan 6). */
  async function commentOn(page: string, from: number, to: number): Promise<string> {
    const client = await connectRoom(page, { cookie: ali.cookie });
    await client.synced;
    const texts: Y.XmlText[] = [];
    const walk = (el: Y.XmlElement | Y.XmlFragment) => { for (const c of el.toArray()) { if (c instanceof Y.XmlText) texts.push(c); else if (c instanceof Y.XmlElement) walk(c); } };
    walk(client.doc.getXmlFragment(FRAGMENT));
    const rel = (i: number) => JSON.parse(JSON.stringify(Y.createRelativePositionFromTypeIndex(texts[0]!, i)));
    const made = await send('POST', `/api/pages/${page}/threads`, ali, { initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Yorum', styles: {} }] }] }, metadata: { anchor: 'text', quote: '' } });
    expect(made.status, await made.clone().text()).toBe(200);
    const thread = ((await made.json()) as { id: string }).id;
    const placed = await send('POST', `/api/pages/${page}/threads/${thread}/addToDocument`, ali, { selection: { yjs: { anchor: rel(from), head: rel(to) } } });
    expect(placed.status, await placed.clone().text()).toBe(200);
    client.close();
    return thread;
  }
  const firstDelta = (page: string) =>
    runInDurableObject(roomOf(page), (inst: PageRoom) => {
      const texts: Y.XmlText[] = [];
      const walk = (el: Y.XmlElement | Y.XmlFragment) => { for (const c of el.toArray()) { if (c instanceof Y.XmlText) texts.push(c); else if (c instanceof Y.XmlElement) walk(c); } };
      walk(inst.document.getXmlFragment(FRAGMENT));
      return texts[0]!.toDelta() as { insert: string; attributes?: Record<string, unknown> }[];
    });

  it('F3: a text update splices the change: a comment on the rest of the text and concurrent typing survive', async () => {
    const para = p('hello world', [p('alt')]);
    const page = await bodyPage([para]);
    const thread = await commentOn(page, 0, 5);
    // A client that types at the start, its update not yet applied when the agent writes.
    const typed = await runInDurableObject(roomOf(page), (inst: PageRoom) => {
      const client = new Y.Doc();
      Y.applyUpdate(client, Y.encodeStateAsUpdate(inst.document));
      const sv = Y.encodeStateVector(client);
      const texts: Y.XmlText[] = [];
      const walk = (el: Y.XmlElement | Y.XmlFragment) => { for (const c of el.toArray()) { if (c instanceof Y.XmlText) texts.push(c); else if (c instanceof Y.XmlElement) walk(c); } };
      walk(client.getXmlFragment(FRAGMENT));
      texts[0]!.insert(0, '>> ');
      return Array.from(Y.encodeStateAsUpdate(client, sv));
    });
    await ok(await v1('PATCH', `/v1/blocks/${para.id}`, beaToken, { paragraph: { rich_text: [{ text: { content: 'hello world!' } }] } }));
    await runInDurableObject(roomOf(page), (inst: PageRoom) => Y.applyUpdate(inst.document, Uint8Array.from(typed)));
    const delta = await firstDelta(page);
    expect(delta.map((d) => d.insert).join('')).toBe('>> hello world!');
    const marked = delta.find((d) => Object.keys(d.attributes ?? {}).some((k) => k.startsWith('comment--')));
    expect(marked).toMatchObject({ insert: 'hello' });
    expect(JSON.stringify(marked!.attributes)).toContain(thread);
  });

  it('F4: a merged table reads with real columns; a write to it is refused with 400 table_has_merged_cells', async () => {
    const merged = { type: 'tableCell', props: { colspan: 2 }, content: [t('AB')] };
    const table = b('table', { type: 'tableContent', columnWidths: [null, null, null], rows: [{ cells: [merged, cell('C')] }, { cells: [cell('1'), cell('2'), cell('3')] }] } as never);
    const page = await bodyPage([table]);
    const rows = await children(beaToken, table.id);
    expect(rows.map((r) => r.table_row.cells.map(plain))).toEqual([['AB', '', 'C'], ['1', '2', '3']]);
    const before = JSON.stringify(await d1Blocks(page));
    expect(await refused(await v1('PATCH', `/v1/blocks/${table.id}`, beaToken, { table: { has_column_header: true } }))).toEqual({ status: 400, code: 'validation_error', ernation_code: 'table_has_merged_cells' });
    expect(JSON.stringify(await d1Blocks(page))).toBe(before);
    // An unmerged table takes the header flag, its cells as they were.
    const plainTable = b('table', { type: 'tableContent', columnWidths: [null, null], rows: [{ cells: [cell('a'), cell('b')] }, { cells: [cell('1'), cell('2')] }] } as never);
    await bodyPage([plainTable]);
    expect(await ok(await v1('PATCH', `/v1/blocks/${plainTable.id}`, beaToken, { table: { has_column_header: true } }))).toMatchObject({ table: { has_column_header: true, has_row_header: false } });
    expect((await children(beaToken, plainTable.id)).map((r) => r.table_row.cells.map(plain))).toEqual([['a', 'b'], ['1', '2']]);
  });

  it('F5: writing back the colour a block read keeps the other colour kind', async () => {
    const heading = b('heading', [t('Başlık')], [p('alt')], { level: 2, textColor: 'red', backgroundColor: 'yellow' });
    const page = await bodyPage([heading]);
    const read = await ok(await v1('GET', `/v1/blocks/${heading.id}`, beaToken));
    expect(read.heading_2.color).toBe('red');
    await ok(await v1('PATCH', `/v1/blocks/${heading.id}`, beaToken, { heading_2: { rich_text: [{ text: { content: 'Yeni' } }], color: read.heading_2.color } }));
    expect((await d1Blocks(page))[0]!.props).toMatchObject({ textColor: 'red', backgroundColor: 'yellow' });
  });

  it('F8: a callout written back with the icon it read (null for a non-emoji) keeps its icon', async () => {
    const callout = b('callout', [t('not')], [p('alt')], { icon: 'lucide:star', backgroundColor: 'blue' });
    const page = await bodyPage([callout]);
    const read = await ok(await v1('GET', `/v1/blocks/${callout.id}`, beaToken));
    expect(read.callout.icon).toBeNull();
    await ok(await v1('PATCH', `/v1/blocks/${callout.id}`, beaToken, { callout: { rich_text: read.callout.rich_text, icon: read.callout.icon, color: read.callout.color } }));
    expect((await d1Blocks(page))[0]!.props).toMatchObject({ icon: 'lucide:star', backgroundColor: 'blue' });
  });

  it('F10: a child_page’s has_children is the page’s own; `after` takes the child_page id the list shows', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'edit']]);
    const empty = await insertPage({ title: 'Boş alt', createdBy: ali.id, parent });
    const full = await insertPage({ title: 'Dolu alt', createdBy: ali.id, parent });
    expect((await send('PUT', `/api/pages/${full}/content`, ali, { mode: 'replace', markdown: 'içerik' })).status).toBe(200);
    const host = await insertPage({ title: 'Ev', createdBy: ali.id, parent });
    const sub = (id: string) => b('subpage', undefined, [], { pageId: id, label: '' });
    expect((await send('PUT', `/api/pages/${host}/content`, ali, { mode: 'replace', blocks: [sub(empty), sub(full), p('son')] })).status).toBe(200);
    const list = await children(beaToken, host);
    for (const x of list.slice(0, 2)) {
      expect(x.has_children, x.child_page.title).toBe((await ok(await v1('GET', `/v1/blocks/${x.id}`, beaToken))).has_children);
    }
    expect(list.map((x) => x.has_children)).toEqual([false, true, false]);
    await ok(await v1('PATCH', `/v1/blocks/${host}/children`, beaToken, { after: empty, children: [{ type: 'divider', divider: {} }] }));
    expect((await children(beaToken, host)).map((x) => x.type)).toEqual(['child_page', 'divider', 'child_page', 'paragraph']);
  });
});

describe('review round 1: copies get new block ids (P7-R93)', () => {
  const containerOf = async (token: string, page: string) => (await children(token, page)).find((x) => x.has_children && x.type === 'toggle');

  it('a duplicate’s blocks have new ids: both pages’ containers resolve to their own page, also after the copy is purged; threads stay on their page', async () => {
    const toggle = b('toggleListItem', [t('Aç')], [p('kaynak içi')]);
    const page = await bodyPage([toggle, p('son')]);
    const thread = await send('POST', `/api/pages/${page}/threads`, ali, { initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Blok yorumu', styles: {} }] }] }, metadata: { anchor: 'block', block: toggle.id } });
    expect(thread.status, await thread.clone().text()).toBe(200);
    const dup = await send('POST', `/api/pages/${page}/duplicate`, ali, { subpage_block: false });
    expect(dup.status, await dup.clone().text()).toBe(201);
    const copy = ((await dup.json()) as { page: { id: string } }).page.id;
    const copied = await containerOf(beaToken, copy);
    expect(copied.id).not.toBe(toggle.id);
    expect((await d1Blocks(copy)).flatMap((x) => [x.id, ...x.children.map((c) => c.id)])).not.toContain(toggle.children[0]!.id);
    // Each container answers for its own page.
    expect(await ok(await v1('GET', `/v1/blocks/${copied.id}`, beaToken))).toMatchObject({ parent: { type: 'page_id', page_id: copy } });
    expect(await ok(await v1('GET', `/v1/blocks/${toggle.id}`, beaToken))).toMatchObject({ parent: { type: 'page_id', page_id: page } });
    await ok(await v1('PATCH', `/v1/blocks/${copied.id}/children`, beaToken, { children: [{ type: 'paragraph', paragraph: { rich_text: [{ text: { content: 'kopyaya' } }] } }] }));
    expect((await children(beaToken, toggle.id)).map((x) => plain(x.paragraph.rich_text))).toEqual(['kaynak içi']);
    // The thread stays on the source's block; a thread on the copy's block names the copy's.
    const threads = async (id: string) => (await e.DB.prepare('SELECT block_id FROM comment_threads WHERE page_id = ? AND anchor = ?').bind(id, 'block').all<{ block_id: string }>()).results.map((r) => r.block_id);
    expect(await threads(page)).toEqual([toggle.id]);
    const onCopy = await send('POST', `/api/pages/${copy}/threads`, ali, { initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Kopyada', styles: {} }] }] }, metadata: { anchor: 'block', block: copied.id } });
    expect(onCopy.status, await onCopy.clone().text()).toBe(200);
    expect(await threads(copy)).toEqual([copied.id]);
    // The copy deleted for good: the source's container still resolves.
    expect((await send('DELETE', `/api/pages/${copy}`, ali)).status).toBe(200);
    expect((await send('DELETE', `/api/trash/${copy}`, ali)).status).toBe(200);
    expect((await children(beaToken, toggle.id)).map((x) => plain(x.paragraph.rich_text))).toEqual(['kaynak içi']);
  });

  it('one template applied to two rows: each row’s containers are its own', async () => {
    const db = await newDb(ali, 'Şablonlu', [], [[bea, 'edit']]);
    const made = await send('POST', `/api/databases/${db.id}/templates`, ali, { title: 'Şablon' });
    expect(made.status, await made.clone().text()).toBe(201);
    const tpl = ((await made.json()) as { template: { id: string } }).template.id;
    const inTemplate = b('toggleListItem', [t('Şablon aç')], [p('şablon içi')]);
    expect((await send('PUT', `/api/pages/${tpl}/content`, ali, { mode: 'replace', blocks: [inTemplate] })).status).toBe(200);
    const rowFrom = async () => {
      const r = await send('POST', `/api/databases/${db.id}/rows/from-template`, ali, { template: tpl, tz: 'UTC' });
      expect(r.status, await r.clone().text()).toBe(201);
      return ((await r.json()) as { rows: { id: string }[] }).rows[0]!.id;
    };
    const applied = async () => {
      const r = await send('POST', `/api/databases/${db.id}/rows`, ali, { rows: [{ title: '' }] });
      const row = ((await r.json()) as { rows: { id: string }[] }).rows[0]!.id;
      const a = await send('POST', `/api/pages/${row}/apply-template`, ali, { template: tpl, tz: 'UTC' });
      expect(a.status, await a.clone().text()).toBe(200);
      return row;
    };
    const rows = [await rowFrom(), await rowFrom(), await applied(), await applied()];
    const ids = new Set<string>();
    for (const row of rows) {
      const c = await containerOf(beaToken, row);
      expect(c.id).not.toBe(inTemplate.id);
      ids.add(c.id);
      expect(await ok(await v1('GET', `/v1/blocks/${c.id}`, beaToken))).toMatchObject({ parent: { type: 'page_id', page_id: row } });
    }
    expect(ids.size).toBe(rows.length);
  });
});

describe('review round 1: the index stays right (P7-R98 F11)', () => {
  it('through a page’s trash and restore, a room reset and a version restore that brings a container back', async () => {
    const toggle = b('toggleListItem', [t('Kalıcı')], [p('iç')]);
    const page = await bodyPage([toggle, p('son')]);
    const resolves = async () => (await v1('GET', `/v1/blocks/${toggle.id}/children`, aliToken)).status;
    // A version holding the toggle.
    await runInDurableObject(roomOf(page), (inst: PageRoom) => inst.runDue(Date.now(), { snapshot: true }));
    const vid = await e.DB.prepare('SELECT id FROM history WHERE page_id = ? ORDER BY at DESC LIMIT 1').bind(page).first<string>('id');
    expect(vid).not.toBeNull();
    expect((await send('DELETE', `/api/pages/${page}`, ali)).status).toBe(200);
    expect(await resolves()).toBe(200);
    expect((await send('POST', `/api/pages/${page}/restore`, ali, {})).status).toBe(200);
    expect(await resolves()).toBe(200);
    // A reset room (a database restore re-creating its row) seeds again from D1 and indexes on its first read.
    await roomOf(page).purge({ reset: true }).catch(() => undefined);
    expect(await resolves()).toBe(200);
    expect(await indexed(page)).toEqual([toggle.id]);
    // The toggle deleted, then the version that had it restored.
    await ok(await v1('DELETE', `/v1/blocks/${toggle.id}`, aliToken));
    expect(await indexed(page)).toEqual([]);
    expect(await resolves()).toBe(404);
    expect((await send('POST', `/api/pages/${page}/history/${vid}/restore`, ali, {})).status).toBe(200);
    expect(await indexed(page)).toEqual([toggle.id]);
    expect(await resolves()).toBe(200);
  });
});

describe('the first owner of a block id keeps it (P7-R104)', () => {
  const owner = async (id: string) => e.DB.prepare('SELECT page_id FROM block_index WHERE block_id = ?').bind(id).first<string>('page_id');
  /** Page A owns toggle X (indexed through its room); page B is empty, both readable by bea. */
  async function pair() {
    const x = b('toggleListItem', [t('A aç')], [p('A içi')]);
    const a = await bodyPage([x]);
    expect(await owner(x.id)).toBe(a);
    const bPage = await bodyPage([p('B')]);
    return { x, a, bPage };
  }
  /** B's top-level toggle as the room holds it now, and checks that A's X and B's toggle each resolve to their page. */
  async function settled(x: Block, a: string, bPage: string) {
    const bToggle = (await roomBlocks(bPage)).find((k) => k.type === 'toggleListItem')!;
    expect(bToggle.id).not.toBe(x.id);
    expect(await owner(x.id)).toBe(a);
    expect(await owner(bToggle.id)).toBe(bPage);
    expect(await ok(await v1('GET', `/v1/blocks/${x.id}`, beaToken))).toMatchObject({ parent: { type: 'page_id', page_id: a } });
    expect(await ok(await v1('GET', `/v1/blocks/${bToggle.id}`, beaToken))).toMatchObject({ parent: { type: 'page_id', page_id: bPage } });
    expect((await children(beaToken, x.id)).map((k) => plain(k.paragraph.rich_text))).toEqual(['A içi']);
    // B's D1 copy holds its own id too.
    expect((await d1Blocks(bPage)).map((k) => k.id)).toContain(bToggle.id);
    return bToggle;
  }
  const copyOfX = (x: Block): Block => ({ ...x, content: [t('B aç')], children: [p('B içi')] });

  it('PUT replace with another page’s block id: B’s block gets a new id, A keeps X', async () => {
    const { x, a, bPage } = await pair();
    expect((await send('PUT', `/api/pages/${bPage}/content`, ali, { mode: 'replace', blocks: [copyOfX(x)] })).status).toBe(200);
    const mine = await settled(x, a, bPage);
    expect((await children(beaToken, mine.id)).map((k) => plain(k.paragraph.rich_text))).toEqual(['B içi']);
  });

  it('PUT append with another page’s block id: the same', async () => {
    const { x, a, bPage } = await pair();
    expect((await send('PUT', `/api/pages/${bPage}/content`, ali, { mode: 'append', blocks: [copyOfX(x)] })).status).toBe(200);
    await settled(x, a, bPage);
  });

  it('a paste in the editor (a client’s Yjs update carrying X): the same, once the room copies', async () => {
    const { x, a, bPage } = await pair();
    await runInDurableObject(roomOf(bPage), async (inst: PageRoom) => {
      applyBlockOps(inst.document, [{ op: 'append', parent: null, after: null, blocks: [copyOfX(x)] }], { uid: ali.id });
      await inst.runDue(Date.now(), { force: true });
    });
    await settled(x, a, bPage);
  });

  it('a page that shared X before this fix (an old duplicate): its first read gives its block a new id, its threads follow, D1 and Yjs', async () => {
    const { x, a, bPage } = await pair();
    // B's own toggle Y with a block thread, then B's index forgotten and Y owned by A (as an old duplicate left it).
    const y = b('toggleListItem', [t('B aç')], [p('B içi')]);
    expect((await send('PUT', `/api/pages/${bPage}/content`, ali, { mode: 'replace', blocks: [y] })).status).toBe(200);
    const made = await send('POST', `/api/pages/${bPage}/threads`, ali, { initialComment: { body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Blokta', styles: {} }] }] }, metadata: { anchor: 'block', block: y.id } });
    expect(made.status, await made.clone().text()).toBe(200);
    const thread = ((await made.json()) as { id: string }).id;
    await e.DB.prepare('UPDATE block_index SET page_id = ? WHERE block_id = ?').bind(a, y.id).run();
    await runInDurableObject(roomOf(bPage), (_inst: PageRoom, state) => state.storage.sql.exec('DELETE FROM containers'));
    // The walk reaches B: its baseline finds Y owned by A.
    const top = await children(beaToken, bPage);
    const renamed = (await roomBlocks(bPage))[0]!.id;
    expect(renamed).not.toBe(y.id);
    expect(top[0].id).toBe(renamed);
    expect(await owner(renamed)).toBe(bPage);
    expect(await owner(y.id)).toBe(a);
    expect(await e.DB.prepare('SELECT block_id FROM comment_threads WHERE id = ?').bind(thread).first('block_id')).toBe(renamed);
    expect(await e.DB.prepare('SELECT DISTINCT block_id FROM comments WHERE thread_id = ?').bind(thread).first('block_id')).toBe(renamed);
    const meta = await runInDurableObject(roomOf(bPage), (inst: PageRoom) => (inst.document.getMap('threads').get(thread) as Y.Map<unknown>).get('metadata'));
    expect(meta).toMatchObject({ anchor: 'block', block: renamed });
    // And a pre-existing D1-only duplicate (no room yet): X in B's body.
    const legacy = await insertPage({ title: 'Eski kopya', createdBy: ali.id, parent: (await e.DB.prepare('SELECT parent_id FROM pages WHERE id = ?').bind(bPage).first<string>('parent_id'))! });
    await e.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind(JSON.stringify([copyOfX(x)]), legacy).run();
    await children(beaToken, legacy);
    await settled(x, a, legacy);
  });
});

describe('copies never hold their source’s block ids (P7-R93 follow-up)', () => {
  const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
  /** Runs `act` with the Workspace DO's D1 watched: after each of its batches, whether a page other than `source` held `marker`. */
  async function watched(source: string, marker: string, act: () => Promise<void>): Promise<boolean[]> {
    const seen: boolean[] = [];
    await runInDurableObject(ws(), (inst) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const db = new Proxy(real.DB, {
        get(target, key) {
          if (key === 'batch') return async (s: D1PreparedStatement[]) => {
            const r = await target.batch(s);
            const n = await target.prepare(`SELECT COUNT(*) AS n FROM pages WHERE id <> ?1 AND content_json LIKE '%' || ?2 || '%'`).bind(source, marker).first<number>('n');
            seen.push((n ?? 0) > 0);
            return r;
          };
          const v = Reflect.get(target, key);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      holder.env = { ...real, DB: db };
      (globalThis as { __restoreWs?: () => void }).__restoreWs = () => (holder.env = real);
    });
    try {
      await act();
    } finally {
      await runInDurableObject(ws(), () => (globalThis as { __restoreWs?: () => void }).__restoreWs?.());
    }
    return seen;
  }

  it('a page duplicate, a row duplicate, a template copied from a template and a row from a template', async () => {
    const x = b('toggleListItem', [t('Kaynak')], [p('iç')]);
    // A page.
    const page = await bodyPage([x]);
    let seen = await watched(page, x.id, async () => {
      const r = await send('POST', `/api/pages/${page}/duplicate`, ali, { subpage_block: false });
      expect(r.status, await r.clone().text()).toBe(201);
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(true);
    // A database row with that body, and a template with it.
    const db = await newDb(ali, 'Kopyalanan', [], [[bea, 'edit']]);
    const made = await send('POST', `/api/databases/${db.id}/rows`, ali, { rows: [{ title: 'Satır' }] });
    const row = ((await made.json()) as { rows: { id: string }[] }).rows[0]!.id;
    const rx = b('toggleListItem', [t('Satır')], [p('iç')]);
    expect((await send('PUT', `/api/pages/${row}/content`, ali, { mode: 'replace', blocks: [rx] })).status).toBe(200);
    seen = await watched(row, rx.id, async () => {
      const r = await send('POST', `/api/databases/${db.id}/rows/${row}/duplicate`, ali, {});
      expect(r.status, await r.clone().text()).toBe(201);
    });
    expect(seen).not.toContain(true);
    const copyRow = (await e.DB.prepare('SELECT id FROM pages WHERE parent_id = ? AND id <> ? AND title = ?').bind(db.id, row, 'Satır').first<string>('id'))!;
    expect((await d1Blocks(copyRow))[0]!.id).not.toBe(rx.id);
    const tm = await send('POST', `/api/databases/${db.id}/templates`, ali, { title: 'Şablon' });
    const tpl = ((await tm.json()) as { template: { id: string } }).template.id;
    const tx = b('toggleListItem', [t('Şablon')], [p('iç')]);
    expect((await send('PUT', `/api/pages/${tpl}/content`, ali, { mode: 'replace', blocks: [tx] })).status).toBe(200);
    seen = await watched(tpl, tx.id, async () => {
      const r = await send('POST', `/api/databases/${db.id}/templates`, ali, { from: tpl });
      expect(r.status, await r.clone().text()).toBe(201);
      const f = await send('POST', `/api/databases/${db.id}/rows/from-template`, ali, { template: tpl, tz: 'UTC' });
      expect(f.status, await f.clone().text()).toBe(201);
    });
    expect(seen).not.toContain(true);
    const copies = (await e.DB.prepare(`SELECT content_json FROM pages WHERE parent_id = ? AND id <> ? AND content_json LIKE '%Şablon%'`).bind(db.id, tpl).all<{ content_json: string }>()).results;
    expect(copies).toHaveLength(2);
    for (const c of copies) expect(c.content_json).not.toContain(tx.id);
  });
});

describe('numbered list format (Task 9c round 1, P7-R111)', () => {
  it('list_format by nesting depth as the editor draws it (1., a., i., 1.; a column adds none) in children lists, a block read and a write answer', async () => {
    const n = (text: string, kids: Block[] = []) => b('numberedListItem', [t(text)], kids);
    const d = n('dört');
    const c = n('üç', [d]);
    const bb = n('iki', [c]);
    const a = n('bir', [bb]);
    const x = n('açılırda');
    const toggle = b('toggleListItem', [t('aç')], [x]);
    const y = n('sütunda');
    const col = b('column', undefined, [y]);
    const page = await bodyPage([a, toggle, b('columnList', undefined, [col, b('column', undefined, [p('sağ')])])]);
    const fmt = (list: any[], id: string) => list.find((r) => r.id === id).numbered_list_item.list_format;
    const top = await children(readToken, page);
    expect(fmt(top, a.id)).toBe('numbers');
    expect(fmt(await children(readToken, a.id), bb.id)).toBe('letters');
    expect(fmt(await children(readToken, bb.id), c.id)).toBe('roman');
    expect(fmt(await children(readToken, c.id), d.id)).toBe('numbers');
    expect(fmt(await children(readToken, toggle.id), x.id)).toBe('letters');
    expect(fmt(await children(readToken, col.id), y.id)).toBe('numbers');
    expect((await ok(await v1('GET', `/v1/blocks/${bb.id}`, readToken))).numbered_list_item.list_format).toBe('letters');
    const added = await ok(await v1('PATCH', `/v1/blocks/${bb.id}/children`, beaToken, { children: [{ type: 'numbered_list_item', numbered_list_item: { rich_text: [{ type: 'text', text: { content: 'yeni' } }] } }] }));
    expect(added.results[0].numbered_list_item.list_format).toBe('roman');
  });
});

describe('full-page database blocks (Task 9c round 1)', () => {
  it('a full-page database in a page body is a child_database with its title (not a child_page); `after` takes its id; a write cannot create one, as a child_page', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'edit']]);
    const sub = await insertPage({ title: 'Düz alt sayfa', createdBy: ali.id, parent });
    const put = await send('PUT', `/api/pages/${parent}/content`, ali, { mode: 'replace', blocks: [p('giriş'), b('subpage', undefined, [], { pageId: sub, label: 'Düz alt sayfa' })] });
    expect(put.status, await put.clone().text()).toBe(200);
    // POST /api/databases puts the database's own subpage block in its parent's body.
    const db = await newDb(ali, 'Tam sayfa görevler', [], [[bea, 'edit']], { parent });
    const kids = await children(readToken, parent);
    const dbBlock = kids.find((k) => k.id === db.id);
    expect(dbBlock).toMatchObject({ type: 'child_database', child_database: { title: 'Tam sayfa görevler' }, has_children: false });
    expect(dbBlock).not.toHaveProperty('child_page');
    expect(kids.find((k) => k.id === sub)).toMatchObject({ type: 'child_page', child_page: { title: 'Düz alt sayfa' } });
    // The block's id is the database's: GET /v1/blocks/<it> is the same child_database, and `after` names it.
    expect(await ok(await v1('GET', `/v1/blocks/${db.id}`, readToken))).toMatchObject({ type: 'child_database', child_database: { title: 'Tam sayfa görevler' } });
    const added = await ok(await v1('PATCH', `/v1/blocks/${parent}/children`, beaToken, { after: db.id, children: [{ type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: 'sonra' } }] } }] }));
    expect(added.results).toHaveLength(1);
    const order = (await children(readToken, parent)).map((k) => k.id);
    expect(order.indexOf(added.results[0].id)).toBe(order.indexOf(db.id) + 1);
    for (const type of ['child_page', 'child_database']) {
      expect(await refused(await v1('PATCH', `/v1/blocks/${parent}/children`, beaToken, { children: [{ type, [type]: { title: 'Yeni' } }] }))).toMatchObject({ status: 400, ernation_code: 'invalid_block' });
    }
  });

  it('a full-page database the reader cannot see reads exactly as a missing page (no id, no title, no type of its own)', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'edit']]);
    const secret = await pageFor([[ali, 'full']]);
    const db = await newDb(ali, 'Gizli tam sayfa', [], [], { parent: secret, subpageBlock: false });
    const gone = crypto.randomUUID();
    const put = await send('PUT', `/api/pages/${parent}/content`, ali, { mode: 'replace', blocks: [b('subpage', undefined, [], { pageId: db.id, label: 'Gizli tam sayfa' }), b('subpage', undefined, [], { pageId: gone, label: 'Yok olan' })] });
    expect(put.status, await put.clone().text()).toBe(200);
    const [hidden, missing] = await children(readToken, parent);
    const strip = (x: any) => ({ ...x, id: '-' });
    expect(strip(hidden)).toEqual(strip(missing));
    expect(hidden.type).toBe('child_page');
    expect(JSON.stringify(hidden)).not.toContain(db.id);
    expect(JSON.stringify(hidden)).not.toContain('Gizli tam sayfa');
  });
});

describe('review round 2 (Task 9c)', () => {
  it('finding 5: `after` naming a hidden page or database is refused exactly as a missing id', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'edit']]);
    const secret = await pageFor([[ali, 'full']]);
    const hiddenPage = await insertPage({ title: 'Gizli alt', createdBy: ali.id, parent: secret });
    const hiddenDb = await newDb(ali, 'Gizli tablo', [], [], { parent: secret, subpageBlock: false });
    const put = await send('PUT', `/api/pages/${parent}/content`, ali, { mode: 'replace', blocks: [
      p('bir'), b('subpage', undefined, [], { pageId: hiddenPage, label: 'Gizli alt' }), b('subpage', undefined, [], { pageId: hiddenDb.id, label: 'Gizli tablo' }), p('iki'),
    ] });
    expect(put.status, await put.clone().text()).toBe(200);
    const write = (after: string) => v1('PATCH', `/v1/blocks/${parent}/children`, beaToken, { after, children: [{ type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: 'x' } }] } }] });
    const missing = await refused(await write(crypto.randomUUID()));
    expect(missing).toEqual({ status: 400, code: 'validation_error', ernation_code: 'invalid_request' });
    expect(await refused(await write(hiddenPage))).toEqual(missing);
    expect(await refused(await write(hiddenDb.id))).toEqual(missing);
    // The block id the list shows for a hidden one still works.
    const shown = (await children(beaToken, parent)).map((k) => k.id);
    expect(shown).not.toContain(hiddenPage);
    expect((await v1('PATCH', `/v1/blocks/${parent}/children`, beaToken, { after: shown[1], children: [{ type: 'paragraph', paragraph: { rich_text: [] } }] })).status).toBe(200);
  });

  it('finding 7: list_format is applied only as it reads (its depth\'s); any other is refused with list_format_by_depth, on update, append and POST /v1/pages', async () => {
    const n = (text: string, kids: Block[] = []) => b('numberedListItem', [t(text)], kids);
    const inner = n('iki');
    const top = n('bir', [inner]);
    const page = await bodyPage([top]);
    const rt = (s: string) => [{ type: 'text', text: { content: s } }];
    const upd = (id: string, list_format: string) => v1('PATCH', `/v1/blocks/${id}`, beaToken, { numbered_list_item: { rich_text: rt('yeni'), list_format } });
    // `top` is a container (it holds `inner`): an update reaches it.
    expect((await upd(top.id, 'numbers')).status).toBe(200);
    expect(await refused(await upd(top.id, 'roman'))).toEqual({ status: 400, code: 'validation_error', ernation_code: 'list_format_by_depth' });
    expect(await refused(await upd(top.id, 'kare'))).toEqual({ status: 400, code: 'validation_error', ernation_code: 'invalid_block' });
    const add = (id: string, list_format: string, kids?: unknown[]) =>
      v1('PATCH', `/v1/blocks/${id}/children`, beaToken, { children: [{ type: 'numbered_list_item', numbered_list_item: { rich_text: rt('ek'), list_format, ...(kids ? { children: kids } : {}) } }] });
    expect((await add(top.id, 'letters')).status).toBe(200);
    expect(await refused(await add(top.id, 'numbers'))).toEqual({ status: 400, code: 'validation_error', ernation_code: 'list_format_by_depth' });
    // Nested in the request: one level further in.
    expect((await add(page, 'numbers', [{ type: 'numbered_list_item', numbered_list_item: { rich_text: rt('iç'), list_format: 'letters' } }])).status).toBe(200);
    expect(await refused(await add(page, 'numbers', [{ type: 'numbered_list_item', numbered_list_item: { rich_text: rt('iç'), list_format: 'numbers' } }]))).toEqual({ status: 400, code: 'validation_error', ernation_code: 'list_format_by_depth' });
    const parent = await pageFor([[ali, 'full'], [bea, 'edit']]);
    const made = await v1('POST', '/v1/pages', beaToken, { parent: { page_id: parent }, properties: { title: { title: rt('Listeli') } }, children: [{ type: 'numbered_list_item', numbered_list_item: { rich_text: rt('a'), list_format: 'roman' } }] });
    expect(await refused(made)).toEqual({ status: 400, code: 'validation_error', ernation_code: 'list_format_by_depth' });
  });
});
