import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { rowFlagsSql } from '../src/export/csv-rows';
import { planSql, rowsPlanSql } from '../src/export/export';
import { visibleChildrenSql } from '../src/mcp/tools';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { call, ok, refused } from './mcp-helpers';
import { bootstrapOwner, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';

// Plan 5b Task 6: the Plan 6 readers (search, Inbox, backlinks, export, comments, MCP levels) see a
// row grant through `r:<row>` and nothing below the granted row. Fixture: M has `view` on the
// database D through its parent page and the row grant on A; G (a guest with no ACL at all) holds
// the row grant on A only; X is listed on B. SA is a sub-page of A: it inherits D's ACL, so a grant
// on A never reaches it. Hidden == missing: B, SA and D answer G as an unknown id does.

const e = env as unknown as Env;
let owner: Who;
let m: Who;
let g: Who;
let x: Who;
let z: Who;
let ts = '';
let tokenG = '';
let tokenM = '';

const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));
let made = 0;
const props = () => [
  { name: 'Kod', type: 'unique_id', config: { prefix: `ERISIM${String.fromCharCode(65 + made++)}` } },
  { name: 'Sorumlu', type: 'people' },
];
const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const mention = (who: Who) => ({ type: 'mention', props: { kind: 'user', id: who.id, label: 'Kişi', date: '' } });
const uuid = () => crypto.randomUUID();

type Fx = { db: string; parent: string; sorumlu: string; a: string; b: string; sa: string; sb: string; word: string; titleA: string; titleB: string };

/** A database where M and G are on row A and X on row B, A's sub-page SA (SB under it) inherits D's ACL. */
async function fixture(level: 'view' | 'comment' | 'edit' | 'full' = 'edit'): Promise<Fx> {
  const n = made;
  const word = `erisim${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + Math.floor(n / 26))}`;
  const { id: db, schema, parent } = await newDb(owner, `Görevler ${word}`, props(), [[m, 'view']]);
  const sorumlu = pid(schema, 'Sorumlu');
  await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: level } }]);
  const titleA = `${word} verilen`;
  const titleB = `${word} saklanan`;
  const [a, b] = await rows(owner, db, [{ title: titleA, values: { [sorumlu]: [m.id, g.id] } }, { title: titleB, values: { [sorumlu]: [x.id] } }]);
  const sa = await insertPage({ title: `altsayfa ${word}`, createdBy: owner.id, parent: a.id });
  const sb = await insertPage({ title: `altaltsayfa ${word}`, createdBy: owner.id, parent: sa });
  return { db, parent, sorumlu, a: a.id, b: b.id, sa, sb, word, titleA, titleB };
}

let fx: Fx;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@satiriz.test');
  m = await newUser(owner, 'uye@satiriz.test', 'member');
  g = await newUser(owner, 'misafir@satiriz.test', 'guest');
  x = await newUser(owner, 'diger@satiriz.test', 'member');
  z = await newUser(owner, 'yabanci@satiriz.test', 'member');
  ts = await createTeamspace(owner, 'Satır ortak', 'closed');
  tokenG = await mintToken(g);
  tokenM = await mintToken(m);
  fx = await fixture();
});

const search = async (who: Who, body: Record<string, unknown>) => {
  const res = await send('POST', '/api/search', who, body);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json(res)).results as { id: string; title: string; snippet?: string }[];
};
const ids = (r: { id: string }[]) => r.map((x) => x.id);

