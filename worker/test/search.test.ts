import { env, runInDurableObject } from 'cloudflare:test';
import { myAclsSql } from '../src/acl/acl';
import { ALL_CAPABILITIES, normalizeForSearch, type Block, type InlineContent, type Level, type SearchResult } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AuthUser } from '../src/auth/session';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { runTool } from '../src/mcp/tools';
import { listRecent, searchAclSql, searchPages } from '../src/search/search';
import { flushStatements } from '../src/rooms/flush';
import type { RoomClock } from '../src/rooms/schedule';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, type Who } from './helpers';

// Workspace search (Plan 6 Task 1, spec §12, Review Focus 1): POST /api/search and the MCP
// `search` tool over titles, bodies and row values. A page the reader cannot see is never
// returned, counted or named, and never shows in a snippet, a parent or an `in` answer.

const e = env as unknown as Env;
let owner: Who;
let member: Who;
let guest: Who;
let other: Who;
let genel = '';
let kapali = '';

beforeAll(async () => {
  owner = await bootstrapOwner('owner@search.test');
  genel = await createTeamspace(owner, 'Genel', 'open');
  kapali = await createTeamspace(owner, 'Kapalı', 'closed');
  member = await newUser(owner, 'member@search.test', 'member');
  other = await newUser(owner, 'other@search.test', 'member');
  guest = await newUser(owner, 'guest@search.test', 'guest');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: genel }));

const searchRaw = (who: Who, body: Record<string, unknown>) => send('POST', '/api/search', who, body);
async function find(who: Who, body: Record<string, unknown>): Promise<SearchResult> {
  const res = await searchRaw(who, body);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as SearchResult;
}
const titles = (r: SearchResult) => r.results.map((h) => h.title);
const idsOf = (r: SearchResult) => r.results.map((h) => h.id);
async function code(res: Response) {
  return { status: res.status, code: ((await res.json()) as { code: string }).code };
}

const t = (text: string, styles: Record<string, unknown> = {}): InlineContent => ({ type: 'text', text, styles }) as InlineContent;
const para = (...content: InlineContent[]): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content, children: [] });
const subpage = (pageId: string, label: string): Block => ({ id: crypto.randomUUID(), type: 'subpage', props: { pageId, label }, children: [] });
const pageMention = (id: string, label: string): InlineContent => ({ type: 'mention', props: { kind: 'page', id, date: '', label }, content: undefined });

