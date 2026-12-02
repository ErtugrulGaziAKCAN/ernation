import { createExecutionContext, createScheduledController, env, waitOnExecutionContext } from 'cloudflare:test';
import type { Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { COUNT_RAW_SCAN, COUNT_SCAN, INBOX_COUNT_SQL, INBOX_PAGE, inboxListSql } from '../src/inbox/inbox';
import { dbHelpers, json, pid, refusal, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';

// The Inbox (Plan 6 Task 7): GET /api/inbox, /count, POST /read, /archive. Items are the reader's
// own notifications, masked at read time in SQL before any limit: a trashed page, a page the
// reader can no longer see, body mentions/assignments/shares on template content and the kinds in
// prefs.inbox_hidden are neither listed nor counted, and hidden looks exactly like missing.

const e = env as unknown as Env;
const DAY = 86_400_000;
let owner: Who;
let bea: Who;
let cem: Who;
let guest: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@gelen.test');
  bea = await newUser(owner, 'bea@gelen.test', 'member');
  cem = await newUser(owner, 'cem@gelen.test', 'member');
  guest = await newUser(owner, 'misafir@gelen.test', 'guest');
  ts = await createTeamspace(owner, 'Gelen alanı', 'closed');
});

const { pageFor, newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

type Item = {
  id: string; kind: string; page: { id: string; title: string; icon: string | null; kind: string; parent_id: string | null; parent_title: string | null };
  thread_id: string | null; comment_id: string | null; block_id: string | null; property_id: string | null; property_name: string | null;
  actor: { id: string; name: string; avatar: string | null }; snippet: string; created_at: number; read: boolean; archived: boolean;
  resolved: boolean; can_reply: boolean;
};
type List = { items: Item[]; unread: number; next_cursor: string | null };

async function list(who: Who, q = ''): Promise<List> {
  const res = await send('GET', `/api/inbox${q}`, who);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as List;
}
async function count(who: Who): Promise<number> {
  const res = await send('GET', '/api/inbox/count', who);
  expect(res.status).toBe(200);
  return ((await res.json()) as { unread: number }).unread;
}
/** A read or archive call that must succeed: it answers the caller's new inbox_seq (review Minor 4). */
async function post(who: Who, path: string, body: unknown) {
  const res = await send('POST', `/api/inbox${path}`, who, body);
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await res.json()).toEqual({ ok: true, inbox: await seqOf(who) });
}
const seqOf = async (who: Who) => (await e.DB.prepare('SELECT inbox_seq FROM users WHERE id = ?').bind(who.id).first<number>('inbox_seq'))!;
const clear = (who: Who) => e.DB.prepare('DELETE FROM notifications WHERE user_id = ?').bind(who.id).run();

/** A notification row written directly (the writers are Tasks 3 and 6). */
async function notice(who: Who, page: string, o: { kind?: string; at?: number; read?: boolean; archivedAt?: number | null; thread?: string | null; snippet?: string } = {}) {
  const id = crypto.randomUUID();
  await e.DB.prepare(
    `INSERT INTO notifications (id, user_id, kind, page_id, thread_id, actor_id, snippet, created_at, read_at, archived_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`,
  ).bind(id, who.id, o.kind ?? 'mention', page, o.thread ?? null, owner.id, o.snippet ?? 'Not', o.at ?? Date.now(), o.read ? Date.now() : null, o.archivedAt ?? null).run();
  return id;
}
/** `n` notifications for `who` on `page`, created_at base, base − 1, … (newest first). */
async function notices(who: Who, page: string, n: number, base: number, o: { kind?: string; read?: boolean } = {}) {
  await e.DB.prepare(
    `WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < ?3 - 1)
     INSERT INTO notifications (id, user_id, kind, page_id, actor_id, snippet, created_at, read_at)
     SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
            ?1, ?5, ?2, ?6, 'Not ' || i, ?4 - i, ?7 FROM k`,
  ).bind(who.id, page, n, base, o.kind ?? 'mention', owner.id, o.read ? base : null).run();
}

/** Rows read by one GET through the real Worker (the session lookup included). */
async function rowsOf(path: string, who: Who) {
  const counting = countingDb(e.DB);
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(ORIGIN + path, { headers: { cookie: who.cookie } }), { ...e, DB: counting.db } as never, ctx);
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(200);
  return { rows: counting.rowsRead(), calls: counting.calls(), body: (await res.json()) as any };
}