describe('a person-property grant lets that person read the row', () => {
  it('G finds A by search and B is nowhere in it', async () => {
    const t = fx;
    expect(ids(await search(g, { q: t.word }))).toEqual([t.a]);
    expect(ids(await search(g, { q: `${t.word} saklanan` }))).toEqual([]);
    expect(ids(await search(g, { q: `altsayfa ${t.word}` }))).toEqual([]);
    // MCP search: A is found, the level is the grant's; B is nothing.
    const mcp = await ok(tokenG, 'search', { query: t.word });
    expect(mcp.results.map((r: { id: string }) => r.id)).toEqual([t.a]);
    expect(mcp.results[0].level).toBe('edit');
    const none = await ok(tokenG, 'search', { query: `${t.word} saklanan` });
    expect(none.results).toEqual([]);
  });

  it('a search scoped to D is empty, as for an unknown id', async () => {
    const t = fx;
    const hidden = await search(g, { q: t.word, in: [t.db] });
    const unknown = await search(g, { q: t.word, in: [uuid()] });
    expect(hidden).toEqual([]);
    expect(hidden).toEqual(unknown);
    const viaMcp = await call(tokenG, 'search', { query: t.word, filters: { in: [t.db] } });
    const viaUnknown = await call(tokenG, 'search', { query: t.word, filters: { in: [uuid()] } });
    expect(viaMcp.isError).toBe(viaUnknown.isError);
    expect(JSON.stringify(viaMcp.data).replaceAll(t.db, 'ID')).toBe(JSON.stringify(viaUnknown.data).replace(/[0-9a-f-]{36}/g, 'ID'));
  });

  it('the in walk does not descend from a granted row, and finds a granted row inside a walked subtree', async () => {
    const t = fx;
    // G scoped to A: A's own text, nothing from its sub-pages.
    await e.DB.prepare('UPDATE pages SET search_body = ?2 WHERE id = ?1').bind(t.a, `${t.word}gövde sözcüğü`).run();
    expect(ids(await search(g, { q: `${t.word}gövde`, in: [t.a] }))).toEqual([t.a]);
    expect(ids(await search(g, { q: `altsayfa ${t.word}`, in: [t.a] }))).toEqual([]);
    expect(ids(await search(g, { q: `altaltsayfa ${t.word}`, in: [t.a] }))).toEqual([]);
    // M sees D by ACL: its walk from A reaches SA and SB.
    expect(ids(await search(m, { q: `altsayfa ${t.word}`, in: [t.a] }))).toEqual([t.sa]);
    // N sees D by ACL and holds only a row grant on A2, a row with its own ACL: the walk from D finds
    // A2 through the grant, but not the sub-page under it.
    const n = await newUser(owner, `ortak-${made}@satiriz.test`, 'member');
    const { id: db, schema, parent } = await newDb(owner, 'Kapalı satırlar', props(), [[n, 'view']]);
    const sorumlu = pid(schema, 'Sorumlu');
    await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'view' } }]);
    const [a2, b2] = await rows(owner, db, [{ title: 'kapalisatir birinci', values: { [sorumlu]: [n.id] } }, { title: 'kapalisatir ikinci' }]);
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id IN (?1, ?2)`).bind(a2.id, b2.id),
    ]);
    const under = await insertPage({ title: 'kapalisatir altsayfa', createdBy: owner.id, parent: a2.id });
    await e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || ?2, perm_custom = 1 WHERE id = ?1`).bind(under, a2.id).run();
    void parent;
    expect(ids(await search(n, { q: 'kapalisatir', in: [db] })).sort()).toEqual([a2.id].sort());
    expect(ids(await search(n, { q: 'kapalisatir' })).sort()).toEqual([a2.id].sort());
  });

  it('a search snippet naming A shows it to G and masks B', async () => {
    const t = fx;
    const p = await insertPage({ title: 'Bahseden sayfa', createdBy: owner.id, teamspace: ts });
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(p),
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, ?3)').bind(`c:${p}`, `u:${g.id}`, 'view'),
      e.DB.prepare('UPDATE pages SET content_text = ?2, search_body = ?3 WHERE id = ?1')
        .bind(p, `kaynakkelime https://ernation.test/p/${t.a} ve https://ernation.test/p/${t.b} ek`, `kaynakkelime https://ernation.test/p/${t.a} ve https://ernation.test/p/${t.b} ek`),
    ]);
    const found = (await ok(tokenG, 'search', { query: 'kaynakkelime' })).results as { id: string; snippet: string }[];
    expect(found.map((r) => r.id)).toEqual([p]);
    expect(found[0]!.snippet).toContain(t.a);
    expect(found[0]!.snippet).not.toContain(t.b);
  });
});

describe('MCP search and children show the grant level', () => {
  it('M gets edit on A and view on B; G its grant on A', async () => {
    const t = fx;
    const levels = async (token: string) =>
      Object.fromEntries(((await ok(token, 'search', { query: t.word })).results as { id: string; level: string }[]).filter((r) => r.id === t.a || r.id === t.b).map((r) => [r.id, r.level]));
    expect(await levels(tokenM)).toEqual({ [t.a]: 'edit', [t.b]: 'view' });
    expect(await levels(tokenG)).toEqual({ [t.a]: 'edit' });
    const listed = async (who: Who) => (await e.DB.prepare(visibleChildrenSql('c.parent_id = ?1', 10)).bind(t.db, who.id).all<{ id: string; level: string }>()).results;
    const asM = Object.fromEntries((await listed(m)).map((r) => [r.id, r.level]));
    expect(asM).toEqual({ [t.a]: 'edit', [t.b]: 'view' });
    expect(Object.fromEntries((await listed(g)).map((r) => [r.id, r.level]))).toEqual({ [t.a]: 'edit' });
  });
});

