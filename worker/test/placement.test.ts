import { env, runInDurableObject } from 'cloudflare:test';
import { readBlocks, type Block } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { dbHelpers, json, refusal } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, newUser, send, type Who } from './helpers';
import { until } from './room-client';

// Inline databases (Plan 5 Task 10, F13): a database shown inside its parent page's body has a
// `database` block there with no `linkId`, its ref block, which is the database as a subpage
// block is its page. POST /api/databases/:id/placement turns an inline database into a full page
// (its block becomes a subpage block) and back, in one Yjs transaction of the parent's room
// (`writeContent` mode `swap_ref`); moves and restores keep the block in step like a subpage's.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@yerlesim.test');
  ali = await newUser(owner, 'ali@yerlesim.test', 'member');
  bea = await newUser(owner, 'bea@yerlesim.test', 'member');
  ts = await createTeamspace(owner, 'Yerleşim alanı', 'closed');
});

const { pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));

const roomBlocks = (pageId: string) => runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(pageId)), (inst: PageRoom) => readBlocks(inst.document));
/** Every block of the body, nested ones too, as [type, the page or database it names, linkId]. */
async function refs(pageId: string): Promise<[string, string, string][]> {
  const out: [string, string, string][] = [];
  const walk = (list: Block[]) => {
    for (const b of list) {
      if (b.type === 'subpage') out.push(['subpage', String(b.props.pageId), '']);
      if (b.type === 'database') out.push(['database', String(b.props.databaseId), String(b.props.linkId)]);
      walk(b.children);
    }
  };
  walk(await roomBlocks(pageId));
  return out;
}
const placement = (who: Who, db: string, inline: unknown) => send('POST', `/api/databases/${db}/placement`, who, { inline });

/** An inline database (POST /api/databases with `inline: true`) under a new page; its ref block lands in the page's body. */
async function inlineDb(who: Who, title: string, parent?: string): Promise<{ id: string; parent: string }> {
  const host = parent ?? (await pageFor([[who, 'full']]));
  const res = await send('POST', '/api/databases', who, { parent: { kind: 'page', id: host }, title, inline: true });
  expect(res.status, await res.clone().text()).toBe(201);
  const id = (await json(res)).page.id as string;
  await until(async () => (await refs(host)).some(([t, d]) => t === 'database' && d === id), 3000, 'the database block');
  return { id, parent: host };
}