/** The page room's D1 copy of a body (rooms/flush.ts), as a flush writes it. */
async function setBody(id: string, blocks: Block[]) {
  await e.DB.batch(flushStatements(e.DB, id, blocks, { lastEditAt: Date.now(), lastEditBy: owner.id } as RoomClock));
}
async function ownAcl(id: string, grants: [Who, Level][]) {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}
/** `count` pages titled `${prefix} <i>` (and `body` as their search body) in one statement; the FTS trigger indexes each. */
async function bulk(count: number, prefix: string, where: { teamspace?: string; privateOf?: string; parent?: string }, opts: { body?: string; edited?: (i: string) => string } = {}) {
  let kind: string, parentId: string, space: string, spaceKind: string, acl: string;
  if (where.parent) {
    const p = (await e.DB.prepare('SELECT space_kind, space_id, acl_id FROM pages WHERE id = ?').bind(where.parent).first<{ space_kind: string; space_id: string; acl_id: string }>())!;
    [kind, parentId, spaceKind, space, acl] = ['page', where.parent, p.space_kind, p.space_id, p.acl_id];
  } else if (where.teamspace) [kind, parentId, spaceKind, space, acl] = ['teamspace', where.teamspace, 'teamspace', where.teamspace, `t:${where.teamspace}`];
  else [kind, parentId, spaceKind, space, acl] = ['private', where.privateOf!, 'private', where.privateOf!, `p:${where.privateOf}`];
  await e.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
     INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_text, position,
                        created_by, created_at, edited_by, edited_at)
     SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
            ?3, ?2, ?7, ?4, ?5, ?6 || ' ' || i, ?10 || ' ' || i, ?8, ?8, 'a' || printf('%05d', i), ?9, ${opts.edited ? opts.edited('i') : '1'}, ?9, ${opts.edited ? opts.edited('i') : '1'} FROM n`,
  ).bind(count, kind, parentId, space, acl, prefix, spaceKind, opts.body ?? '', owner.id, normalizeForSearch(prefix)).run();
}

describe('what search matches', () => {
  it('a word in the body finds the page with hit "body" and a snippet around it', async () => {
    const id = await insertPage({ title: 'Haftalık not', createdBy: owner.id, teamspace: genel });
    await setBody(id, [para(t('Giriş. ' + 'dolgu '.repeat(50))), para(t('Sonunda kararlaştırıldı ki toplantı ertelenir. ' + 'son '.repeat(40)))]);
    const r = await find(member, { q: 'kararlastirildi' });
    expect(idsOf(r)).toEqual([id]);
    const hit = r.results[0]!;
    expect(hit).toMatchObject({ hit: 'body', kind: 'page', title: 'Haftalık not', parent: null, space_kind: 'teamspace', space_id: genel, created_by: owner.id });
    expect(hit.snippet).toContain('kararlaştırıldı');
    expect(hit.snippet!.length).toBeLessThanOrEqual(180);
    expect(hit.snippet!.startsWith('Giriş')).toBe(false);
  });

  it('a snippet finds the word as written, also where folding changes the length (Hangul)', async () => {
    const id = await insertPage({ title: 'Seyahat notu', createdBy: owner.id, teamspace: genel });
    await setBody(id, [para(t('여행 '.repeat(120) + '부산항 도착 ' + '끝 '.repeat(20)))]);
    const r = await find(member, { q: '부산항' });
    expect(r.results.map((h) => h.hit)).toEqual(['body']);
    expect(r.results[0]!.snippet).toContain('부산항');
  });

  it('"is agaci" finds "İş Ağacı" in a title and in a body', async () => {
    const inTitle = await insertPage({ title: 'İş Ağacı planı', createdBy: owner.id, teamspace: genel });
    const inBody = await insertPage({ title: 'Başka sayfa', createdBy: owner.id, teamspace: genel });
    await setBody(inBody, [para(t('Burada İş Ağacı anlatılır.'))]);
    const r = await find(member, { q: 'is agaci' });
    expect(r.results.map((h) => [h.id, h.hit])).toEqual([[inTitle, 'title'], [inBody, 'body']]);
    expect(r.results[1]!.snippet).toContain('İş Ağacı');
    expect(r.results[0]!.snippet).toBeNull();
  });

  it('"proje bütçe" finds a page titled "Proje" whose body says "bütçe"', async () => {
    const id = await insertPage({ title: 'Projeksiyon', createdBy: owner.id, teamspace: genel });
    await setBody(id, [para(t('Bu yılın bütçesi onaylandı.'))]);
    const r = await find(member, { q: 'proje bütçe' });
    expect(r.results.map((h) => [h.id, h.hit])).toEqual([[id, 'body']]);
    expect(r.results[0]!.snippet).toContain('bütçesi');
  });

  it('a rich_text value of a row is found with hit "props"; a select option name is not', async () => {
    const { id: db, schema } = await newDb(owner, 'Kayıtlar', [
      { name: 'Not', type: 'rich_text' },
      { name: 'Renk', type: 'select', config: { options: [{ name: 'Turuncumsu', color: 'orange' }] } },
    ], [[member, 'view']]);
    const opt = (schema.properties.find((p) => p.name === 'Renk') as { config: { options: { id: string }[] } }).config.options[0]!.id;
    const [row] = await rows(owner, db, [{ title: 'Satır bir', values: { [pid(schema, 'Not')]: [t('Gizemli '), t('anahtar', { bold: true })], [pid(schema, 'Renk')]: opt } }]);
    const r = await find(member, { q: 'gizemli anahtar' });
    expect(r.results).toEqual([expect.objectContaining({ id: row.id, kind: 'row', hit: 'props', snippet: null, parent: { id: db, title: 'Kayıtlar', kind: 'database' } })]);
    expect((await find(member, { q: 'turuncumsu' })).results).toEqual([]);
  });

  it('best: title hits come before body hits', async () => {
    const titled = await insertPage({ title: 'Kalkanlı başlık', createdBy: owner.id, teamspace: genel });
    // Newer, but its word is only in the body.
    const bodied = await insertPage({ title: 'Sıradan', createdBy: owner.id, teamspace: genel });
    await setBody(bodied, [para(t('kalkanlı bir metin'))]);
    const r = await find(member, { q: 'kalkanli' });
    expect(r.results.map((h) => [h.id, h.hit])).toEqual([[titled, 'title'], [bodied, 'body']]);
  });

  it('"exact phrase" matches only those words in that order', async () => {
    const yes = await insertPage({ title: 'Lacivert deniz kıyısı', createdBy: owner.id, teamspace: genel });
    await insertPage({ title: 'Deniz lacivert', createdBy: owner.id, teamspace: genel });
    await insertPage({ title: 'Lacivertler denizde', createdBy: owner.id, teamspace: genel });
    expect(idsOf(await find(member, { q: '"lacivert deniz"' }))).toEqual([yes]);
    expect((await find(member, { q: 'lacivert deniz' })).results).toHaveLength(3);
  });

  it('a body word of a private page yields nothing for the member, not even a snippet', async () => {
    const id = await insertPage({ title: 'Kişisel', createdBy: owner.id, privateOf: owner.id });
    await setBody(id, [para(t('maaşbordrosu tutarları'))]);
    const r = await find(member, { q: 'maasbordrosu' });
    expect(r).toEqual({ results: [], next_cursor: null, truncated: false });
    expect(idsOf(await find(owner, { q: 'maasbordrosu' }))).toEqual([id]);
  });

  it('a word only in a hidden child\'s title, present in the visible parent\'s subpage block, finds nothing and no snippet shows it', async () => {
    const parent = await insertPage({ title: 'Açık üst', createdBy: owner.id, teamspace: genel });
    const child = await insertPage({ title: 'Primtablosu gizli', createdBy: owner.id, parent });
    await ownAcl(child, [[owner, 'full']]);
    await setBody(parent, [para(t('Açık metin '), pageMention(child, 'Primtablosu gizli')), subpage(child, 'Primtablosu gizli')]);
    const stored = (await e.DB.prepare('SELECT content_text, search_body FROM pages WHERE id = ?').bind(parent).first<{ content_text: string; search_body: string }>())!;
    expect(stored.content_text).not.toContain('Primtablosu');
    expect(stored.search_body).not.toContain('primtablosu');
    expect(await find(member, { q: 'primtablosu' })).toEqual({ results: [], next_cursor: null, truncated: false });
    // The owner finds the child by its title, and the parent's body still holds no label.
    const mine = await find(owner, { q: 'primtablosu' });
    expect(mine.results.map((h) => [h.id, h.hit])).toEqual([[child, 'title']]);
    const viaParent = await find(member, { q: 'acik metin' });
    expect(viaParent.results.map((h) => h.snippet).join(' ')).not.toContain('Primtablosu');
  });
});

describe('who sees what', () => {
  it('a page the member cannot see is never returned, counted or named (300 hidden matches before a visible one)', async () => {
    const ts = await createTeamspace(owner, 'Arama alanı', 'open');
    const visible = await insertPage({ title: 'Seyahatname notları', createdBy: owner.id, teamspace: ts });
    await bulk(300, 'seyahatname seyahatname', { privateOf: owner.id }, { body: 'seyahatname' });
    const r = await find(member, { q: 'seyahatname' });
    expect(r).toEqual({ results: [expect.objectContaining({ id: visible, hit: 'title' })], next_cursor: null, truncated: false });
    // Date sorts too: neither the result list nor `truncated` tells of the hidden pages.
    expect(await find(member, { q: 'seyahatname', sort: 'edited_desc' })).toEqual({ results: [expect.objectContaining({ id: visible })], next_cursor: null, truncated: false });
    // The same answer as a word nobody has.
    expect((await find(member, { q: 'seyahatnameyok' })).results).toEqual([]);
  });

  it('1,000 newer hidden matches leave the visible page in every sort, with truncated false and no cursor (P6-R61)', async () => {
    const ts = await createTeamspace(owner, 'Zümrüt alanı', 'open');
    const visible = await insertPage({ title: 'Zümrütlü görünür', createdBy: owner.id, teamspace: ts });
    await e.DB.prepare('UPDATE pages SET edited_at = 5, created_at = 5 WHERE id = ?').bind(visible).run();
    const before = await Promise.all(['best', 'edited_desc', 'edited_asc', 'created_desc', 'created_asc'].map((sort) => find(member, { q: 'zumrutlu', sort })));
    // Newer, edited later, matching in title and body: the owner's private pages.
    await bulk(1_000, 'Zümrütlü gizli', { privateOf: owner.id }, { body: 'zumrutlu', edited: (i) => `10 + ${i}` });
    for (const sort of ['best', 'edited_desc', 'edited_asc', 'created_desc', 'created_asc']) {
      const r = await find(member, { q: 'zumrutlu', sort });
      expect(r, sort).toEqual({ results: [expect.objectContaining({ id: visible, hit: 'title' })], next_cursor: null, truncated: false });
      expect(r, sort).toEqual(before[['best', 'edited_desc', 'edited_asc', 'created_desc', 'created_asc'].indexOf(sort)]);
    }
    // With a filter too (it reads visible matches only).
    expect(idsOf(await find(member, { q: 'zumrutlu', created_by: [owner.id], sort: 'edited_desc' }))).toEqual([visible]);
    expect(idsOf(await find(member, { q: 'zumrutlu', created_by: [owner.id] }))).toEqual([visible]);
    // The owner sees all of them, and the date sort's cap.
    const mine = await find(owner, { q: 'zumrutlu', sort: 'edited_desc', limit: 5 });
    expect(mine.results).toHaveLength(5);
    expect(mine.truncated).toBe(true);
  });

  it('in follows the reader\'s own tree: a visible page under a hidden one is not under the root for them (P6-R62)', async () => {
    const root = await insertPage({ title: 'Lavanta kökü', createdBy: owner.id, teamspace: genel });
    const hidden = await insertPage({ title: 'Gizli ara', createdBy: owner.id, parent: root });
    await ownAcl(hidden, [[owner, 'full']]);
    const grandchild = await insertPage({ title: 'Lavantalı torun', createdBy: owner.id, parent: hidden });
    await ownAcl(grandchild, [[owner, 'full'], [member, 'view']]);
    const direct = await insertPage({ title: 'Lavantalı çocuk', createdBy: owner.id, parent: root });
    // The member finds the grandchild on its own, but not as part of the root's subtree.
    expect(new Set(idsOf(await find(member, { q: 'lavantali' })))).toEqual(new Set([grandchild, direct]));
    expect(idsOf(await find(member, { q: 'lavantali', in: [root] }))).toEqual([direct]);
    expect(idsOf(await find(member, { q: 'lavantali', in: [root], sort: 'edited_desc' }))).toEqual([direct]);
    // The owner, who sees the page between, gets both.
    expect(new Set(idsOf(await find(owner, { q: 'lavantali', in: [root] })))).toEqual(new Set([grandchild, direct]));
    // A trashed page between stops the walk too.
    expect((await send('DELETE', `/api/pages/${hidden}`, owner)).status).toBe(200);
    expect(idsOf(await find(owner, { q: 'lavantali', in: [root] }))).toEqual([direct]);
  });

  it('pages.search_acl is the expression searchAclSql gives (0026 re-creates it with templates left out)', async () => {
    const cols = (await e.DB.prepare('PRAGMA table_info(pages)').all<{ name: string }>()).results.map((c) => c.name);
    const table = (await e.DB.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pages'`).first<string>('sql'))!;
    const squash = (x: string) => x.replace(/\s+/g, ' ');
    expect(squash(table)).toContain(squash(`search_acl TEXT GENERATED ALWAYS AS (${searchAclSql(cols.includes('template'))}) VIRTUAL`));
  });

  /** A template through Task 8's route, and a page under it (under_template = 1, kept by page create). */
  async function template(db: string, title: string) {
    const res = await send('POST', `/api/databases/${db}/templates`, owner, { title });
    expect(res.status, await res.clone().text()).toBe(201);
    const tpl = ((await json(res)) as { template: { id: string } }).template.id;
    const made = await send('POST', '/api/pages', owner, { parent: { kind: 'page', id: tpl }, title: `${title} alt sayfası`, subpage_block: false });
    expect(made.status, await made.clone().text()).toBe(201);
    return { tpl, under: ((await json(made)) as { page: { id: string } }).page.id };
  }
  const searchAcl = (id: string) => e.DB.prepare('SELECT search_acl FROM pages WHERE id = ?').bind(id).first<string | null>('search_acl');

  it('a template and the pages under it take no place in the index (search_acl NULL), and newer ones use up no cap', async () => {
    const { id: db } = await newDb(owner, 'Şablon dizini', [], [[member, 'view']]);
    const [old] = await rows(owner, db, [{ title: 'Ardıçlı eski satır' }]);
    const { tpl, under } = await template(db, 'Ardıçlı şablon');
    expect([await searchAcl(tpl), await searchAcl(under)]).toEqual([null, null]);
    expect(await searchAcl(old.id)).not.toBeNull();
    // Still indexed by its text: only the reader's ACL clause leaves it out.
    const fts = await e.DB.prepare(`SELECT COUNT(*) AS n FROM pages_fts WHERE pages_fts MATCH '"ardicli"*' AND rowid = (SELECT rid FROM pages WHERE id = ?)`).bind(tpl).first<number>('n');
    expect(fts).toBe(1);
    // 1,000 newer templates' matches would fill a filtered best's or a date sort's cap: none is read.
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, template)
       SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
              d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Ardıçlı şablon ' || i, 'ardicli sablon ' || i, '', ?2, 9, ?2, 9, 1
       FROM n, pages d WHERE d.id = ?1`,
    ).bind(db, owner.id).run();
    for (const input of [{ sort: 'edited_desc' }, { created_by: [owner.id] }, { sort: 'created_asc', created_by: [owner.id] }]) {
      expect(await find(member, { q: 'ardicli', ...input }), JSON.stringify(input)).toEqual({ results: [expect.objectContaining({ id: old.id })], next_cursor: null, truncated: false });
    }
  });

  it('templates and the pages under them are never found; their copies and the rows made from them stay right in the index', async () => {
    const { id: db } = await newDb(owner, 'Şablonlu', [], [[member, 'view']]);
    const [row] = await rows(owner, db, [{ title: 'Defne satırı' }]);
    const { tpl, under } = await template(db, 'Defne şablonu');
    const only = async (expected: string[]) => {
      for (const sort of ['best', 'edited_desc']) {
        for (const extra of [{}, { created_by: [owner.id] }, { in: [db] }]) {
          const got = (await find(owner, { q: 'defne', sort, ...extra })).results.map((h) => `${h.id} ${h.title}`);
          expect(new Set(got), `${sort} ${JSON.stringify(extra)}`).toEqual(new Set(await Promise.all(expected.map(async (id) => `${id} ${(await e.DB.prepare('SELECT title FROM pages WHERE id = ?').bind(id).first<string>('title'))}`))));
        }
      }
    };
    await only([row.id]);
    // A row made from the template is a row: found (its sub-page copy is a page under a row, not a template).
    const used = await send('POST', `/api/databases/${db}/rows/from-template`, owner, { template: tpl, tz: 'Europe/Istanbul' });
    expect(used.status, await used.clone().text()).toBe(201);
    const fromTpl = await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND template = 0 AND id <> ?`).bind(db, row.id).first<string>('id');
    const copiedUnder = await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND title = 'Defne şablonu alt sayfası'`).bind(fromTpl).first<string>('id');
    expect(await searchAcl(fromTpl!)).not.toBeNull();
    if (copiedUnder) expect(await searchAcl(copiedUnder)).not.toBeNull();
    await only([row.id, fromTpl!, ...(copiedUnder ? [copiedUnder] : [])]);
    // A duplicated database copies its template: the copy is a template again, out of the index.
    const dup = await send('POST', `/api/pages/${db}/duplicate`, owner, {});
    expect(dup.status, await dup.clone().text()).toBe(201);
    const copy = ((await json(dup)) as { page: { id: string } }).page.id;
    const copyTpl = await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND template = 1`).bind(copy).first<string>('id');
    expect(copyTpl).not.toBeNull();
    expect(await searchAcl(copyTpl!)).toBeNull();
    const copyUnder = await e.DB.prepare(`SELECT id, under_template FROM pages WHERE parent_id = ?`).bind(copyTpl).first<{ id: string; under_template: number }>();
    expect(copyUnder?.under_template).toBe(1);
    expect(await searchAcl(copyUnder!.id)).toBeNull();
    // A page moved out from under the template comes back into the index; moved back, it leaves again.
    expect((await send('POST', `/api/pages/${under}/move`, owner, { parent: { kind: 'teamspace', id: genel } })).status).toBe(200);
    expect(await searchAcl(under)).not.toBeNull();
    expect(idsOf(await find(owner, { q: 'defne sablonu alt' }))).toContain(under);
    expect((await send('POST', `/api/pages/${under}/move`, owner, { parent: { kind: 'page', id: tpl } })).status).toBe(200);
    expect(await searchAcl(under)).toBeNull();
    expect(idsOf(await find(owner, { q: 'defne sablonu alt' }))).not.toContain(under);
    // The FTS index matches the pages table (external content) after all of it.
    expect(await e.DB.prepare(`INSERT INTO pages_fts (pages_fts, rank) VALUES ('integrity-check', 1)`).run()).toBeTruthy();
  });

  it('a page shared directly with a guest under a private parent has parent null', async () => {
    const hidden = await insertPage({ title: 'Özel üst sayfa', createdBy: owner.id, privateOf: owner.id });
    const shared = await insertPage({ title: 'Konuk taslağı', createdBy: owner.id, parent: hidden });
    expect((await send('PUT', `/api/pages/${shared}/share`, owner, { principal: `u:${guest.id}`, level: 'view' })).status).toBe(200);
    const r = await find(guest, { q: 'konuk taslagi' });
    // Neither the parent nor the owner's private section is named.
    expect(r.results).toEqual([expect.objectContaining({ id: shared, parent: null, space_kind: 'private', space_id: null })]);
    const mine = await find(owner, { q: 'konuk taslagi' });
    expect(mine.results).toEqual([expect.objectContaining({ id: shared, parent: { id: hidden, title: 'Özel üst sayfa', kind: 'page' }, space_id: owner.id })]);
  });

  it('a row visible to a reader who cannot see its database has parent null', async () => {
    const { id: db } = await newDb(owner, 'Gizli tablo');
    const [row] = await rows(owner, db, [{ title: 'Paylaşılan zeytinlik satırı' }]);
    await ownAcl(row.id, [[owner, 'full'], [member, 'view']]);
    const r = await find(member, { q: 'zeytinlik' });
    expect(r.results).toEqual([expect.objectContaining({ id: row.id, kind: 'row', parent: null })]);
  });

  it('a trashed page is not returned; restored, it is', async () => {
    const id = await insertPage({ title: 'Çöpe gidecek mandalina', createdBy: owner.id, teamspace: genel });
    expect(idsOf(await find(member, { q: 'mandalina' }))).toEqual([id]);
    expect((await send('DELETE', `/api/pages/${id}`, owner)).status).toBe(200);
    expect((await find(member, { q: 'mandalina' })).results).toEqual([]);
    expect((await find(owner, { q: 'mandalina', sort: 'created_desc' })).results).toEqual([]);
    expect((await send('POST', `/api/pages/${id}/restore`, owner, {})).status).toBe(200);
    expect(idsOf(await find(member, { q: 'mandalina' }))).toEqual([id]);
  });

  it('a guest finds only pages shared with them', async () => {
    const open = await insertPage({ title: 'Kumbara açık', createdBy: owner.id, teamspace: genel });
    const shared = await insertPage({ title: 'Kumbara paylaşılan', createdBy: owner.id, teamspace: genel });
    await ownAcl(shared, [[owner, 'full'], [guest, 'comment']]);
    expect(idsOf(await find(guest, { q: 'kumbara' }))).toEqual([shared]);
    expect(idsOf(await find(member, { q: 'kumbara' }))).toEqual([open]);
  });
});