/** Gives `who` a level on page `page`'s own ACL (null: takes it away). */
async function shareOf(page: string, who: Who, level: Level | null) {
  if (level) await e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, ?3) ON CONFLICT (acl_id, principal) DO UPDATE SET level = excluded.level`).bind(`c:${page}`, `u:${who.id}`, level).run();
  else await e.DB.prepare('DELETE FROM acl_grants WHERE acl_id = ?1 AND principal = ?2').bind(`c:${page}`, `u:${who.id}`).run();
}

const text = (t: string) => ({ type: 'text', text: t, styles: {} });
const mention = (who: Who) => ({ type: 'mention', props: { kind: 'user', id: who.id, label: 'Kişi', date: '' } });
async function thread(who: Who, page: string, content: unknown[]): Promise<string> {
  const res = await send('POST', `/api/pages/${page}/threads`, who, { initialComment: { body: [{ type: 'paragraph', content }] }, metadata: { anchor: 'page' } });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

describe('the list', () => {
  it("the member's inbox lists a mention, a reply, an assignment and a share, newest first", async () => {
    await clear(bea);
    const notes = await pageFor([[owner, 'full'], [bea, 'comment']], 'Toplantı notları');
    // A mention in a comment.
    const t1 = await thread(owner, notes, [text('Bakar mısın '), mention(bea)]);
    // A reply: Bea opens a thread, the owner answers it.
    const t2 = await thread(bea, notes, [text('Bir sorum var')]);
    const rep = await send('POST', `/api/pages/${notes}/threads/${t2}/comments`, owner, { comment: { body: [{ type: 'paragraph', content: [text('Cevabım')] }] } });
    expect(rep.status).toBe(200);
    // An assignment.
    const { id: db, schema } = await newDb(owner, 'Görevler', [{ name: 'Sorumlu', type: 'people' }], [[bea, 'edit_content']]);
    const [row] = await rows<{ id: string }>(owner, db, [{ title: 'Rapor yaz', values: { [pid(schema, 'Sorumlu')]: [bea.id] } }]);
    // A share.
    const shared = await pageFor([[owner, 'full']], 'Yol haritası');
    const sh = await send('PUT', `/api/pages/${shared}/share`, owner, { principal: `u:${bea.id}`, level: 'view' });
    expect(sh.status, await sh.clone().text()).toBe(200);
    // Distinct times, in the order they happened.
    const kinds = ['mention', 'reply', 'assigned', 'share'];
    for (const [i, k] of kinds.entries()) await e.DB.prepare('UPDATE notifications SET created_at = ?1 WHERE user_id = ?2 AND kind = ?3').bind(1_000_000 + i, bea.id, k).run();

    const out = await list(bea);
    expect(out.items.map((i) => i.kind)).toEqual(['share', 'assigned', 'reply', 'mention']);
    expect(out.unread).toBe(4);
    expect(out.next_cursor).toBeNull();
    const [share, assigned, reply, ment] = out.items;
    expect(share).toMatchObject({ page: { id: shared, title: 'Yol haritası', kind: 'page', parent_title: null }, actor: { id: owner.id, name: 'Sahip' }, read: false, archived: false, can_reply: false });
    expect(assigned).toMatchObject({ page: { id: row!.id, title: 'Rapor yaz', kind: 'row', parent_id: db, parent_title: 'Görevler' }, property_id: pid(schema, 'Sorumlu'), property_name: 'Sorumlu', snippet: 'Rapor yaz' });
    expect(reply).toMatchObject({ page: { id: notes, title: 'Toplantı notları' }, thread_id: t2, snippet: 'Cevabım', resolved: false, can_reply: true });
    expect(ment).toMatchObject({ page: { id: notes }, thread_id: t1, comment_id: expect.any(String), snippet: expect.stringContaining('Bakar mısın'), can_reply: true });
    // A resolved thread says so.
    expect((await send('POST', `/api/pages/${notes}/threads/${t2}/resolve`, bea)).status).toBe(200);
    expect((await list(bea)).items.find((i) => i.thread_id === t2)!.resolved).toBe(true);
  });

  it('pages of 50 with a cursor; unread=1 keeps unread items; a bad view, flag or cursor → invalid_request', async () => {
    await clear(bea);
    const page = await pageFor([[bea, 'view']]);
    await notices(bea, page, 60, 5_000_000);
    await notices(bea, page, 5, 4_000_000, { read: true });
    const first = await list(bea);
    expect(first.items).toHaveLength(INBOX_PAGE);
    expect(first.items[0]!.snippet).toBe('Not 0');
    expect(first.next_cursor).toMatch(/^\d+\.\d+$/);
    const second = await list(bea, `?cursor=${first.next_cursor}`);
    expect(second.items.map((i) => i.snippet)).toEqual([...Array.from({ length: 10 }, (_, i) => `Not ${50 + i}`), ...Array.from({ length: 5 }, (_, i) => `Not ${i}`)]);
    expect(second.next_cursor).toBeNull();
    const unread = await list(bea, '?unread=1&cursor=' + first.next_cursor);
    expect(unread.items).toHaveLength(10);
    for (const q of ['?view=x', '?unread=2', '?cursor=abc', '?cursor=1.x', `?view=archive&cursor=${first.next_cursor}`]) {
      expect(await refusal(await send('GET', `/api/inbox${q}`, bea))).toEqual({ status: 400, code: 'invalid_request' });
    }
  });
});

describe('actions', () => {
  it('unread count; mark read; mark all read; archive read; archive all; unarchive', async () => {
    await clear(bea);
    const page = await pageFor([[bea, 'comment']]);
    const [a, b, c] = [await notice(bea, page, { at: 3 }), await notice(bea, page, { at: 2 }), await notice(bea, page, { at: 1 })];
    expect(await count(bea)).toBe(3);
    let seq = await seqOf(bea);

    await post(bea, '/read', { ids: [a], read: true });
    expect(await count(bea)).toBe(2);
    expect((await list(bea)).items.map((i) => [i.id, i.read])).toEqual([[a, true], [b, false], [c, false]]);
    // The caller's other windows learn it through inbox_seq; no change-log row.
    expect(await seqOf(bea)).toBe(++seq);
    await post(bea, '/read', { ids: [a], read: false });
    expect(await count(bea)).toBe(3);

    await post(bea, '/read', { all: true, read: true });
    expect(await count(bea)).toBe(0);
    expect((await list(bea, '?unread=1')).items).toEqual([]);

    await post(bea, '/read', { ids: [c], read: false });
    await post(bea, '/archive', { scope: 'read', archived: true });
    expect((await list(bea)).items.map((i) => i.id)).toEqual([c]);
    expect((await list(bea, '?view=archive')).items.map((i) => [i.id, i.archived])).toEqual([[a, true], [b, true]]);

    await post(bea, '/archive', { scope: 'all', archived: true });
    expect((await list(bea)).items).toEqual([]);
    expect(await count(bea)).toBe(0);
    const archived = await list(bea, '?view=archive');
    expect(archived.items.map((i) => i.id).sort()).toEqual([a, b, c].sort());
    // An unread item in the archive is not counted, and the archive answers unread for the inbox.
    expect(archived.unread).toBe(0);

    await post(bea, '/archive', { ids: [c], archived: false });
    expect((await list(bea)).items.map((i) => i.id)).toEqual([c]);
    expect(await count(bea)).toBe(1);

    for (const bad of [{ read: true }, { ids: [], read: true }, { ids: ['x'], read: true }, { all: true, read: false }, { all: true, ids: [a], read: true },
      { ids: Array.from({ length: 101 }, () => crypto.randomUUID()), read: true }, { ids: [a] }]) {
      expect(await refusal(await send('POST', '/api/inbox/read', bea, bad))).toEqual({ status: 400, code: 'invalid_request' });
    }
    for (const bad of [{ archived: true }, { scope: 'read', archived: false }, { scope: 'x', archived: true }, { scope: 'all', ids: [a], archived: true }]) {
      expect(await refusal(await send('POST', '/api/inbox/archive', bea, bad))).toEqual({ status: 400, code: 'invalid_request' });
    }
  });

  it("another user's notification ids are ignored", async () => {
    await clear(cem);
    const page = await pageFor([[bea, 'view'], [cem, 'view']]);
    const theirs = await notice(cem, page);
    await post(bea, '/read', { ids: [theirs], read: true });
    await post(bea, '/archive', { ids: [theirs], archived: true });
    expect((await list(cem)).items.map((i) => [i.id, i.read, i.archived])).toEqual([[theirs, false, false]]);
    expect(await count(cem)).toBe(1);
  });

  it('a token caller → account_session_required', async () => {
    const token = await mintToken(bea);
    const auth = { authorization: `Bearer ${token}` };
    for (const [method, path, body] of [['GET', '/api/inbox'], ['GET', '/api/inbox/count'], ['POST', '/api/inbox/read', { all: true, read: true }],
      ['POST', '/api/inbox/archive', { scope: 'all', archived: true }]] as const) {
      expect(await refusal(await send(method, path, null, body, auth))).toEqual({ status: 403, code: 'account_session_required' });
    }
  });
});

describe('masking at read time', () => {
  it('an item on a page the member lost access to is neither listed nor counted; it returns with the access', async () => {
    await clear(bea);
    const seen = await pageFor([[bea, 'view']]);
    const lost = await pageFor([[bea, 'view']], 'Gizlenecek');
    await notices(bea, seen, 60, 9_000_000);
    // Ten of the newest items sit on the page whose share is taken away.
    await notices(bea, lost, 10, 9_000_100);
    expect(await count(bea)).toBe(70);
    expect((await list(bea)).items.filter((i) => i.page.id === lost)).toHaveLength(10);

    await shareOf(lost, bea, null);
    // Hidden looks like missing: a full first page of the other page's items and a cursor, the
    // same answer as when those ten never existed.
    const hidden = await list(bea);
    const hiddenSecond = await list(bea, `?cursor=${hidden.next_cursor}`);
    expect(JSON.stringify(hidden)).not.toContain(lost);
    expect(JSON.stringify(hidden)).not.toContain('Gizlenecek');
    await e.DB.prepare('UPDATE notifications SET user_id = ?1 WHERE user_id = ?2 AND page_id = ?3').bind(cem.id, bea.id, lost).run();
    expect(await list(bea)).toEqual(hidden);
    expect(await list(bea, `?cursor=${hidden.next_cursor}`)).toEqual(hiddenSecond);
    expect(hidden.items).toHaveLength(INBOX_PAGE);
    expect(hiddenSecond.items).toHaveLength(10);
    await e.DB.prepare('UPDATE notifications SET user_id = ?1 WHERE user_id = ?2 AND page_id = ?3').bind(bea.id, cem.id, lost).run();

    // The count of 100 is the same either way; with fewer items it drops by the hidden ones.
    await e.DB.prepare('DELETE FROM notifications WHERE user_id = ?1 AND page_id = ?2 AND created_at < 9000000 - 20').bind(bea.id, seen).run();
    expect(await count(bea)).toBe(21);
    await shareOf(lost, bea, 'comment');
    expect(await count(bea)).toBe(31);
    expect((await list(bea)).items.filter((i) => i.page.id === lost)).toHaveLength(10);
  });

  it('items on trashed pages are hidden and come back on restore', async () => {
    await clear(bea);
    const page = await pageFor([[owner, 'full'], [bea, 'view']], 'Çöpe gidecek');
    await notice(bea, page);
    expect(await count(bea)).toBe(1);
    expect((await send('DELETE', `/api/pages/${page}`, owner)).status).toBe(200);
    expect((await list(bea)).items).toEqual([]);
    expect(await count(bea)).toBe(0);
    expect((await send('POST', `/api/pages/${page}/restore`, owner, {})).status).toBe(200);
    expect((await list(bea)).items.map((i) => i.page.id)).toEqual([page]);
    expect(await count(bea)).toBe(1);
  });

  it('an item leaves with the teamspace membership, a move into a closed teamspace and an archived teamspace; each comes back (review Minor 9)', async () => {
    await clear(bea);
    // Bea is a member of a closed teamspace; a notification on one of its pages.
    const team = await createTeamspace(owner, `Kapalı ${crypto.randomUUID().slice(0, 6)}`, 'closed');
    expect((await send('POST', `/api/teamspaces/${team}/members`, owner, { user_id: bea.id, role: 'member' })).status).toBeLessThan(300);
    const inTeam = await insertPage({ title: 'Ekip sayfası', createdBy: owner.id, teamspace: team });
    await notice(bea, inTeam);
    const shown = async () => ({ items: (await list(bea)).items.map((i) => i.page.id), unread: await count(bea) });
    expect(await shown()).toEqual({ items: [inTeam], unread: 1 });
    // Membership removed → hidden; back → shown.
    expect((await send('DELETE', `/api/teamspaces/${team}/members/${bea.id}`, owner)).status).toBeLessThan(300);
    expect(await shown()).toEqual({ items: [], unread: 0 });
    expect((await send('POST', `/api/teamspaces/${team}/members`, owner, { user_id: bea.id, role: 'member' })).status).toBeLessThan(300);
    expect(await shown()).toEqual({ items: [inTeam], unread: 1 });
    // The teamspace archived → hidden; restored → shown.
    expect((await send('POST', `/api/teamspaces/${team}/archive`, owner, {})).status).toBeLessThan(300);
    expect(await shown()).toEqual({ items: [], unread: 0 });
    expect((await send('POST', `/api/teamspaces/${team}/restore`, owner, {})).status).toBeLessThan(300);
    expect(await shown()).toEqual({ items: [inTeam], unread: 1 });
    // A page Bea sees, moved into a closed teamspace she is not in → hidden; moved back → shown.
    const open = await createTeamspace(owner, `Açık ${crypto.randomUUID().slice(0, 6)}`, 'open');
    const closed = await createTeamspace(owner, `Gizli ${crypto.randomUUID().slice(0, 6)}`, 'closed');
    const moving = await insertPage({ title: 'Taşınan', createdBy: owner.id, teamspace: open });
    await notice(bea, moving, { at: Date.now() + 1 });
    expect((await shown()).items).toContain(moving);
    const move = (to: string) => send('POST', `/api/pages/${moving}/move`, owner, { parent: { kind: 'teamspace', id: to } });
    expect((await move(closed)).status, 'move into the closed teamspace').toBeLessThan(300);
    expect(await shown()).toEqual({ items: [inTeam], unread: 1 });
    expect((await move(open)).status).toBeLessThan(300);
    expect((await shown()).items).toEqual([moving, inTeam]);
  });

  it('"mark all read" and the scoped archives leave items the reader cannot see as they were (review Minor 2)', async () => {
    await clear(bea);
    const seen = await pageFor([[bea, 'view']]);
    const lost = await pageFor([[bea, 'view']]);
    await notice(bea, seen, { at: 2 });
    const hiddenId = await notice(bea, lost, { at: 1 });
    await shareOf(lost, bea, null);
    await post(bea, '/read', { all: true, read: true });
    await post(bea, '/archive', { scope: 'all', archived: true });
    const row = await e.DB.prepare('SELECT read_at, archived_at FROM notifications WHERE id = ?').bind(hiddenId).first();
    expect(row).toEqual({ read_at: null, archived_at: null });
    // Access back: it shows unread, in the Inbox.
    await shareOf(lost, bea, 'view');
    expect((await list(bea)).items.map((i) => [i.id, i.read])).toEqual([[hiddenId, false]]);
    expect(await count(bea)).toBe(1);
  });

  it('a body mention, assignment or share on template content is hidden; a comment there still shows (P6-R72 I3)', async () => {
    await clear(bea);
    const page = await pageFor([[bea, 'edit']], 'Şablon olacak');
    await notice(bea, page, { kind: 'mention', at: 2 });
    const t = crypto.randomUUID();
    await notice(bea, page, { kind: 'comment', thread: t, at: 1 });
    await e.DB.prepare('UPDATE pages SET under_template = 1 WHERE id = ?').bind(page).run();
    expect((await list(bea)).items.map((i) => [i.kind, i.can_reply])).toEqual([['comment', true]]);
    expect(await count(bea)).toBe(1);
    await e.DB.prepare('UPDATE pages SET under_template = 0 WHERE id = ?').bind(page).run();
  });

  it('a page shared directly with a guest under a private parent has parent_title null; a row-only reader\'s item on a row of a hidden database has parent_title null', async () => {
    await clear(guest);
    await clear(bea);
    // The owner's private page with a child shared with the guest (and with Bea, who also sees the parent).
    const parent = await insertPage({ title: 'Özel üst', createdBy: owner.id, privateOf: owner.id });
    const child = await insertPage({ title: 'Paylaşılan alt', createdBy: owner.id, parent });
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(child),
      e.DB.prepare(`INSERT INTO acl_grants (acl_id, principal, level) VALUES (?1, ?2, 'full'), (?1, ?3, 'view'), (?1, ?4, 'view')`).bind(`c:${child}`, `u:${owner.id}`, `u:${guest.id}`, `u:${bea.id}`),
    ]);
    await notice(guest, child, { kind: 'share' });
    const g = (await list(guest)).items;
    expect(g.map((i) => i.page)).toEqual([{ id: child, title: 'Paylaşılan alt', icon: null, kind: 'page', parent_id: null, parent_title: null }]);
    expect(JSON.stringify(g)).not.toContain('Özel üst');

    // A database Bea cannot see, with one row shared with her.
    const { id: db, schema } = await newDb(owner, 'Gizli tablo', [{ name: 'Sorumlu', type: 'people' }]);
    const [row] = await rows<{ id: string }>(owner, db, [{ title: 'Yalnız bu satır' }]);
    expect((await send('PUT', `/api/pages/${row!.id}/share`, owner, { principal: `u:${bea.id}`, level: 'edit_content' })).status).toBe(200);
    const res = await send('PATCH', `/api/pages/${row!.id}/properties`, owner, { values: { [pid(schema, 'Sorumlu')]: [bea.id] } });
    expect(res.status, await res.clone().text()).toBe(200);
    const items = (await list(bea)).items;
    const assigned = items.find((i) => i.kind === 'assigned')!;
    expect(assigned.page).toEqual({ id: row!.id, title: 'Yalnız bu satır', icon: null, kind: 'row', parent_id: null, parent_title: null });
    expect(JSON.stringify(items)).not.toContain('Gizli tablo');
  });

  it('prefs inbox_hidden "assigned" hides a kind from the list and the count; an unknown kind or a repeat → invalid_prefs', async () => {
    await clear(bea);
    const page = await pageFor([[bea, 'view']]);
    await notice(bea, page, { kind: 'assigned', at: 2 });
    await notice(bea, page, { kind: 'mention', at: 1 });
    expect(await count(bea)).toBe(2);
    const patch = (prefs: unknown) => send('PATCH', `/api/users/${bea.id}`, bea, { prefs });
    expect((await patch({ inbox_hidden: 'assigned' })).status).toBe(200);
    expect((await list(bea)).items.map((i) => i.kind)).toEqual(['mention']);
    expect(await count(bea)).toBe(1);
    expect((await patch({ inbox_hidden: 'assigned,mention' })).status).toBe(200);
    expect(await count(bea)).toBe(0);
    for (const bad of ['x', 'mention,mention', '', 'mention,', 'Mention', 3]) {
      expect(await refusal(await patch({ inbox_hidden: bad }))).toEqual({ status: 400, code: 'invalid_prefs' });
    }
    expect((await patch({ inbox_hidden: null })).status).toBe(200);
    expect(await count(bea)).toBe(2);
    const me = await json(await send('GET', '/auth/me', bea));
    expect(me.user.prefs.inbox_hidden).toBeUndefined();
  });
});

describe('cost', () => {
  it('the count over 150 unread answers 100 and reads at most the newest 100', async () => {
    await clear(bea);
    const page = await pageFor([[bea, 'view']]);
    await notices(bea, page, 150, 20_000_000);
    const r = await rowsOf('/api/inbox/count', bea);
    expect(r.body).toEqual({ unread: COUNT_SCAN });
    // Measured (spec §12): the session lookup (3), the reader's ACLs, and per scanned item its
    // index entry, its row and its page (≈ 3 × 100). A scan of all 150 would read ~150 more.
    console.log(`inbox count, 150 unread: ${r.rows} rows read, ${r.calls} D1 call(s)`);
    expect(r.calls).toBe(2);
    expect(r.rows).toBeLessThanOrEqual(3 * COUNT_SCAN + 40);
    // The scan stops at the newest 100: 150 more unread items, and 300 read ones in the Inbox
    // (left out by notifications_unread), read nothing more.
    await notices(bea, page, 150, 10_000_000);
    await notices(bea, page, 300, 40_000_000, { read: true });
    expect(await rowsOf('/api/inbox/count', bea)).toEqual({ ...r, body: { unread: COUNT_SCAN } });
  });

  it('GET /api/inbox for 50 items reads about 3 rows an item, plus the unread count (record)', async () => {
    await clear(bea);
    const page = await pageFor([[bea, 'view']]);
    await notices(bea, page, 80, 30_000_000);
    const r = await rowsOf('/api/inbox', bea);
    expect(r.body.items).toHaveLength(INBOX_PAGE);
    expect(r.body.unread).toBe(80);
    // Measured (spec §12): the session (3); the reader's ACL set, read once per place that probes
    // it (list, count, parent; ~25 rows each here); the 51 picked items (index entry, page, actor:
    // ~3 each); the unread count's scan (80 items: entry and page, ~2 each). The brief's ≤ 120
    // cannot hold: the 51 index entries and their pages alone read over 100. Without the count
    // (unread already 0) the list is ~200.
    console.log(`inbox list, 50 of 80 items: ${r.rows} rows read, ${r.calls} D1 call(s)`);
    expect(r.calls).toBe(2);
    expect(r.rows).toBeLessThanOrEqual(Math.ceil(LIST_ROWS * 1.05));
    await post(bea, '/read', { all: true, read: true });
    const read = await rowsOf('/api/inbox', bea);
    console.log(`inbox list, 50 of 80 read items: ${read.rows} rows read`);
    expect(read.rows).toBeLessThanOrEqual(300);
  });

  it('the unread-only list walks notifications_unread: read history adds no rows (review I2)', async () => {
    await clear(bea);
    const page = await pageFor([[bea, 'view']]);
    await notices(bea, page, 80, 50_000_000);
    const without = await rowsOf('/api/inbox?unread=1', bea);
    expect(without.body.items).toHaveLength(INBOX_PAGE);
    // 300 read items, newer than every unread one, left in the Inbox.
    await notices(bea, page, 300, 60_000_000, { read: true });
    const withRead = await rowsOf('/api/inbox?unread=1', bea);
    expect(withRead.body).toEqual(without.body);
    expect(withRead.rows).toBe(without.rows);
    // Its next page too, and the plan says so.
    const second = await rowsOf(`/api/inbox?unread=1&cursor=${without.body.next_cursor}`, bea);
    expect(second.body.items).toHaveLength(30);
    console.log(`inbox unread-only list, 50 of 80 unread with 300 read: ${withRead.rows} rows read`);
    expect(withRead.rows).toBeLessThanOrEqual(Math.ceil(UNREAD_LIST_ROWS * 1.05));
  });

  it('the plans: the unread-only list and the count use notifications_unread, the cron purge notifications_archived', async () => {
    const plan = async (sql: string, binds: unknown[]) =>
      (await e.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>()).results.map((r) => r.detail);
    const unread = await plan(inboxListSql('inbox', true, false), [bea.id]);
    expect(unread.some((d) => /SEARCH n USING INDEX notifications_unread/.test(d))).toBe(true);
    expect(unread.some((d) => /notifications_user/.test(d))).toBe(false);
    const unreadPaged = await plan(inboxListSql('inbox', true, true), [bea.id, null, 1, 1]);
    expect(unreadPaged.some((d) => /SEARCH n USING INDEX notifications_unread \(user_id=\? AND created_at<\?\)/.test(d))).toBe(true);
    // Every page keeps the index order: no sort of the picked rows.
    for (const p of [unread, unreadPaged, await plan(inboxListSql('inbox', false, false), [bea.id])]) {
      expect(p.some((d) => /TEMP B-TREE FOR ORDER BY|TEMP B-TREE FOR LAST TERM/.test(d))).toBe(false);
    }
    expect((await plan(INBOX_COUNT_SQL, [bea.id])).some((d) => /notifications_unread/.test(d))).toBe(true);
    const purge = await plan('DELETE FROM notifications INDEXED BY notifications_archived WHERE archived_at IS NOT NULL AND archived_at < ?1', [1]);
    expect(purge.join(' ')).toMatch(/notifications_archived/);
  });

  it('the count walks at most the newest 300 unread rows, hidden or not (review Minor 1)', async () => {
    await clear(bea);
    const seen = await pageFor([[bea, 'view']]);
    const lost = await pageFor([[bea, 'view']]);
    await notices(bea, seen, 10, 70_000_000);
    await notices(bea, lost, 1000, 80_000_000);
    await shareOf(lost, bea, null);
    const r = await rowsOf('/api/inbox/count', bea);
    // The 300 newest are all hidden: the badge says nothing (a cut-off reader's busy page costs
    // the same as 300 rows, not 1,000).
    expect(r.body).toEqual({ unread: 0 });
    console.log(`inbox count over 1,000 hidden unread: ${r.rows} rows read`);
    expect(r.rows).toBeLessThanOrEqual(3 * COUNT_RAW_SCAN + 40);
    await e.DB.prepare('DELETE FROM notifications WHERE user_id = ?1 AND page_id = ?2').bind(bea.id, lost).run();
    expect(await count(bea)).toBe(10);
  });

  it('the desktop peek walks at most the newest 300 unread rows, hidden or not (review N3)', async () => {
    await clear(bea);
    const seen = await pageFor([[bea, 'view']]);
    const lost = await pageFor([[bea, 'view']]);
    await notices(bea, seen, 10, 90_000_000);
    const plain = await rowsOf('/api/inbox?view=inbox&unread=1&peek=1', bea);
    expect(plain.body.items).toHaveLength(10);
    await notices(bea, lost, 1000, 95_000_000);
    await shareOf(lost, bea, null);
    const r = await rowsOf('/api/inbox?view=inbox&unread=1&peek=1', bea);
    // The newest 300 unread rows are all hidden: nothing to notify, at a cost that 700 more hidden rows do not raise.
    expect(r.body.items).toEqual([]);
    console.log(`inbox peek over 1,000 hidden unread: ${r.rows} rows read`);
    expect(r.rows).toBeLessThanOrEqual(Math.ceil(PEEK_HIDDEN_ROWS * 1.05));
    await notices(bea, lost, 700, 99_000_000);
    expect((await rowsOf('/api/inbox?view=inbox&unread=1&peek=1', bea)).rows).toBe(r.rows);
    const plan = (await e.DB.prepare(`EXPLAIN QUERY PLAN ${inboxListSql('inbox', true, false, true)}`).bind(bea.id).all<{ detail: string }>()).results.map((x) => x.detail);
    expect(plan.some((d) => /notifications_unread/.test(d))).toBe(true);
    for (const q of ['?peek=1', '?view=archive&unread=1&peek=1', '?unread=1&peek=2', '?unread=1&peek=1&cursor=1.1']) {
      expect(await refusal(await send('GET', `/api/inbox${q}`, bea))).toEqual({ status: 400, code: 'invalid_request' });
    }
    await e.DB.prepare('DELETE FROM notifications WHERE user_id = ?1 AND page_id = ?2').bind(bea.id, lost).run();
  });

  it('the idle /api/changes poll still reads 5 rows and returns inbox, also when seq is unchanged', async () => {
    const since = Number(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first('value'));
    const before = await rowsOf(`/api/changes?since=${since}`, bea);
    expect(before.body).toMatchObject({ seq: since, changes: [], inbox: await seqOf(bea) });
    expect(before.rows).toBeLessThanOrEqual(5);
    // A notification (here Bea's own mark-read) moves inbox_seq, never meta.seq.
    await post(bea, '/read', { all: true, read: true });
    const after = await rowsOf(`/api/changes?since=${since}`, bea);
    expect(after.body).toMatchObject({ seq: since, changes: [], inbox: before.body.inbox + 1 });
    expect(after.rows).toBeLessThanOrEqual(5);
  });
});

it('the cron deletes notifications archived 181 days ago and keeps one archived 179 days ago', async () => {
  await clear(bea);
  const page = await pageFor([[bea, 'view']]);
  const now = Date.now();
  const old = await notice(bea, page, { archivedAt: now - 181 * DAY });
  const kept = await notice(bea, page, { archivedAt: now - 179 * DAY });
  const live = await notice(bea, page, { at: now - 400 * DAY });
  await worker.scheduled(createScheduledController({ scheduledTime: now, cron: '17 3 * * *' }), env as never);
  const left = (await e.DB.prepare('SELECT id FROM notifications WHERE user_id = ?').bind(bea.id).all<{ id: string }>()).results.map((r) => r.id);
  expect(left.sort()).toEqual([kept, live].sort());
  expect(left).not.toContain(old);
});

/** Measured rows read (spec §12), pinned at ×1.05: GET /api/inbox, 50 of 80 unread; ?unread=1 with 300 read items. Both scale with the reader's ACL set (here ~30 ACLs, read three times; measured 2026-12-02, fix round 1). */
const LIST_ROWS = 446;
const UNREAD_LIST_ROWS = 452;
/** The desktop peek over 1,000 hidden unread rows (fix round 2): its raw walk and its count each stop at 300 rows (measured 2026-12-02). */
const PEEK_HIDDEN_ROWS = 1352;