describe('inline databases', () => {
  it('POST /api/databases with inline: true writes no rows and puts a database block (no link) in the parent body', async () => {
    const { id, parent } = await inlineDb(ali, 'Satır içi');
    expect(await refs(parent)).toEqual([['database', id, '']]);
    expect(await e.DB.prepare('SELECT inline FROM databases WHERE page_id = ?').bind(id).first<number>('inline')).toBe(1);
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM pages WHERE parent_id = ? AND kind = 'row'`).bind(id).first<number>('n')).toBe(0);
    const db = await json(await send('GET', `/api/databases/${id}?host=${parent}`, ali));
    expect(db.database).toMatchObject({ inline: true, in_page: true, trashed: false });
    const elsewhere = await json(await send('GET', `/api/databases/${id}?host=${await pageFor([[ali, 'full']])}`, ali));
    expect(elsewhere.database.in_page).toBe(false);
  });

  it("an inline database's first view loads 25 rows; a full-page database's stays 'Tümü' (P5-R83, review I1)", async () => {
    const { id } = await inlineDb(ali, 'Yirmi beş');
    const views = (id: string) => e.DB.prepare('SELECT views FROM databases WHERE page_id = ?').bind(id).first<string>('views').then((v) => JSON.parse(v!) as { load_limit: number | null }[]);
    expect((await views(id)).map((v) => v.load_limit)).toEqual([25]);
    const res = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: await pageFor([[ali, 'full']]) }, title: 'Tam sayfa' });
    expect(res.status).toBe(201);
    expect((await views((await json(res)).page.id as string)).map((v) => v.load_limit)).toEqual([null]);
  });

  it('inline: true outside a page → not_in_page', async () => {
    const res = await send('POST', '/api/databases', ali, { parent: { kind: 'private', id: ali.id }, title: 'X', inline: true });
    expect(await refusal(res)).toEqual({ status: 400, code: 'not_in_page' });
  });
});

describe('POST /api/databases/:id/placement', () => {
  it('turning an inline database into a page swaps its database block for a subpage block in the parent body', async () => {
    const { id, parent } = await inlineDb(ali, 'Görevler');
    const before = await roomBlocks(parent);
    const changes = await e.DB.prepare(`SELECT COUNT(*) AS n FROM changes WHERE page_id = ? AND kind = 'schema'`).bind(id).first<number>('n');
    const res = await placement(ali, id, false);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await json(res)).toEqual({ inline: false });
    expect(await refs(parent)).toEqual([['subpage', id, '']]);
    // The same block (its id) changed type, by the database's id only (P5b-R45: no title in the body).
    const after = await roomBlocks(parent);
    expect(after.map((b) => b.id)).toEqual(before.map((b) => b.id));
    expect(after.find((b) => b.type === 'subpage')!.props.label).toBe('');
    expect(await e.DB.prepare('SELECT inline FROM databases WHERE page_id = ?').bind(id).first<number>('inline')).toBe(0);
    // One 'schema' change on the database.
    expect(await e.DB.prepare(`SELECT COUNT(*) AS n FROM changes WHERE page_id = ? AND kind = 'schema'`).bind(id).first<number>('n')).toBe((changes ?? 0) + 1);
    // The D1 copy follows at once (search, MCP fetch).
    const md = await json(await send('GET', `/api/pages/${parent}/content?format=markdown`, ali));
    expect(md.content).toContain(`<page id="${id}">`);
  });

  it('and back: a full-page database under a page becomes inline, its subpage block a database block; a linked view block stays as it is', async () => {
    const { id, parent } = await inlineDb(ali, 'Gidip gelen');
    const link = await json(await send('POST', '/api/linked-views', ali, { host: parent, block: crypto.randomUUID(), database: id }));
    await send('PUT', `/api/pages/${parent}/content`, ali, {
      mode: 'append',
      blocks: [{ id: link.link.block, type: 'database', props: { databaseId: id, linkId: link.link.id }, children: [] }],
    });
    expect((await placement(ali, id, false)).status).toBe(200);
    expect(await refs(parent)).toEqual([['subpage', id, ''], ['database', id, link.link.id]]);
    expect((await placement(ali, id, true)).status).toBe(200);
    expect(await refs(parent)).toEqual([['database', id, ''], ['database', id, link.link.id]]);
    expect(await e.DB.prepare('SELECT inline FROM databases WHERE page_id = ?').bind(id).first<number>('inline')).toBe(1);
  });

  it("turning a full-page database inline gives its first view 25 rows when it set none; a chosen limit and the other views stay (re-review N2)", async () => {
    const parent = await pageFor([[ali, 'full']]);
    const viewsOf = async (id: string) => JSON.parse((await e.DB.prepare('SELECT views FROM databases WHERE page_id = ?').bind(id).first<string>('views'))!) as { id: string; load_limit: number | null }[];
    const versionOf = (id: string) => e.DB.prepare('SELECT views_version FROM databases WHERE page_id = ?').bind(id).first<number>('views_version');
    const made = await json(await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: parent }, title: 'Tam sayfa' }));
    const id = made.page.id as string;
    const [first] = await viewsOf(id);
    const added = await send('PATCH', `/api/databases/${id}/views`, ali, { ops: [{ op: 'add', view: { type: 'list', name: 'Liste' } }] });
    expect(added.status).toBe(200);
    expect((await viewsOf(id)).map((v) => v.load_limit)).toEqual([null, null]);
    const before = await versionOf(id);
    expect((await placement(ali, id, true)).status).toBe(200);
    expect((await viewsOf(id)).map((v) => [v.id, v.load_limit])).toEqual([[first!.id, 25], [expect.any(String), null]]);
    expect(await versionOf(id)).toBe((before ?? 0) + 1);
    // The read answers it (the DO's cache follows D1).
    const read = await json(await send('GET', `/api/databases/${id}?host=${parent}`, ali));
    expect(read.database.views[0].load_limit).toBe(25);
    // A limit the view chose stays through a round trip.
    await send('PATCH', `/api/databases/${id}/views`, ali, { ops: [{ op: 'update', id: first!.id, patch: { load_limit: 50 } }] });
    expect((await placement(ali, id, false)).status).toBe(200);
    expect((await placement(ali, id, true)).status).toBe(200);
    expect((await viewsOf(id))[0]!.load_limit).toBe(50);
  });

  it('a block missing from the parent body is appended', async () => {
    const parent = await pageFor([[ali, 'full']]);
    const made = await json(await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: parent }, title: 'Bloksuz', subpage_block: false }));
    expect((await placement(ali, made.page.id, true)).status).toBe(200);
    expect(await refs(parent)).toEqual([['database', made.page.id, '']]);
  });

  it('a database under a teamspace → not_in_page', async () => {
    const res = await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Üstte' });
    const id = (await json(res)).page.id as string;
    expect(await refusal(await placement(owner, id, true))).toEqual({ status: 400, code: 'not_in_page' });
  });

  it('edit_content on the database → 403; no access → 404; a bad body → 400', async () => {
    const parent = await pageFor([[ali, 'full'], [bea, 'edit_content']]);
    const { id } = await inlineDb(ali, 'Yetki', parent);
    expect(await refusal(await placement(bea, id, false))).toEqual({ status: 403, code: 'forbidden' });
    const other = await newUser(owner, 'yabanci@yerlesim.test', 'member');
    expect(await refusal(await placement(other, id, false))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await placement(ali, id, 'evet'))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refs(parent)).toEqual([['database', id, '']]);
  });

  it('a locked parent page → 409 page_locked and nothing changes (review M3)', async () => {
    const { id, parent } = await inlineDb(ali, 'Kilitli üst');
    await e.DB.prepare('UPDATE pages SET locked = 1 WHERE id = ?').bind(parent).run();
    const changes = () => e.DB.prepare(`SELECT COUNT(*) AS n FROM changes WHERE page_id = ? AND kind = 'schema'`).bind(id).first<number>('n');
    const before = await changes();
    expect(await refusal(await placement(ali, id, false))).toEqual({ status: 409, code: 'page_locked' });
    expect(await e.DB.prepare('SELECT inline FROM databases WHERE page_id = ?').bind(id).first<number>('inline')).toBe(1);
    expect(await changes()).toBe(before);
    expect(await refs(parent)).toEqual([['database', id, '']]);
  });

  it('a parent the caller cannot see answers 403 whether or not it is in the trash (review M3)', async () => {
    const parent = await pageFor([[ali, 'full']]);
    const { id } = await inlineDb(ali, 'Gizli üst', parent);
    // Bea may edit the database itself (its own grants) but cannot see its parent.
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
      e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, 'full')`).bind(`c:${id}`, `u:${bea.id}`),
    ]);
    const live = await refusal(await placement(bea, id, false));
    await e.DB.prepare('UPDATE pages SET trashed_at = ? WHERE id = ?').bind(Date.now(), parent).run();
    const trashed = await refusal(await placement(bea, id, false));
    expect(live).toEqual({ status: 403, code: 'forbidden' });
    expect(trashed).toEqual(live);
  });

  it('?host= says in_page only for a host the caller can see (review M6)', async () => {
    const parent = await pageFor([[ali, 'full']]);
    const { id } = await inlineDb(ali, 'Görünmeyen ev', parent);
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
      e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, 'view')`).bind(`c:${id}`, `u:${bea.id}`),
      e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, 'full')`).bind(`c:${id}`, `u:${ali.id}`),
    ]);
    expect((await json(await send('GET', `/api/databases/${id}?host=${parent}`, ali))).database.in_page).toBe(true);
    expect((await json(await send('GET', `/api/databases/${id}?host=${parent}`, bea))).database.in_page).toBe(false);
  });

  it('moving an inline database out of the pages clears its inline flag; moved back under a page it gets a subpage block (P5-R78)', async () => {
    const { id, parent } = await inlineDb(ali, 'Dışarı çıkan');
    expect((await send('POST', `/api/pages/${id}/move`, ali, { parent: { kind: 'private', id: ali.id } })).status).toBe(200);
    expect(await e.DB.prepare('SELECT inline FROM databases WHERE page_id = ?').bind(id).first<number>('inline')).toBe(0);
    await until(async () => (await refs(parent)).length === 0, 3000, 'the block gone');
    const to = await pageFor([[ali, 'full']]);
    // Back from the private section into a teamspace page.
    expect((await send('POST', `/api/pages/${id}/move`, ali, { parent: { kind: 'page', id: to } })).status).toBe(200);
    await until(async () => (await refs(to)).length === 1, 3000, 'the block in the new page');
    expect(await refs(to)).toEqual([['subpage', id, '']]);
  });

  it('a placement makes two D1 calls and one room call', async () => {
    const { id } = await inlineDb(ali, 'Sayılan');
    const counted = countingDb(e.DB);
    const { placeDatabase } = await import('../src/databases/placement');
    const r = await placeDatabase({ ...e, DB: counted.db } as Env, counted.db, { id: ali.id, role: ali.role }, id, false);
    expect(r).toMatchObject({ ok: true });
    expect(counted.calls()).toBeLessThanOrEqual(2);
  });

  it('moving an inline database to another page moves its database block (link_subpage/unlink_subpage)', async () => {
    const { id, parent } = await inlineDb(ali, 'Taşınan');
    const to = await pageFor([[ali, 'full']]);
    expect((await send('POST', `/api/pages/${id}/move`, ali, { parent: { kind: 'page', id: to } })).status).toBe(200);
    await until(async () => (await refs(to)).length === 1 && (await refs(parent)).length === 0, 3000, 'the block moving along');
    expect(await refs(to)).toEqual([['database', id, '']]);
  });

  it('restoring a trashed inline database relinks its block', async () => {
    const { id, parent } = await inlineDb(ali, 'Geri gelen');
    // Deleting the block in the editor is what trashes it: the room no longer has it.
    await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(parent)), async (inst: PageRoom) => {
      const { removeSubpageBlocks } = await import('@ernation/shared');
      removeSubpageBlocks(inst.document, id, { uid: ali.id });
    });
    expect(await refs(parent)).toEqual([]);
    expect((await send('DELETE', `/api/pages/${id}`, ali)).status).toBe(200);
    const db = await json(await send('GET', `/api/databases/${id}`, ali));
    expect(db.database.trashed).toBe(true);
    expect((await send('POST', `/api/pages/${id}/restore`, ali, {})).status).toBe(200);
    await until(async () => (await refs(parent)).length === 1, 3000, 'the block back');
    expect(await refs(parent)).toEqual([['database', id, '']]);
  });
});

