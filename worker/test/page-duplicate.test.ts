import { env, runInDurableObject, SELF } from 'cloudflare:test';
import type { Level } from '@ernation/shared';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DUPLICATE_BODY_BYTES, DUPLICATE_HELD_BYTES, DUPLICATE_MAX_PAGES, DUPLICATE_MAX_STREAMED_FILES, DUPLICATE_ROWS_PER_HOUR, DUPLICATES_PER_HOUR } from '../src/pages/duplicate';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { Files } from '../src/files/files-do';
import { FILES_SHARD_BYTES, FILES_TOTAL_BYTES } from '../src/files/routes';
import { room } from '../src/rooms/page-room';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, aclInvariantViolations, type Who } from './helpers';
import { connectRoom, until } from './room-client';
import { FRAGMENT } from '@ernation/shared';
import * as Y from 'yjs';

// Page duplicate (Plan 4 Task 9, P4-R7/R12/R21; parity §2.5 "Sayfayı çoğaltma"): POST
// /api/pages/:id/duplicate copies a page with its body, sub-pages, child databases and files right
// after the original, through the Workspace DO.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@cogalt.test');
  ali = await newUser(owner, 'ali@cogalt.test', 'member');
  bea = await newUser(owner, 'bea@cogalt.test', 'member');
  can = await newUser(owner, 'can@cogalt.test', 'member');
  ts = await createTeamspace(owner, 'Çoğaltma', 'closed');
});
// The hourly duplicate limit (P4-R73 I4) is its own test: every other test starts with none made.
const clearDuplicateLog = () =>
  runInDurableObject(e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace')), (_inst: Workspace, state) => {
    state.storage.sql.exec('DELETE FROM duplicate_log');
  });
beforeEach(clearDuplicateLog);