describe('removed from the property, the row leaves search and Inbox', () => {
  it('G loses the Inbox item, the unread count, markRead and the search hit at once', async () => {
    const solo = await fixture('view');
    const sorumlu = solo.sorumlu;
    const [c] = await rows(owner, solo.db, [{ title: `${solo.word} yalniz`, values: { [sorumlu]: [g.id] } }]);
    const res = await send('POST', `/api/pages/${c.id}/threads`, m, { initialComment: { body: [{ type: 'paragraph', content: [text('Bakar mısın '), mention(g)] }] }, metadata: { anchor: 'page' } });
    // M has view on D only: the comment needs `comment`, so the owner writes it.
    expect(res.status).toBe(403);
    const made1 = await send('POST', `/api/pages/${c.id}/threads`, owner, { initialComment: { body: [{ type: 'paragraph', content: [text('Bakar mısın '), mention(g)] }] }, metadata: { anchor: 'page' } });
    expect(made1.status, await made1.clone().text()).toBe(200);
    const inbox = async () => (await json(await send('GET', '/api/inbox', g))) as { items: { id: string; kind: string; page: { id: string } }[]; unread: number };
    const before = await inbox();
    const item = before.items.find((i) => i.kind === 'mention' && i.page.id === c.id)!;
    expect(item).toBeTruthy();
    expect(before.unread).toBeGreaterThan(0);
    expect(ids(await search(g, { q: `${solo.word} yalniz` }))).toEqual([c.id]);
    expect(await e.DB.prepare('SELECT row_granted FROM pages WHERE id = ?').bind(c.id).first('row_granted')).toBe(1);
    expect(await e.DB.prepare('SELECT search_acl FROM pages WHERE id = ?').bind(c.id).first('search_acl')).toMatch(new RegExp(` r${c.id.replace(/-/g, '')}$`));

    expect((await send('PATCH', `/api/pages/${c.id}/properties`, owner, { values: { [sorumlu]: [] } })).status).toBe(200);
    const after = await inbox();
    expect(after.items.filter((i) => i.page.id === c.id)).toEqual([]);
    const counted = ((await json(await send('GET', '/api/inbox/count', g))) as { unread: number }).unread;
    expect(counted).toBe(after.unread);
    expect(counted).toBeLessThan(before.unread);
    const read = await send('POST', '/api/inbox/read', g, { ids: [item.id], read: true });
    expect(read.status).toBe(200);
    expect(await e.DB.prepare('SELECT read_at FROM notifications WHERE id = ?').bind(item.id).first('read_at')).toBeNull();
    expect(await e.DB.prepare('SELECT row_granted FROM pages WHERE id = ?').bind(c.id).first('row_granted')).toBe(0);
    expect(await e.DB.prepare('SELECT search_acl FROM pages WHERE id = ?').bind(c.id).first('search_acl')).not.toContain(' r');
    expect(ids(await search(g, { q: `${solo.word} yalniz` }))).toEqual([]);
    // Granted again, the item and the hit come back.
    expect((await send('PATCH', `/api/pages/${c.id}/properties`, owner, { values: { [sorumlu]: [g.id] } })).status).toBe(200);
    expect((await inbox()).items.some((i) => i.id === item.id)).toBe(true);
    expect(ids(await search(g, { q: `${solo.word} yalniz` }))).toEqual([c.id]);
  });
});