describe('content writes with database tags (REST and MCP update-page, F13)', () => {
  it("an inline database tag is kept only in its database's parent page; a linked tag is kept anywhere; nothing is created", async () => {
    const { id, parent } = await inlineDb(ali, 'Sahipli');
    const elsewhere = await pageFor([[ali, 'full']]);
    const links = await e.DB.prepare('SELECT COUNT(*) AS n FROM linked_views').first<number>('n');
    const md = `Önce\n<database id="${id}"/>\n<database id="${id}" link="${crypto.randomUUID()}"/>\nSonra`;
    expect((await send('PUT', `/api/pages/${elsewhere}/content`, ali, { mode: 'replace', markdown: md })).status).toBe(200);
    expect((await refs(elsewhere)).map(([t, , l]) => [t, l !== ''])).toEqual([['database', true]]);
    expect((await send('PUT', `/api/pages/${parent}/content`, ali, { mode: 'replace', markdown: md })).status).toBe(200);
    expect((await refs(parent)).map(([t, , l]) => [t, l !== ''])).toEqual([['database', false], ['database', true]]);
    // An unknown id is no child either.
    expect((await send('PUT', `/api/pages/${parent}/content`, ali, { mode: 'append', markdown: `<database id="${crypto.randomUUID()}"/>` })).status).toBe(200);
    expect(await refs(parent)).toHaveLength(2);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM linked_views').first<number>('n')).toBe(links);
  });

  it('tags in any case and with single quotes are read as the parser reads them (final review M4)', async () => {
    const { id } = await inlineDb(ali, 'Büyük harf');
    const elsewhere = await pageFor([[ali, 'full']]);
    for (const md of [`<DATABASE id='${id}'/>`, `<Database ID="${id}" />`, `<database id=${id}>`]) {
      expect((await send('PUT', `/api/pages/${elsewhere}/content`, ali, { mode: 'replace', markdown: `Önce\n${md}\nSonra` })).status).toBe(200);
      expect(await refs(elsewhere)).toEqual([]);
    }
  });
});