describe('filters, sorts and paging', () => {
  it('title_only, created_by, teamspaces, in (a page and its sub-pages, not its sibling) and date edited from/to each narrow the results', async () => {
    const ts = await createTeamspace(owner, 'Süzgeç alanı', 'open');
    const root = await insertPage({ title: 'Kök kavanoz', createdBy: owner.id, teamspace: ts });
    const child = await insertPage({ title: 'Çocuk kavanoz', createdBy: other.id, parent: root });
    const grandchild = await insertPage({ title: 'Torun', createdBy: owner.id, parent: child });
    await setBody(grandchild, [para(t('kavanoz kapağı'))]);
    const sibling = await insertPage({ title: 'Kardeş kavanoz', createdBy: owner.id, teamspace: ts });
    const elsewhere = await insertPage({ title: 'Genel kavanoz', createdBy: owner.id, teamspace: genel });
    await e.DB.batch([
      e.DB.prepare('UPDATE pages SET edited_at = 1000, created_at = 1000 WHERE id = ?').bind(root),
      e.DB.prepare('UPDATE pages SET edited_at = 2000, created_at = 2000 WHERE id = ?').bind(child),
      e.DB.prepare('UPDATE pages SET edited_at = 3000, created_at = 3000 WHERE id = ?').bind(grandchild),
      e.DB.prepare('UPDATE pages SET edited_at = 4000, created_at = 4000 WHERE id = ?').bind(sibling),
      e.DB.prepare('UPDATE pages SET edited_at = 5000, created_at = 5000 WHERE id = ?').bind(elsewhere),
    ]);
    const all = new Set(idsOf(await find(member, { q: 'kavanoz' })));
    expect(all).toEqual(new Set([root, child, grandchild, sibling, elsewhere]));
    expect(new Set(idsOf(await find(member, { q: 'kavanoz', title_only: true })))).toEqual(new Set([root, child, sibling, elsewhere]));
    expect(idsOf(await find(member, { q: 'kavanoz', created_by: [other.id] }))).toEqual([child]);
    expect(new Set(idsOf(await find(member, { q: 'kavanoz', teamspaces: [ts] })))).toEqual(new Set([root, child, grandchild, sibling]));
    expect(new Set(idsOf(await find(member, { q: 'kavanoz', in: [root] })))).toEqual(new Set([root, child, grandchild]));
    expect(new Set(idsOf(await find(member, { q: 'kavanoz', in: [child, sibling] })))).toEqual(new Set([child, grandchild, sibling]));
    expect(idsOf(await find(member, { q: 'kavanoz', date: { field: 'edited', from: 2000, to: 3000 }, sort: 'edited_asc' }))).toEqual([child, grandchild]);
    expect(idsOf(await find(member, { q: 'kavanoz', date: { field: 'created', from: 4500 } }))).toEqual([elsewhere]);
    expect(idsOf(await find(member, { q: 'kavanoz', in: [root], sort: 'edited_desc' }))).toEqual([grandchild, child, root]);
  });

  it("kinds ['database'] returns only databases (every path: best, filtered, sorted, in), and listRecent lists the visible ones newest first", async () => {
    const ts = await createTeamspace(owner, 'Tür alanı', 'open');
    const root = await insertPage({ title: 'Türlü kök', createdBy: owner.id, teamspace: ts });
    const page = await insertPage({ title: 'Türlü sayfa', createdBy: owner.id, parent: root });
    const { id: db } = await newDb(owner, 'Türlü tablo', [], [[member, 'view']], { parent: root });
    const [row] = await rows(owner, db, [{ title: 'Türlü satır' }]);
    const hiddenDb = (await newDb(owner, 'Türlü gizli tablo', [])).id;
    const me: AuthUser = { id: member.id, email: 'm@search.test', name: 'M', role: 'member', status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'session' };
    const ids = async (input: Record<string, unknown>) => (JSON.parse(await searchPages(e.DB, me, { q: 'turlu', ...input }, 'rest', ORIGIN)) as SearchResult).results.map((r) => r.id);
    expect(new Set(await ids({}))).toEqual(new Set([root, page, db, row!.id]));
    expect(await ids({ kinds: ['database'] })).toEqual([db]);
    expect(await ids({ kinds: ['database'], created_by: [owner.id] })).toEqual([db]);
    expect(await ids({ kinds: ['database'], sort: 'edited_desc' })).toEqual([db]);
    expect(await ids({ kinds: ['database'], in: [root] })).toEqual([db]);
    expect(new Set(await ids({ kinds: ['page', 'row'] }))).toEqual(new Set([root, page, row!.id]));
    const recent = JSON.parse(await listRecent(e.DB, me, { kinds: ['database'], limit: 50 })) as { results: { id: string; kind: string }[] };
    expect(recent.results.every((r) => r.kind === 'database')).toBe(true);
    expect(recent.results.map((r) => r.id)).toContain(db);
    expect(recent.results.map((r) => r.id)).not.toContain(hiddenDb);
  });

  it('an in id the member cannot see answers like an unknown id: no results, no error', async () => {
    const hidden = await insertPage({ title: 'Kapalı kök', createdBy: owner.id, teamspace: kapali });
    await insertPage({ title: 'Kapalı fıstıklı alt', createdBy: owner.id, parent: hidden });
    const visible = await insertPage({ title: 'Açık fıstıklı sayfa', createdBy: owner.id, teamspace: genel });
    expect(idsOf(await find(member, { q: 'fistikli' }))).toEqual([visible]);
    const unknown = await find(member, { q: 'fistikli', in: [crypto.randomUUID()] });
    expect(await find(member, { q: 'fistikli', in: [hidden] })).toEqual(unknown);
    expect(unknown).toEqual({ results: [], next_cursor: null, truncated: false });
    expect(await find(member, { q: 'fistikli', in: [hidden], sort: 'edited_desc' })).toEqual({ results: [], next_cursor: null, truncated: false });
    // The owner, who sees it, gets its subtree.
    expect((await find(owner, { q: 'fistikli', in: [hidden] })).results).toHaveLength(1);
  });

  it('sort edited_desc orders by edited_at; over 1,000 matches answers truncated: true', async () => {
    const ts = await createTeamspace(owner, 'Sıralama alanı', 'open');
    const now = 1_700_000_000_000;
    const a = await insertPage({ title: 'Portakal bir', createdBy: owner.id, teamspace: ts });
    const b = await insertPage({ title: 'Portakal iki', createdBy: owner.id, teamspace: ts });
    const c = await insertPage({ title: 'Portakal üç', createdBy: owner.id, teamspace: ts });
    await e.DB.batch([
      e.DB.prepare('UPDATE pages SET edited_at = ?2, created_at = ?3 WHERE id = ?1').bind(a, now + 3, now + 1),
      e.DB.prepare('UPDATE pages SET edited_at = ?2, created_at = ?3 WHERE id = ?1').bind(b, now + 1, now + 3),
      e.DB.prepare('UPDATE pages SET edited_at = ?2, created_at = ?3 WHERE id = ?1').bind(c, now + 2, now + 2),
    ]);
    expect(idsOf(await find(member, { q: 'portakal', sort: 'edited_desc' }))).toEqual([a, c, b]);
    expect(idsOf(await find(member, { q: 'portakal', sort: 'edited_asc' }))).toEqual([b, c, a]);
    expect(idsOf(await find(member, { q: 'portakal', sort: 'created_desc' }))).toEqual([b, c, a]);
    expect(idsOf(await find(member, { q: 'portakal', sort: 'created_asc' }))).toEqual([a, c, b]);
    expect((await find(member, { q: 'portakal', sort: 'edited_desc' })).truncated).toBe(false);
    await bulk(1_100, 'Mandalinalık', { teamspace: ts }, { edited: (i) => `${now} + ${i}` });
    const r = await find(member, { q: 'mandalinalik', sort: 'edited_desc', limit: 50 });
    expect(r.truncated).toBe(true);
    expect(r.results).toHaveLength(50);
    const edits = r.results.map((h) => h.edited_at);
    expect(edits).toEqual([...edits].sort((x, y) => y - x));
    // The newest 1,000 matches are read: the newest page is first.
    expect(r.results[0]!.title).toBe('Mandalinalık 1100');
    expect(r.next_cursor).not.toBeNull();
    const next = await find(member, { q: 'mandalinalik', sort: 'edited_desc', limit: 50, cursor: r.next_cursor });
    expect(next.results[0]!.title).toBe('Mandalinalık 1050');
  });

  it('the cursor walks 45 results in 3 pages of 20 with no repeats', async () => {
    const ts = await createTeamspace(owner, 'Sayfalama alanı', 'open');
    // 30 title matches (phase 1) and 15 body matches (phase 2), with hidden ones among them. This also
    // pins search.ts's assumption that SQLite runs a UNION ALL's arms in order under one LIMIT: had
    // phase 2 rows come before phase 1 filled a page, the cursor would skip the rest of phase 1.
    // The hits read title × 30, then body × 15, across the page boundaries.
    await bulk(30, 'Kestaneci', { teamspace: ts });
    await bulk(15, 'Ceviz', { teamspace: ts }, { body: 'kestaneci' });
    await bulk(40, 'Kestaneci gizli', { privateOf: owner.id });
    const seen: string[] = [];
    let cursor: string | null = null;
    const sizes: number[] = [];
    const hits: string[] = [];
    do {
      const r: SearchResult = await find(member, { q: 'kestaneci', ...(cursor ? { cursor } : {}) });
      sizes.push(r.results.length);
      seen.push(...idsOf(r));
      hits.push(...r.results.map((h) => h.hit));
      cursor = r.next_cursor;
    } while (cursor);
    expect(sizes).toEqual([20, 20, 5]);
    // A cursor names the last page returned, never a rowid (rowids count pages made in between, hidden ones too).
    const first: SearchResult = await find(member, { q: 'kestaneci' });
    expect(Object.keys(JSON.parse(atob(first.next_cursor!.replace(/-/g, '+').replace(/_/g, '/')))).sort()).toEqual(['id', 'p']);
    expect(new Set(seen).size).toBe(45);
    expect(hits).toEqual([...Array(30).fill('title'), ...Array(15).fill('body')]);
    // Date sorts page by offset.
    const byDate: string[] = [];
    cursor = null;
    do {
      const r: SearchResult = await find(member, { q: 'kestaneci', sort: 'created_asc', ...(cursor ? { cursor } : {}) });
      byDate.push(...idsOf(r));
      cursor = r.next_cursor;
    } while (cursor);
    expect(new Set(byDate)).toEqual(new Set(seen));
    expect(byDate).toHaveLength(45);
  });
});