async function pageFor(grants: [Who, Level][], title = 'Kök'): Promise<string> {
  const id = await insertPage({ title, createdBy: owner.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}
const json = async (res: Response) => (await res.json()) as any;
async function refusal(res: Response) {
  const body = (await res.json()) as { code: string; params?: unknown };
  return { status: res.status, code: body.code };
}
async function child(parent: string, title: string, who: Who = ali): Promise<string> {
  const res = await send('POST', '/api/pages', who, { parent: { kind: 'page', id: parent }, title, subpage_block: false });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  return (await json(res)).page.id;
}
const para = (t: string) => ({ type: 'paragraph', content: [{ type: 'text', text: t, styles: {} }] });
const sub = (id: string, label: string) => ({ type: 'subpage', props: { pageId: id, label } });
const link = (id: string, label: string) => ({ type: 'pageLink', props: { pageId: id, label } });
const image = (url: string) => ({ type: 'image', props: { url, name: 'resim.png' } });
async function setBody(id: string, blocks: unknown[], who: Who = ali) {
  const res = await send('PUT', `/api/pages/${id}/content`, who, { mode: 'replace', blocks });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
}
async function upload(page: string, data: Uint8Array, who: Who = ali): Promise<{ id: string; url: string }> {
  const res = await SELF.fetch(`${ORIGIN}/api/files?page=${page}&name=resim.png`, {
    method: 'POST', headers: { cookie: who.cookie, 'content-type': 'image/png' }, body: data,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { file: { id: string; url: string } }).file;
}
const duplicate = (id: string, who: Who = ali, body: Record<string, unknown> = {}) => send('POST', `/api/pages/${id}/duplicate`, who, body);
async function duplicated(id: string, who: Who = ali, body: Record<string, unknown> = {}) {
  const res = await duplicate(id, who, body);
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  return (await json(res)).page as { id: string; title: string; parent_id: string; position: string; kind: string };
}
const pageRow = (id: string) => e.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first<any>();
const children = async (id: string) =>
  (await e.DB.prepare('SELECT id, title, kind, perm_custom, acl_id FROM pages WHERE parent_id = ? AND trashed_at IS NULL ORDER BY position').bind(id).all<any>()).results;
const blocksOf = async (id: string) => JSON.parse((await pageRow(id)).content_json ?? '[]') as { id: string; type: string; props: Record<string, any> }[];
const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
const pageCount = async () => (await e.DB.prepare('SELECT COUNT(*) AS n FROM pages').first<number>('n'))!;
const fileCount = async () => (await e.DB.prepare('SELECT COUNT(*) AS n FROM files').first<number>('n'))!;
const download = (url: string, who: Who = ali) => SELF.fetch(ORIGIN + url, { headers: { cookie: who.cookie } });
async function withShards(bytes: number[], fn: () => Promise<void>) {
  await e.DB.batch(bytes.map((b, i) => e.DB.prepare('INSERT INTO file_shards (shard, bytes) VALUES (?1, ?2) ON CONFLICT(shard) DO UPDATE SET bytes = excluded.bytes').bind(i, b)));
  try {
    await fn();
  } finally {
    await e.DB.prepare('UPDATE file_shards SET bytes = (SELECT COALESCE(SUM(size), 0) FROM files WHERE files.shard = file_shards.shard), full_bytes = NULL').run();
  }
}

describe('duplicating a page (P4-R7)', () => {
  it('duplicating a page copies its body, sub-pages and a child database right after the original with the same title', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Proje planı');
    const after = await child(top, 'Sonraki');
    const kid = await child(root, 'Alt sayfa');
    await setBody(root, [para('kök gövdesi'), sub(kid, 'Alt sayfa')]);
    await setBody(kid, [para('alt gövde')]);
    const dbRes = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: root }, title: 'Görevler', subpage_block: false });
    const dbId = (await json(dbRes)).page.id as string;
    expect((await send('POST', `/api/databases/${dbId}/rows`, ali, { rows: [{ title: 'Bir' }, { title: 'İki' }] })).status).toBe(201);
    const copy = await duplicated(root);
    expect(copy).toMatchObject({ title: 'Proje planı', parent_id: top, kind: 'page' });
    const order = (await children(top)).map((p) => p.id);
    expect(order).toEqual([root, copy.id, after]);
    const kids = await children(copy.id);
    expect(kids.map((k) => [k.title, k.kind])).toEqual([['Alt sayfa', 'page'], ['Görevler', 'database']]);
    expect(kids.every((k) => k.id !== kid && k.id !== dbId)).toBe(true);
    expect(JSON.stringify(await blocksOf(copy.id))).toContain('kök gövdesi');
    expect(JSON.stringify(await blocksOf(kids[0]!.id))).toContain('alt gövde');
    expect((await children(kids[1]!.id)).map((r) => r.title)).toEqual(['Bir', 'İki']);
    // The copy is created now, by the caller; the original is unchanged.
    expect(await pageRow(copy.id)).toMatchObject({ created_by: ali.id, locked: 0 });
    expect((await children(root)).map((k) => k.id)).toEqual([kid, dbId]);
  });

  it('subpage blocks in the copy point at the copied children; page links still point at the originals', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Bağlı');
    const kid = await child(root, 'Çocuk');
    await setBody(root, [sub(kid, 'Çocuk'), link(kid, 'Çocuk')]);
    const copy = await duplicated(root);
    const [newKid] = await children(copy.id);
    const blocks = await blocksOf(copy.id);
    expect(blocks.map((b) => [b.type, b.props.pageId])).toEqual([['subpage', newKid!.id], ['pageLink', kid]]);
    const md = (await pageRow(copy.id)).content_md as string;
    expect(md).toContain(`<page id="${newKid!.id}">`);
    expect(md).toContain(`<page-link id="${kid}">`);
  });

  it("an inline database's block points at the copied database; a linked view block gets its own copy of the link's settings, not a share (Plan 5 Task 10, F16)", async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Proje özeti');
    const source = await pageFor([[ali, 'full']], 'Kaynak');
    const dbRes = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: root }, title: 'Satır içi', inline: true, subpage_block: false });
    const inline = (await json(dbRes)).page.id as string;
    const other = (await json(await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: source }, title: 'Görevler', subpage_block: false }))).page.id as string;
    const block = crypto.randomUUID();
    const made = (await json(await send('POST', '/api/linked-views', ali, { host: root, block, database: other }))).link as { id: string; views: { id: string }[] };
    // The link's own filter: the copy must carry it.
    const patched = await send('PATCH', `/api/linked-views/${made.id}`, ali, { ops: [{ op: 'update', id: made.views[0]!.id, patch: { name: 'Benim görünümüm' } }] });
    expect(patched.status, await patched.clone().text()).toBe(200);
    await setBody(root, [
      { type: 'database', props: { databaseId: inline, linkId: '' } },
      { id: block, type: 'database', props: { databaseId: other, linkId: made.id } },
    ]);
    const copy = await duplicated(root);
    const [newDb] = await children(copy.id);
    expect(newDb).toMatchObject({ kind: 'database', title: 'Satır içi' });
    expect(await e.DB.prepare('SELECT inline FROM databases WHERE page_id = ?').bind(newDb!.id).first<number>('inline')).toBe(1);
    const blocks = await blocksOf(copy.id);
    expect(blocks.map((b) => b.props.databaseId)).toEqual([newDb!.id, other]);
    const newLink = blocks[1]!.props.linkId as string;
    expect(newLink).not.toBe(made.id);
    const row = await e.DB.prepare('SELECT host_id, block_id, database_id, views FROM linked_views WHERE id = ?').bind(newLink).first<any>();
    // The copy's linked view block has a new id (P7-R93) and its link row names it.
    expect(blocks[1]!.id).not.toBe(block);
    expect(row).toMatchObject({ host_id: copy.id, block_id: blocks[1]!.id, database_id: other });
    expect(JSON.parse(row.views)[0].name).toBe('Benim görünümüm');
    // Not shared: changing the copy's set leaves the original's alone.
    const view = JSON.parse(row.views)[0].id as string;
    expect((await send('PATCH', `/api/linked-views/${newLink}`, ali, { ops: [{ op: 'update', id: view, patch: { name: 'Kopyanın' } }] })).status).toBe(200);
    const original = await e.DB.prepare('SELECT views FROM linked_views WHERE id = ?').bind(made.id).first<string>('views');
    expect(JSON.parse(original!)[0].name).toBe('Benim görünümüm');
    expect((await pageRow(copy.id)).content_md).toContain(`<database id="${other}" link="${newLink}"/>`);
  });

  it('an image block, a files value and a file: icon and cover are copied under the new pages and their URLs rewritten (one copyMany call per used shard); the originals still download', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Dosyalı');
    const img = await upload(root, new Uint8Array([1, 2, 3, 4]));
    const ico = await upload(root, new Uint8Array([5, 6]));
    const cov = await upload(root, new Uint8Array([7]));
    await setBody(root, [image(img.url)]);
    expect((await send('PATCH', `/api/pages/${root}`, ali, { icon: `file:${root}/${ico.id}`, cover: `file:${root}/${cov.id}` })).status).toBe(200);
    const dbRes = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: root }, title: 'Ekler', properties: [{ name: 'Dosya', type: 'files' }], subpage_block: false });
    const db = await json(dbRes);
    const dosya = db.database.schema.properties.find((p: { name: string }) => p.name === 'Dosya').id;
    const [row] = (await json(await send('POST', `/api/databases/${db.page.id}/rows`, ali, { rows: [{ title: 'Satır' }] }))).rows;
    const att = await upload(row.id, new Uint8Array([9, 9, 9]));
    expect((await send('PATCH', `/api/pages/${row.id}/properties`, ali, { values: { [dosya]: [{ name: 'ek.bin', url: att.url }] } })).status).toBe(200);
    const spy = vi.spyOn(Files.prototype, 'copyMany');
    const copy = await duplicated(root);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    const got = await pageRow(copy.id);
    expect(got.icon).toMatch(new RegExp(`^file:${copy.id}/`));
    expect(got.cover).toMatch(new RegExp(`^file:${copy.id}/`));
    expect(got.icon).not.toContain(ico.id);
    const [imgBlock] = await blocksOf(copy.id);
    expect(imgBlock!.props.url).toMatch(new RegExp(`^/api/files/${copy.id}/`));
    expect(new Uint8Array(await (await download(imgBlock!.props.url)).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    const [, newDb] = [null, (await children(copy.id))[0]!];
    const [newRow] = await children(newDb.id);
    const value = JSON.parse((await pageRow(newRow!.id)).props)[dosya] as { url: string }[];
    expect(value[0]!.url).toMatch(new RegExp(`^/api/files/${newRow!.id}/`));
    expect(new Uint8Array(await (await download(value[0]!.url)).arrayBuffer())).toEqual(new Uint8Array([9, 9, 9]));
    // The originals are untouched.
    expect((await download(img.url)).status).toBe(200);
    expect((await download(att.url)).status).toBe(200);
  });

  it("duplicating a page whose button template holds an image copies the image and points the copy's template at it", async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Şablonlu');
    const img = await upload(root, new Uint8Array([4, 3, 2, 1]));
    const button = { type: 'button', props: { name: 'Toplantı notu', icon: '📝', position: 'below', blocks: JSON.stringify([para('Gündem'), image(img.url)]) } };
    await setBody(root, [button]);
    const copy = await duplicated(root);
    const [btn] = await blocksOf(copy.id);
    const template = JSON.parse(btn!.props.blocks as string) as { type: string; props: Record<string, any> }[];
    expect(template.map((b) => b.type)).toEqual(['paragraph', 'image']);
    expect(template[1]!.props.url).toMatch(new RegExp(`^/api/files/${copy.id}/`));
    expect(template[1]!.props.url).not.toContain(img.id);
    expect(new Uint8Array(await (await download(template[1]!.props.url)).arrayBuffer())).toEqual(new Uint8Array([4, 3, 2, 1]));
    // The original's template is untouched and its file still downloads.
    expect(JSON.parse((await blocksOf(root))[0]!.props.blocks as string)[1].props.url).toBe(img.url);
    expect((await download(img.url)).status).toBe(200);
    // The copy's markdown carries the rewritten address too.
    expect((await pageRow(copy.id)).content_md).toContain(template[1]!.props.url);
  });

  it('files on two shards are copied with one call per shard (P4-R12)', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'İki parça');
    const a = await upload(root, new Uint8Array([1]));
    let b = a;
    await withShards([FILES_SHARD_BYTES - 1], async () => {
      b = await upload(root, new Uint8Array([2, 2]));
    });
    expect(await e.DB.prepare('SELECT shard FROM files WHERE id = ?').bind(b.id).first('shard')).toBe(1);
    await setBody(root, [image(a.url), image(b.url)]);
    const spy = vi.spyOn(Files.prototype, 'copyMany');
    const copy = await duplicated(root);
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
    const urls = (await blocksOf(copy.id)).map((x) => x.props.url as string);
    const shards = await Promise.all(urls.map((u) => e.DB.prepare('SELECT shard FROM files WHERE id = ?').bind(u.split('/').pop()).first('shard')));
    expect(shards).toEqual([0, 1]);
    for (const [u, want] of [[urls[0]!, [1]], [urls[1]!, [2, 2]]] as const) expect(new Uint8Array(await (await download(u)).arrayBuffer())).toEqual(new Uint8Array(want));
  });

  it('a file whose shard is full is streamed to the first shard with room; more than DUPLICATE_MAX_STREAMED_FILES such files → storage_full and nothing written (P4-R12)', async () => {
    expect(DUPLICATE_MAX_STREAMED_FILES).toBe(5);
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Dolu parça');
    const one = await upload(root, new Uint8Array([4, 4]));
    await setBody(root, [image(one.url)]);
    let copyId = '';
    await withShards([FILES_SHARD_BYTES], async () => {
      copyId = (await duplicated(root)).id;
    });
    const [blk] = await blocksOf(copyId);
    expect(await e.DB.prepare('SELECT shard FROM files WHERE id = ?').bind(blk!.props.url.split('/').pop()).first('shard')).toBe(1);
    expect(new Uint8Array(await (await download(blk!.props.url)).arrayBuffer())).toEqual(new Uint8Array([4, 4]));
    // Eleven files on the full shard: refused, no page and no files row written.
    const many = await child(top, 'Çok dosya');
    const ups: { url: string }[] = [];
    for (let i = 0; i < DUPLICATE_MAX_STREAMED_FILES + 1; i++) ups.push(await upload(many, new Uint8Array([i])));
    await setBody(many, ups.map((u) => image(u.url)));
    const [pages, files] = [await pageCount(), await fileCount()];
    await withShards([FILES_SHARD_BYTES], async () => {
      expect(await refusal(await duplicate(many))).toEqual({ status: 413, code: 'storage_full' });
    });
    expect([await pageCount(), await fileCount()]).toEqual([pages, files]);
  });

  it('an object answering storage_full marks its shard full and nothing is written (P4-R12)', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Nesne dolu');
    const f = await upload(root, new Uint8Array([3]));
    await setBody(root, [image(f.url)]);
    const [pages, files] = [await pageCount(), await fileCount()];
    const spy = vi.spyOn(Files.prototype, 'copyMany').mockResolvedValueOnce('storage_full');
    try {
      expect(await refusal(await duplicate(root))).toEqual({ status: 413, code: 'storage_full' });
    } finally {
      spy.mockRestore();
    }
    expect([await pageCount(), await fileCount()]).toEqual([pages, files]);
    expect(await e.DB.prepare('SELECT full_bytes FROM file_shards WHERE shard = 0').first('full_bytes')).not.toBeNull();
    await e.DB.prepare('UPDATE file_shards SET full_bytes = NULL').run();
  });

  it('every body with a block is read into the DO and its blocks get new ids (P7-R93; was P4-R21: only bodies naming a page or file); an empty body is copied D1-side', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Okunan');
    const plain = await child(root, 'Düz');
    const linked = await child(root, 'Bağlantılı');
    const grand = await child(linked, 'Torun');
    await setBody(root, [para('düz kök')]);
    await setBody(plain, [para('düz metin')]);
    await setBody(linked, [sub(grand, 'Torun')]);
    const empty = await child(root, 'Boş');
    const copy = await duplicated(root);
    const read = await runInDurableObject(ws(), (inst: Workspace) => inst.lastDuplicate?.bodiesRead ?? null);
    expect([...read!].sort()).toEqual([root, plain, linked].sort());
    expect(read).not.toContain(empty);
    const kids = await children(copy.id);
    const copied = await blocksOf(kids[0]!.id);
    expect(JSON.stringify(copied)).toContain('düz metin');
    expect(copied[0]!.id).not.toBe((await blocksOf(plain))[0]!.id);
  });

  it('more than 20 MB of bodies → duplicate_too_large; at most 16 MB of body text is held while rewriting (P4-R73 I3, I4)', async () => {
    expect(DUPLICATE_BODY_BYTES).toBe(20 * 1024 * 1024);
    expect(DUPLICATE_HELD_BYTES).toBe(16 * 1024 * 1024);
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Büyük gövde');
    const kid = await child(root, 'Çocuk');
    await setBody(root, [sub(kid, 'Çocuk'), para('x'.repeat(5000))]);
    const res = await runInDurableObject(ws(), async (inst: Workspace) => {
      const limits = { ...inst.duplicateLimits };
      inst.duplicateLimits.bodyBytes = 1000;
      try {
        return await inst.duplicatePages({ id: ali.id, role: ali.role }, root);
      } finally {
        inst.duplicateLimits = limits;
      }
    });
    expect(res).toMatchObject({ ok: false, status: 413, code: 'duplicate_too_large' });
    // Bodies to rewrite are read a few at a time (here one per read): every one is still rewritten.
    const more = await child(root, 'İkinci çocuk');
    await setBody(kid, [sub(more, 'İkinci çocuk')]);
    const copy = await runInDurableObject(ws(), async (inst: Workspace) => {
      const limits = { ...inst.duplicateLimits };
      inst.duplicateLimits.readBytes = 10;
      try {
        return await inst.duplicatePages({ id: ali.id, role: ali.role }, root);
      } finally {
        inst.duplicateLimits = limits;
      }
    });
    expect(copy.ok).toBe(true);
    const newRoot = JSON.parse((copy as { value: string }).value).page.id as string;
    const [newKid] = await children(newRoot);
    expect((await blocksOf(newRoot))[0]!.props.pageId).toBe(newKid!.id);
    const [newMore] = (await children(newRoot)).filter((k) => k.title === 'İkinci çocuk');
    expect((await blocksOf(newKid!.id))[0]!.props.pageId).toBe(newMore!.id);
  });

  it('a file of a page the caller cannot see is not copied and its URL stays (P4-R73 C2)', async () => {
    const hidden = await pageFor([[owner, 'full']], 'Gizli dosyalı');
    const secret = await upload(hidden, new Uint8Array([7, 7, 7]), owner);
    expect((await download(secret.url)).status).toBe(404);
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Başkasının dosyası');
    await e.DB.prepare('UPDATE pages SET content_json = ?2, icon = ?3 WHERE id = ?1')
      .bind(root, JSON.stringify([{ id: 'b1', type: 'image', props: { url: secret.url }, children: [] }]), `file:${hidden}/${secret.id}`).run();
    const files = await fileCount();
    const copy = await duplicated(root);
    expect(await fileCount()).toBe(files);
    expect((await blocksOf(copy.id))[0]!.props.url).toBe(secret.url);
    expect((await pageRow(copy.id)).icon).toBe(`file:${hidden}/${secret.id}`);
    expect((await download(secret.url)).status).toBe(404);
  });

  it('only files of media blocks, files values, icons and covers are copied; a link to a file is not (P4-R73 M2)', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Bağlantılı dosya');
    const f = await upload(root, new Uint8Array([1]));
    await setBody(root, [{ type: 'paragraph', content: [{ type: 'link', href: f.url, content: [{ type: 'text', text: 'dosya', styles: {} }] }] }]);
    const files = await fileCount();
    const copy = await duplicated(root);
    expect(await fileCount()).toBe(files);
    expect(JSON.stringify(await blocksOf(copy.id))).toContain(f.url);
  });

  it('a large body is scanned for its files in the DO, about one row read per body (P4-R75)', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Uzun gövdeli');
    const kid = await child(root, 'Uzun çocuk');
    const f = await upload(kid, new Uint8Array([5, 5]));
    // ~360 KB of block JSON: 2,000 paragraphs and one image (json_tree read ~24,000 rows for it).
    await setBody(kid, [...Array.from({ length: 2000 }, (_, i) => para(`Paragraf ${i}: biraz metin, biraz daha metin, ve biraz daha.`)), image(f.url)]);
    const bytes = (await e.DB.prepare('SELECT length(content_json) AS n FROM pages WHERE id = ?').bind(kid).first<number>('n'))!;
    expect(bytes).toBeGreaterThan(300_000);
    const { read, page } = await runInDurableObject(ws(), async (inst: Workspace) => {
      const counting = countingDb(e.DB);
      const own = inst as unknown as { env: Env };
      const real = own.env;
      own.env = { ...real, DB: counting.db };
      try {
        const r = await inst.duplicatePages({ id: ali.id, role: ali.role }, root);
        return { read: counting.rowsRead(), page: r.ok ? (JSON.parse(r.value).page.id as string) : null };
      } finally {
        own.env = real;
      }
    });
    console.log(`duplicate with a ${bytes}-byte body: ${read} rows read`);
    expect(read).toBeLessThanOrEqual(1_000);
    const [newKid] = await children(page!);
    const img = (await blocksOf(newKid!.id)).at(-1)!;
    expect(img.props.url).toMatch(new RegExp(`^/api/files/${newKid!.id}/`));
  });

  it('DUPLICATES_PER_HOUR duplicates in an hour, then 429 duplicate_limited with Retry-After (P4-R73 I4)', async () => {
    expect(DUPLICATES_PER_HOUR).toBe(10);
    const top = await pageFor([[ali, 'full'], [bea, 'full']]);
    const root = await child(top, 'Sık kopyalanan');
    for (let i = 0; i < DUPLICATES_PER_HOUR; i++) await duplicated(root, ali, { subpage_block: false });
    const res = await duplicate(root, ali, { subpage_block: false });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await json(res)).toMatchObject({ code: 'duplicate_limited', params: { max: DUPLICATES_PER_HOUR } });
    // Per person: someone else still may.
    expect((await duplicate(root, bea, { subpage_block: false })).status).toBe(201);
  });

  it('a per-person hourly budget of rows written by duplicates: past DUPLICATE_ROWS_PER_HOUR, 429 duplicate_limited with Retry-After (P4-R83 I3)', async () => {
    expect(DUPLICATE_ROWS_PER_HOUR).toBe(15_000);
    const top = await pageFor([[can, 'full'], [bea, 'full']]);
    const root = await child(top, 'Ağır kopya', can);
    for (let i = 0; i < 4; i++) await child(root, `Alt ${i}`, can);
    // One copy writes the rows of 5 pages; the DO counts what D1 reports.
    const first = await runInDurableObject(ws(), async (inst: Workspace) => {
      const r = await inst.duplicatePages({ id: can.id, role: can.role }, root, { title: 'Kopya 1' });
      return { ok: r.ok, rows: inst.lastDuplicate?.rowsWritten ?? 0 };
    });
    expect(first.ok).toBe(true);
    expect(first.rows).toBeGreaterThanOrEqual(5 * 5);
    // A budget the next copy reaches: it still goes (the budget was not spent yet), the one after is refused.
    const saved = await runInDurableObject(ws(), (inst: Workspace) => {
      const was = inst.duplicateRowsPerHour;
      inst.duplicateRowsPerHour = first.rows + 1;
      return was;
    });
    try {
      expect((await duplicate(root, can, { subpage_block: false })).status).toBe(201);
      const res = await duplicate(root, can, { subpage_block: false });
      expect(res.status).toBe(429);
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(await json(res)).toMatchObject({ code: 'duplicate_limited', params: { max: DUPLICATES_PER_HOUR, rows: first.rows + 1 } });
      // Per person: someone else still may.
      expect((await duplicate(root, bea, { subpage_block: false })).status).toBe(201);
    } finally {
      await runInDurableObject(ws(), (inst: Workspace) => {
        inst.duplicateRowsPerHour = saved;
      });
    }
  });

  it('a body rewrite that fails after the copy is written says so: rewrite_incomplete (P4-R83 m4)', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Yarım kalan');
    const kid = await child(root, 'Çocuk');
    await setBody(root, [sub(kid, 'Çocuk')]);
    // Bodies over one read are rewritten after the copy's batch (P7-R93: smaller ones in it, so a
    // failed read there refuses the whole duplicate); two bodies and a tiny read make that happen here.
    await setBody(kid, [para('çocuk gövdesi')]);
    const answer = await runInDurableObject(ws(), async (inst: Workspace) => {
      const own = inst as unknown as { env: Env };
      const real = own.env;
      const limits = { ...inst.duplicateLimits };
      inst.duplicateLimits.readBytes = 10;
      const failing = new Set<D1PreparedStatement>();
      // The rewrite's body read fails, as a D1 error would.
      const db = new Proxy(real.DB, {
        get(t, prop) {
          if (prop === 'prepare') {
            return (sql: string) => {
              const st = t.prepare(sql);
              if (!sql.includes('SELECT id, content_json FROM pages')) return st;
              const bind = st.bind.bind(st);
              return Object.assign(st, { bind: (...v: unknown[]) => { const b = bind(...v); failing.add(b); return b; } });
            };
          }
          if (prop === 'batch') return async (list: D1PreparedStatement[]) => { if (list.some((x) => failing.has(x))) throw new Error('D1 is down'); return t.batch(list); };
          const v = Reflect.get(t, prop);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      own.env = { ...real, DB: db };
      try {
        const r = await inst.duplicatePages({ id: ali.id, role: ali.role }, root);
        return r.ok ? JSON.parse(r.value) : r;
      } finally {
        own.env = real;
        inst.duplicateLimits = limits;
      }
    });
    expect(answer).toMatchObject({ rewrite_incomplete: true, page: { title: 'Yarım kalan' } });
    // The copy stands; its body still points at the original's child.
    expect(JSON.stringify(await blocksOf(answer.page.id))).toContain(kid);
    // A normal copy says nothing.
    const fine = await duplicate(root, ali, { subpage_block: false });
    expect(await json(fine)).not.toHaveProperty('rewrite_incomplete');
  });

  it('a sub-page the caller cannot see is not copied and its title is nowhere in the response', async () => {
    const top = await pageFor([[ali, 'full'], [bea, 'full']]);
    const root = await child(top, 'Karışık', bea);
    const secret = await child(root, 'Gizli plan başlığı', bea);
    await child(secret, 'Gizli torun', bea);
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(secret),
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || ?1 WHERE parent_id = ?1`).bind(secret),
      e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'full')`).bind(`c:${secret}`, `u:${bea.id}`),
    ]);
    const open = await child(root, 'Açık', bea);
    const res = await duplicate(root);
    const raw = await res.text();
    expect(res.status).toBe(201);
    expect(raw).not.toContain('Gizli');
    const copy = JSON.parse(raw).page;
    expect((await children(copy.id)).map((k) => k.title)).toEqual(['Açık']);
    expect(open).toBeTruthy();
  });

  it('a sub-page with its own permissions keeps the same grants in the copy', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'İzinli');
    const own = await child(root, 'Kendi izni');
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(own),
      e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'full'), (?1, ?3, 'view')`).bind(`c:${own}`, `u:${ali.id}`, `u:${can.id}`),
    ]);
    const copy = await duplicated(root);
    const [k] = await children(copy.id);
    expect(k).toMatchObject({ perm_custom: 1, acl_id: `c:${k!.id}` });
    const grants = (await e.DB.prepare('SELECT principal, level FROM acl_grants WHERE acl_id = ? ORDER BY principal').bind(`c:${k!.id}`).all()).results;
    expect(grants).toEqual((await e.DB.prepare('SELECT principal, level FROM acl_grants WHERE acl_id = ? ORDER BY principal').bind(`c:${own}`).all()).results);
    // The copy itself inherits from where it is (its place: the original's parent).
    expect(await pageRow(copy.id)).toMatchObject({ perm_custom: 0, acl_id: `c:${top}` });
  });

  it('over the files quota → storage_full and no page or files row is written', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Kota');
    const f = await upload(root, new Uint8Array([1, 2, 3]));
    await setBody(root, [image(f.url)]);
    const real = (await e.DB.prepare(`SELECT value FROM meta WHERE key = 'files_bytes'`).first<string>('value'))!;
    const [pages, files] = [await pageCount(), await fileCount()];
    await e.DB.prepare(`UPDATE meta SET value = ? WHERE key = 'files_bytes'`).bind(String(FILES_TOTAL_BYTES - 1)).run();
    try {
      expect(await refusal(await duplicate(root))).toEqual({ status: 413, code: 'storage_full' });
    } finally {
      await e.DB.prepare(`UPDATE meta SET value = ? WHERE key = 'files_bytes'`).bind(real).run();
    }
    expect([await pageCount(), await fileCount()]).toEqual([pages, files]);
  });

  it('a page in a database row’s body duplicates next to itself (its parent is the row)', async () => {
    const top = await pageFor([[ali, 'full']]);
    const db = (await json(await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: top }, title: 'Satırlı', subpage_block: false }))).page.id;
    const [r] = (await json(await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'Satır' }] }))).rows;
    const under = await child(r.id, 'Satır altı');
    const copy = await duplicated(under);
    expect(copy).toMatchObject({ title: 'Satır altı', parent_id: r.id });
    expect((await pageRow(copy.id)).under_row).toBe(1);
  });

  it('a viewer of the parent cannot duplicate (403); an invisible page → 404', async () => {
    const top = await pageFor([[ali, 'full'], [can, 'view']]);
    const root = await child(top, 'Salt okunur');
    expect(await refusal(await duplicate(root, can))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await duplicate(root, bea))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await duplicate(crypto.randomUUID(), ali))).toEqual({ status: 404, code: 'page_not_found' });
  });

  it("the root's latest typing (room open, not yet flushed) is in the copy", async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Canlı');
    await setBody(root, [para('önce')]);
    const client = await connectRoom(root, { cookie: ali.cookie, origin: ORIGIN });
    await client.synced;
    const frag = client.doc.getXmlFragment(FRAGMENT);
    // Type into the first paragraph's text.
    const walk = (n: Y.XmlElement | Y.XmlFragment): Y.XmlText | null => {
      for (const c of n.toArray()) {
        if (c instanceof Y.XmlText) return c;
        if (c instanceof Y.XmlElement) {
          const t = walk(c);
          if (t) return t;
        }
      }
      return null;
    };
    walk(frag)!.insert(5, ' sonra yazıldı');
    await client.roundTrip();
    expect((await pageRow(root)).content_json).not.toContain('sonra yazıldı');
    const copy = await duplicated(root);
    expect(JSON.stringify(await blocksOf(copy.id))).toContain('sonra yazıldı');
    client.close();
  });

  it('a copy under a page gets a subpage block in the parent; subpage_block: false adds none', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Bloklu');
    const copy = await duplicated(root);
    await until(async () => (await (await room(e, top)).currentMarkdown()).markdown.includes(copy.id), 5000, 'subpage block of the copy');
    const silent = await duplicated(root, ali, { subpage_block: false });
    await new Promise((r) => setTimeout(r, 200));
    expect((await (await room(e, top)).currentMarkdown()).markdown).not.toContain(silent.id);
  });
});

describe('duplicate limits (P4-R21)', () => {
  /** A page with `n - 1` pages under it (ten levels of children), inserted directly. */
  async function bigTree(n: number): Promise<string> {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, `Ağaç ${n}`);
    await e.DB.prepare(
      `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?2)
       INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, position, content_json, content_md, content_text)
       SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
              ?1, 'page', r.space_kind, r.space_id, r.acl_id, 'Sayfa ' || i, 'sayfa ' || i, 'metin ' || i, r.created_by, r.created_at, r.created_by, r.created_at,
              'a' || printf('%05d', i), '[{"id":"x","type":"paragraph","props":{},"content":[{"type":"text","text":"metin","styles":{}}],"children":[]}]', 'metin', 'metin'
       FROM k, pages r WHERE r.id = ?1`,
    ).bind(root, n - 1).run();
    return root;
  }

  it('DUPLICATE_MAX_PAGES + 1 pages → duplicate_too_large', async () => {
    const root = await bigTree(DUPLICATE_MAX_PAGES + 1);
    const before = await pageCount();
    const res = await duplicate(root);
    const body = await json(res);
    expect(res.status).toBe(413);
    expect(body).toMatchObject({ code: 'duplicate_too_large', params: { max: DUPLICATE_MAX_PAGES } });
    expect(await pageCount()).toBe(before);
  });

  it('a duplicate of DUPLICATE_MAX_PAGES pages, each with an image and the root with a subpage block of each, writes ≤ 10,000 rows (P4-R73 I4, M1)', async () => {
    const top = await pageFor([[ali, 'full']]);
    const root = await child(top, 'Dolu ağaç');
    // Every page an image of its own file (rows inserted directly), the root a subpage block per child.
    const kids = Array.from({ length: DUPLICATE_MAX_PAGES - 1 }, (_, i) => ({ id: crypto.randomUUID(), file: crypto.randomUUID(), i }));
    for (let at = 0; at < kids.length; at += 250) {
      const part = kids.slice(at, at + 250).map((k) => ({
        ...k, json: JSON.stringify([{ id: 'b', type: 'image', props: { url: `/api/files/${k.id}/${k.file}`, name: 'r.png' }, children: [] }]),
      }));
      await e.DB.batch([
        e.DB.prepare(
          `INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, position, content_json, content_md, content_text)
           SELECT j.value ->> '$.id', ?1, 'page', r.space_kind, r.space_id, r.acl_id, 'Sayfa ' || (j.value ->> '$.i'), 'sayfa', 'metin', r.created_by, r.created_at, r.created_by, r.created_at,
                  'a' || printf('%05d', j.value ->> '$.i'), j.value ->> '$.json', 'metin', 'metin'
           FROM json_each(?2) j, pages r WHERE r.id = ?1`,
        ).bind(root, JSON.stringify(part)),
        e.DB.prepare(
          `INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at, shard)
           SELECT j.value ->> '$.file', j.value ->> '$.id', 'r.png', 'image/png', 3, 1, ?2, 0, 0 FROM json_each(?1) j`,
        ).bind(JSON.stringify(part), ali.id),
      ]);
    }
    await e.DB.prepare('UPDATE pages SET content_json = ?2 WHERE id = ?1')
      .bind(root, JSON.stringify(kids.map((k) => ({ id: `s${k.i}`, type: 'subpage', props: { pageId: k.id, label: `Sayfa ${k.i}` }, children: [] })))).run();
    const { written, read, ms } = await runInDurableObject(ws(), async (inst: Workspace) => {
      const counting = countingDb(e.DB);
      const own = inst as unknown as { env: Env };
      const real = own.env;
      own.env = { ...real, DB: counting.db };
      try {
        const t0 = Date.now();
        const r = await inst.duplicatePages({ id: ali.id, role: ali.role }, root);
        expect(r.ok).toBe(true);
        return { written: counting.rowsWritten(), read: counting.rowsRead(), ms: Date.now() - t0 };
      } finally {
        own.env = real;
      }
    });
    console.log(`duplicate of ${DUPLICATE_MAX_PAGES} pages with an image each: ${written} rows written, ${read} rows read, lock held ${ms} ms`);
    // P7-R85: each copied page also enters pages_recent (P7-R80), so the cap is 700 pages to stay ≤ 10,000.
    expect(DUPLICATE_MAX_PAGES).toBe(700);
    expect(written).toBeLessThanOrEqual(10_000);
    // Rows read stay bounded at the caps (P4-R75: the free plan reads 5 M rows a day).
    expect(read).toBeLessThanOrEqual(50_000);
  });
});

// Last in the file, after every write above: the ACL invariant the search `in` walk relies on (P6-R62).
it('leaves every page under a page or database on its parent’s ACL or its own c:<id>', async () => {
  expect(await aclInvariantViolations()).toEqual([]);
});