describe('comments and notifications respect it', () => {
  it('a comment needs comment level; recipients follow the grant; no notice carries B', async () => {
    for (const level of ['view', 'comment'] as const) {
      const t = await fixture(level);
      const post = await send('POST', `/api/pages/${t.a}/threads`, g, { initialComment: { body: [{ type: 'paragraph', content: [text('Merhaba')] }] }, metadata: { anchor: 'page' } });
      expect(post.status, level).toBe(level === 'view' ? 403 : 200);
      expect((await send('POST', `/api/pages/${t.b}/threads`, g, { initialComment: { body: [{ type: 'paragraph', content: [text('Merhaba')] }] }, metadata: { anchor: 'page' } })).status).toBe(404);
      // The assigned notice was written in the write that granted.
      const assigned = await e.DB.prepare(`SELECT page_id FROM notifications WHERE user_id = ? AND kind = 'assigned' AND page_id = ?`).bind(g.id, t.a).all();
      expect(assigned.results.length, level).toBe(1);
      // The owner mentions G on A: it is notified while granted; after removal a new comment notifies nobody.
      const body = (s: string) => ({ initialComment: { body: [{ type: 'paragraph', content: [text(s), mention(g)] }] }, metadata: { anchor: 'page' } });
      const noticesOn = async (page: string, kind: string) =>
        (await e.DB.prepare('SELECT id FROM notifications WHERE user_id = ? AND page_id = ? AND kind = ?').bind(g.id, page, kind).all()).results.length;
      expect((await send('POST', `/api/pages/${t.a}/threads`, owner, body('Bak '))).status).toBe(200);
      expect(await noticesOn(t.a, 'mention')).toBe(1);
      // can_reply follows the level.
      const items = ((await json(await send('GET', '/api/inbox', g))).items as { kind: string; page: { id: string }; can_reply: boolean }[]).filter((i) => i.page.id === t.a && i.kind === 'mention');
      expect(items.map((i) => i.can_reply), level).toEqual([level === 'comment']);
      expect((await send('PATCH', `/api/pages/${t.a}/properties`, owner, { values: { [t.sorumlu]: [m.id] } })).status).toBe(200);
      expect((await send('POST', `/api/pages/${t.a}/threads`, owner, body('Yine '))).status).toBe(200);
      expect(await noticesOn(t.a, 'mention')).toBe(1);
      // Nothing G was ever told names B.
      const all = (await e.DB.prepare('SELECT page_id, snippet FROM notifications WHERE user_id = ?').bind(g.id).all<{ page_id: string; snippet: string }>()).results;
      expect(all.some((n) => n.page_id === t.b || n.snippet.includes(t.titleB))).toBe(false);
    }
  });

  it('/v1 and MCP comments of A are G\'s; B answers as an unknown id', async () => {
    const t = await fixture('comment');
    expect((await send('POST', `/api/pages/${t.a}/threads`, owner, { initialComment: { body: [{ type: 'paragraph', content: [text('A hakkında yorum')] }] }, metadata: { anchor: 'page' } })).status).toBe(200);
    expect((await send('POST', `/api/pages/${t.b}/threads`, owner, { initialComment: { body: [{ type: 'paragraph', content: [text('B hakkında yorum')] }] }, metadata: { anchor: 'page' } })).status).toBe(200);
    const v1 = (id: string) => SELF.fetch(`${ORIGIN}/v1/comments?block_id=${id}`, { headers: { authorization: `Bearer ${tokenG}`, 'notion-version': '2025-09-03' } });
    const listed = await v1(t.a);
    const body = await json(listed);
    expect(listed.status, JSON.stringify(body)).toBe(200);
    expect(JSON.stringify(body)).toContain('A hakkında yorum');
    const hiddenRes = await v1(t.b);
    const unknownRes = await v1(uuid());
    expect(hiddenRes.status).toBe(unknownRes.status);
    expect(JSON.stringify(await json(hiddenRes)).replace(/[0-9a-f-]{36}/g, 'ID')).toBe(JSON.stringify(await json(unknownRes)).replace(/[0-9a-f-]{36}/g, 'ID'));
    // MCP.
    const mine = await ok(tokenG, 'get-comments', { page: t.a });
    expect(JSON.stringify(mine.discussions)).toContain('A hakkında yorum');
    const codeB = await refused(tokenG, 'get-comments', { page: t.b });
    expect(codeB).toBe(await refused(tokenG, 'get-comments', { page: uuid() }));
  });
});