describe('request rules', () => {
  it('a 201-character q → invalid_search; 11 people → invalid_request; a malformed cursor → invalid_cursor', async () => {
    expect(await code(await searchRaw(member, { q: 'a'.repeat(201) }))).toEqual({ status: 400, code: 'invalid_search' });
    expect((await searchRaw(member, { q: 'kelime '.repeat(28) + 'abcd' })).status).toBe(200); // 200 characters
    const people = Array.from({ length: 11 }, () => crypto.randomUUID());
    expect(await code(await searchRaw(member, { q: 'kelime', created_by: people }))).toEqual({ status: 400, code: 'invalid_request' });
    for (const bad of [
      { teamspaces: Array.from({ length: 11 }, () => crypto.randomUUID()) },
      { in: Array.from({ length: 6 }, () => crypto.randomUUID()) },
      { in: ['not-an-id'] },
      { date: { field: 'edited', from: 'dün' } },
      { date: { field: 'touched' } },
      { date: { field: 'edited', from: 5, to: 4 } },
      { limit: 0 },
      { limit: 51 },
      { sort: 'random' },
      { title_only: 'yes' },
      { extra: 1 },
    ]) expect(await code(await searchRaw(member, { q: 'kelime', ...bad })), JSON.stringify(bad)).toEqual({ status: 400, code: 'invalid_request' });
    for (const cursor of ['!!', 'eyJ4IjoxfQ', btoa(JSON.stringify({ p: 3, r: 1 })), btoa(JSON.stringify({ o: 1 }))]) {
      expect(await code(await searchRaw(member, { q: 'kelime', cursor: cursor.replace(/=+$/, '') })), cursor).toEqual({ status: 400, code: 'invalid_cursor' });
    }
    expect(await code(await searchRaw(member, { q: 'kelime', sort: 'edited_desc', cursor: btoa(JSON.stringify({ p: 1, r: 5 })).replace(/=+$/, '') }))).toEqual({ status: 400, code: 'invalid_cursor' });
    // A body over 4 KB.
    expect((await searchRaw(member, { q: 'kelime', pad: 'x'.repeat(5000) })).status).toBe(413);
  });

  it('a 2-letter query → search_too_short', async () => {
    expect(await code(await searchRaw(member, { q: 'ab' }))).toEqual({ status: 400, code: 'search_too_short' });
    expect(await code(await searchRaw(member, { q: '"a"' }))).toEqual({ status: 400, code: 'search_too_short' });
    expect((await searchRaw(member, { q: 'ab cd' })).status).toBe(200);
    expect((await searchRaw(member, { q: '東京' })).status).toBe(200);
  });

  it('needs a signed-in caller and accepts an access token', async () => {
    expect((await searchRaw(null as never, { q: 'kelime' })).status).toBe(401);
    const tok = ((await (await send('POST', '/api/tokens', member, { label: 'Arama' })).json()) as { token: string }).token;
    const res = await send('POST', '/api/search', null, { q: 'kelime' }, { authorization: `Bearer ${tok}` });
    expect(res.status).toBe(200);
  });
});