describe('backlinks and export', () => {
  it('G sees P among A\'s backlinks and not B', async () => {
    const t = fx;
    const p = await insertPage({ title: 'Bağlayan sayfa', createdBy: owner.id, teamspace: ts });
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(p),
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, ?3)').bind(`c:${p}`, `u:${g.id}`, 'view'),
      e.DB.prepare('INSERT INTO page_links (from_id, to_id) VALUES (?1, ?2), (?1, ?3), (?3, ?2)').bind(p, t.a, t.b),
    ]);
    const list = async (who: Who, page: string) => ((await json(await send('GET', `/api/pages/${page}/backlinks`, who))).pages as { id: string }[]).map((r) => r.id);
    expect(await list(g, t.a)).toEqual([p]);
    // M sees D by ACL, so B's link shows; P is G's page alone.
    expect(await list(m, t.a)).toEqual([t.b]);
    // The detail carries the same list.
    const detail = await json(await send('GET', `/api/pages/${t.a}`, g));
    expect(detail.page.backlinks.count).toBe(1);
    expect(detail.page.backlinks.first.map((r: { id: string }) => r.id)).toEqual([p]);
    expect((await send('GET', `/api/pages/${t.b}/backlinks`, g)).status).toBe(404);
  });

  it('a guest exports a granted row only with full, and the export holds A alone', async () => {
    const edit = await fixture('edit');
    const refusedPlan = await send('POST', '/api/export/plan', g, { root: edit.a, subpages: true });
    expect(refusedPlan.status).toBe(403);
    // Below `full` (P6-R78, the stricter rule wins over the grant): neither the body nor the id of an edit-granted row.
    expect((await json(await send('POST', '/api/export/pages', g, { ids: [edit.a], root: edit.a }))).pages ?? []).toEqual([]);
    expect((await json(await send('POST', '/api/export/visible', g, { ids: [edit.a], root: edit.a }))).visible).toEqual([]);
    const full = await fixture('full');
    const planned = await send('POST', '/api/export/plan', g, { root: full.a, subpages: true });
    expect(planned.status, await planned.clone().text()).toBe(200);
    expect(((await json(planned)).pages as { id: string }[]).map((p) => p.id)).toEqual([full.a]);
    const byRoots = await send('POST', '/api/export/plan', g, { roots: [full.a] });
    expect(((await json(byRoots)).pages as unknown[])).toEqual([]);
    // Bodies and visibility: A, and only A.
    const pages = await json(await send('POST', '/api/export/pages', g, { ids: [full.a, full.b, full.sa, full.sb, full.db] }));
    expect((pages.pages as { id: string }[]).map((p) => p.id)).toEqual([full.a]);
    const seen = await json(await send('POST', '/api/export/visible', g, { ids: [full.a, full.b, full.sa, full.sb, full.db, uuid()] }));
    expect(seen.visible).toEqual([full.a]);
    // With its title alone (P5b-R45): no other id is named.
    expect(Object.keys(seen.titles)).toEqual([full.a]);
    // B is a 404 root, as for any hidden page; G cannot export D's CSV.
    expect((await send('POST', '/api/export/plan', g, { root: full.b, subpages: true })).status).toBe(404);
    expect((await send('POST', `/api/databases/${full.db}/export`, g, { tz: 'Europe/Istanbul', locale: 'tr' })).status).toBe(404);
    // Someone with no grant and no ACL sees nothing of the granted rows.
    expect((await send('POST', '/api/export/plan', z, { root: full.a, subpages: true })).status).toBe(404);
    expect((await json(await send('POST', '/api/export/plan', z, { roots: [full.a, full.b] }))).pages).toEqual([]);
    expect((await json(await send('POST', '/api/export/pages', z, { ids: [full.a, full.b] }))).pages ?? []).toEqual([]);
    expect((await json(await send('POST', '/api/export/visible', z, { ids: [full.a, full.b, full.sa] }))).visible).toEqual([]);
  });

  it('G\'s export plan lists nothing below A and A\'s CSV flag says no pages; a member who sees D still gets them', async () => {
    const t = await fixture('full');
    const plan = async (who: Who, role: string, root: string) => JSON.parse((await e.DB.prepare(planSql(true, role)).bind(root, who.id, 5001).first<{ j: string }>())!.j).map((p: { id: string }) => p.id);
    const below = async (who: Who, role: string, roots: string[]) => JSON.parse((await e.DB.prepare(rowsPlanSql(role)).bind(JSON.stringify(roots), who.id, 5001).first<{ j: string }>())!.j).map((p: { id: string }) => p.id);
    const flag = async (who: Who, role: string, row: string) => (await e.DB.prepare(rowFlagsSql(role)).bind(JSON.stringify([row]), who.id).first<{ has_pages: number }>())!.has_pages;
    expect(await plan(g, 'guest', t.a)).toEqual([t.a]);
    expect(await below(g, 'guest', [t.a])).toEqual([]);
    expect(await flag(g, 'guest', t.a)).toBe(0);
    // The same SQL for a member who sees D by ACL lists SA and SB, and flags the row.
    expect(await plan(m, 'member', t.a)).toEqual([t.a, t.sa, t.sb]);
    expect(await below(m, 'member', [t.a])).toEqual([t.sa, t.sb]);
    expect(await flag(m, 'member', t.a)).toBe(1);
    // The HTTP plan from roots agrees.
    expect(((await json(await send('POST', '/api/export/plan', m, { roots: [t.a] }))).pages as { id: string }[]).map((p) => p.id)).toEqual([t.sa, t.sb]);
  });
});

void pageFor;