describe('search text writes (F11, migration 0022 triggers)', () => {
  /** A database "Defter" with a text, a URL and a select, shared with the member. */
  async function defter() {
    const made = await newDb(owner, 'Defter', [
      { name: 'Not', type: 'rich_text' },
      { name: 'Web', type: 'url' },
      { name: 'Durum', type: 'select', config: { options: [{ name: 'Açık', color: 'green' }, { name: 'Kapalı', color: 'red' }] } },
    ], [[member, 'edit_content']]);
    const options = (made.schema.properties.find((p) => p.name === 'Durum') as { config: { options: { id: string; name: string }[] } }).config.options;
    return { ...made, not: pid(made.schema, 'Not'), web: pid(made.schema, 'Web'), durum: pid(made.schema, 'Durum'), acik: options[0]!.id, kapali: options[1]!.id };
  }
  const spOf = async (id: string) => e.DB.prepare('SELECT search_props FROM pages WHERE id = ?').bind(id).first<string | null>('search_props');
  const stale = (id: string) => e.DB.prepare(`UPDATE pages SET search_props = 'eski' WHERE id = ?`).bind(id).run();
  const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));

  it('each statement in the F11 table writes search_props: page create, copyPagesSql, createRows, duplicateRow, writeValues, a schema rewrite, a version restore, moves, importRows, submitForm, moveRows', async () => {
    // Page create: not a row, no values.
    const made = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: genel }, title: 'Yeni sayfa' });
    expect(made.status).toBe(201);
    expect(await spOf((await json(made)).page.id)).toBeNull();

    const d = await defter();
    // createRows.
    const [row] = await rows(owner, d.id, [{ title: 'Kayıt', values: { [d.not]: [t('İlk Satır', { bold: true })], [d.web]: 'https://Örnek.test', [d.durum]: d.acik } }]);
    expect(await spOf(row.id)).toBe('ilk satir\nhttps://ornek.test');
    // writeValues.
    expect((await send('PATCH', `/api/pages/${row.id}/properties`, owner, { values: { [d.not]: [t('İkinci')] } })).status).toBe(200);
    expect(await spOf(row.id)).toBe('ikinci\nhttps://ornek.test');
    // duplicateRow.
    const dup = await send('POST', `/api/databases/${d.id}/rows/${row.id}/duplicate`, owner, {});
    expect(dup.status, await dup.clone().text()).toBe(201);
    const copyId = ((await json(dup)) as { page: { id: string } }).page.id;
    expect(await spOf(copyId)).toBe('ikinci\nhttps://ornek.test');
    // moves / moveRows: a move that writes a value (a board's group change) rewrites it.
    await stale(row.id);
    const mv = await send('POST', `/api/databases/${d.id}/rows/move`, owner, { moves: [{ id: row.id, group: { property: d.durum, from: d.acik, to: d.kapali } }] });
    expect(mv.status, await mv.clone().text()).toBe(200);
    expect(await spOf(row.id)).toBe('ikinci\nhttps://ornek.test');
    // A schema rewrite: deleting a text property leaves search_props with it.
    await stale(row.id);
    await ops(owner, d.id, [{ op: 'delete', id: d.web }]);
    expect(await spOf(row.id)).toBe('ikinci');
    // ...and a type change that turns text into an option leaves it too.
    await ops(owner, d.id, [{ op: 'change_type', id: d.not, type: 'select' }]);
    expect(await spOf(row.id)).toBeNull();
    // importRows.
    const d2 = await defter();
    const imp = await send('POST', `/api/databases/${d2.id}/rows/import`, owner, { rows: [{ title: 'İçe', values: { [d2.not]: [t('İthal metin')] } }] });
    expect(imp.status, await imp.clone().text()).toBe(201);
    const imported = await e.DB.prepare(`SELECT search_props FROM pages WHERE parent_id = ? AND kind = 'row'`).bind(d2.id).first<string>('search_props');
    expect(imported).toBe('ithal metin');
    // submitForm.
    const views = await send('PATCH', `/api/databases/${d2.id}/views`, owner, {
      ops: [{
        op: 'add',
        view: {
          type: 'form', name: 'Form',
          form: {
            title: 'Form', description: '', submit_label: null, confirmation: null,
            questions: [
              { property: 'title', label: null, description: null, required: false, show_if: null },
              { property: d2.not, label: null, description: null, required: false, show_if: null },
            ],
          },
        },
      }],
    });
    expect(views.status, await views.clone().text()).toBe(200);
    const form = ((await json(views)).views as { id: string; type: string }[]).find((v) => v.type === 'form')!;
    const answered = await send('POST', `/api/databases/${d2.id}/forms/${form.id}/responses`, member, { answers: { title: 'Yanıt', [d2.not]: [t('Form yanıtı')] } });
    expect(answered.status, await answered.clone().text()).toBe(201);
    const fromForm = await e.DB.prepare(`SELECT search_props FROM pages WHERE parent_id = ? AND kind = 'row' AND title = 'Yanıt'`).bind(d2.id).first<string>('search_props');
    expect(fromForm).toBe('form yaniti');
    // copyPagesSql: a duplicated database's rows carry their text.
    const copied = await send('POST', `/api/pages/${d2.id}/duplicate`, owner, {});
    expect(copied.status, await copied.clone().text()).toBe(201);
    const copyDb = ((await json(copied)) as { page: { id: string } }).page.id;
    const copiedRows = (await e.DB.prepare(`SELECT title, search_props FROM pages WHERE parent_id = ? AND kind = 'row' ORDER BY title`).bind(copyDb).all()).results;
    expect(copiedRows).toEqual([{ title: 'Yanıt', search_props: 'form yaniti' }, { title: 'İçe', search_props: 'ithal metin' }]);
    // A version restore: the restored values' text comes back.
    const d3 = await defter();
    const [r3] = await rows(owner, d3.id, [{ title: 'Sürümlü', values: { [d3.not]: [t('Eski metin')] } }]);
    await runInDurableObject(ws(), async (inst: Workspace, state) => {
      state.storage.sql.exec('UPDATE snapshot_due SET first_at = 0, last_at = 0');
      await inst.alarm();
    });
    const list = (await json(await send('GET', `/api/pages/${d3.id}/history`, owner))).versions as { id: string }[];
    expect(list.length).toBeGreaterThan(0);
    expect((await send('PATCH', `/api/pages/${r3.id}/properties`, owner, { values: { [d3.not]: [t('Yeni metin')] } })).status).toBe(200);
    expect(await spOf(r3.id)).toBe('yeni metin');
    const restored = await send('POST', `/api/pages/${d3.id}/history/${list[0]!.id}/restore`, owner, {});
    expect(restored.status, await restored.clone().text()).toBe(200);
    expect(await spOf(r3.id)).toBe('eski metin');
    // And search finds what was written.
    expect(idsOf(await find(member, { q: 'eski metin' }))).toEqual([r3.id]);
    expect((await find(member, { q: 'yeni metin' })).results).toEqual([]);
  });

  /** A Workspace DO call whose D1 rows written are counted. */
  async function counted<T>(fn: (inst: Workspace) => Promise<T>) {
    return runInDurableObject(ws(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const c = countingDb(real.DB);
      holder.env = { ...real, DB: c.db };
      try {
        const value = await fn(inst);
        return { value, written: c.rowsWritten() };
      } finally {
        holder.env = real;
      }
    });
  }
  /** The FTS index's structure record: it changes with every write to the index. */
  const ftsState = async () => e.DB.prepare('SELECT hex(block) AS b FROM pages_fts_data WHERE id = 10').first<string>('b');

  it('a value write that changes only a select writes no FTS rows', async () => {
    const d = await defter();
    const [row] = await rows(owner, d.id, [{ title: 'Seçimli', values: { [d.not]: [t('metin')], [d.durum]: d.acik } }]);
    const caller = { id: owner.id, role: owner.role };
    await counted((inst) => inst.writeValues(caller, row.id, { [d.durum]: d.kapali })); // warm
    const before = await ftsState();
    const select = await counted((inst) => inst.writeValues(caller, row.id, { [d.durum]: d.acik }));
    expect(select.value.ok).toBe(true);
    expect(await ftsState()).toBe(before);
    // The rows written equal those of the same write with no FTS trigger at all.
    const trigger = (await e.DB.prepare(`SELECT sql FROM sqlite_master WHERE name = 'pages_fts_au'`).first<string>('sql'))!;
    await e.DB.prepare('DROP TRIGGER pages_fts_au').run();
    try {
      const bare = await counted((inst) => inst.writeValues(caller, row.id, { [d.durum]: d.kapali }));
      expect(select.written).toBe(bare.written);
    } finally {
      await e.DB.prepare(trigger).run();
    }
    // A text write does write the index.
    const text = await counted((inst) => inst.writeValues(caller, row.id, { [d.not]: [t('başka metin')] }));
    expect(text.value.ok).toBe(true);
    expect(await ftsState()).not.toBe(before);
    expect(idsOf(await find(owner, { q: 'baska metin' }))).toEqual([row.id]);
    expect((await find(owner, { q: 'metin', title_only: true })).results).toEqual([]);
  });

  // 4 since Plan 7 Task 6: the edit time moves the page in pages_recent (P7-R80; 3 before).
  it('the D1 copy of a body writes 4 rows', async () => {
    const id = await insertPage({ title: 'Kopya ölçümü', createdBy: owner.id, teamspace: genel });
    const c = countingDb(e.DB);
    await c.db.batch(flushStatements(c.db, id, [para(t('gövde'))], { lastEditAt: Date.now(), lastEditBy: owner.id } as RoomClock));
    expect(c.rowsWritten()).toBe(4);
  });
});

describe('MCP search on the shared module (F16)', () => {
  const me = (who: Who, role: AuthUser['role'] = 'member'): AuthUser => ({ id: who.id, email: 'x@search.test', name: 'X', role, status: 'active', inbox_seq: 0, capabilities: ALL_CAPABILITIES, via: 'token', connection: { id: `t:${crypto.randomUUID()}`, label: 'Ölçüm' } });

  /** Today's MCP search (before Plan 6), kept here as the golden reference. */
  async function before(who: Who, query: string, limit = 20) {
    const terms = normalizeForSearch(query).split(/[^\p{L}\p{N}]+/u).filter((x) => Array.from(x).length >= 2).slice(0, 8);
    const match = terms.map((x) => `search_title : "${x.replace(/"/g, '""')}"*`).join(' AND ');
    const r = await e.DB.prepare(
      `WITH my_acl AS MATERIALIZED (${myAclsSql('?1')})
       SELECT p.id, p.title, p.icon, p.kind,
              (CASE (SELECT m.r FROM my_acl m WHERE m.acl_id = p.acl_id)
                 WHEN 5 THEN 'full' WHEN 4 THEN 'edit' WHEN 3 THEN 'edit_content' WHEN 2 THEN 'comment' ELSE 'view' END) AS level
       FROM pages_fts f CROSS JOIN pages p ON p.rid = f.rowid
       WHERE pages_fts MATCH ?2 AND p.trashed_at IS NULL AND p.acl_id IN (SELECT acl_id FROM my_acl)
       ORDER BY f.rowid DESC LIMIT ?3`,
    ).bind(who.id, match, limit).all<{ id: string; title: string; icon: string | null; kind: string; level: string }>();
    return { results: r.results.map((p) => ({ id: p.id, title: p.title, icon: p.icon, kind: p.kind, level: p.level, url: `${ORIGIN}/p/${p.id}` })) };
  }

  it('MCP search output equals today\'s for the same seed (golden: ids, titles, icons, kinds, levels, urls, order)', async () => {
    const ts = await createTeamspace(owner, 'Altın alan', 'open');
    const a = await insertPage({ title: 'Ayçiçeği tarlası', createdBy: owner.id, teamspace: ts });
    await e.DB.prepare(`UPDATE pages SET icon = '🌻' WHERE id = ?`).bind(a).run();
    const b = await insertPage({ title: 'Ayçiçeği yağı', createdBy: owner.id, teamspace: ts });
    await ownAcl(b, [[owner, 'full'], [member, 'comment']]);
    const c = await insertPage({ title: 'Ayçiçeği gizli', createdBy: owner.id, teamspace: kapali });
    const priv = await insertPage({ title: 'Ayçiçeği kişisel', createdBy: owner.id, privateOf: owner.id });
    const { id: db } = await newDb(owner, 'Ayçiçeği tablosu', [], [[member, 'edit']]);
    await rows(owner, db, [{ title: 'Ayçiçeği satırı' }]);
    const body = await insertPage({ title: 'Gövdesinde', createdBy: owner.id, teamspace: ts });
    await setBody(body, [para(t('ayçiçeği'))]);
    await bulk(30, 'Ayçiçeği seri', { teamspace: ts });
    const trashed = await insertPage({ title: 'Ayçiçeği çöpte', createdBy: owner.id, teamspace: ts });
    await e.DB.prepare('UPDATE pages SET trashed_at = 1 WHERE id = ?').bind(trashed).run();
    void [c, priv];
    for (const [who, role] of [[member, 'member'], [owner, 'owner']] as const) {
      for (const [query, limit] of [['aycicegi', undefined], ['ayçiçeği', 5], ['aycicegi seri 1', undefined], ['ayc', 20], ['tablo aycicegi', undefined]] as const) {
        // Plan 7 Task 6 widened the tool (bodies and row values by default): title_only keeps this golden.
        const out = await runTool({ db: e.DB, me: me(who, role), origin: ORIGIN, env: e, waitUntil: () => {} }, 'search', { query, title_only: true, ...(limit ? { limit } : {}) });
        expect(out.isError, out.content[0]!.text).toBe(false);
        expect(JSON.parse(out.content[0]!.text), `${who === owner ? 'owner' : 'member'} ${query}`).toEqual(await before(who, query, limit));
      }
    }
    // A refusal stays a refusal.
    const short = await runTool({ db: e.DB, me: me(member), origin: ORIGIN, env: e, waitUntil: () => {} }, 'search', { query: 'ab' });
    expect(short.isError).toBe(true);
    expect(JSON.parse(short.content[0]!.text).error.code).toBe('search_too_short');
  });
});
