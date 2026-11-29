import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { bumpSeq, insertChangesSql } from '../src/changes';
import { bootstrapOwner, createTeamspace, newUser, send, type Who } from './helpers';

let owner: Who;
let alice: Who;
let bob: Who;
let carol: Who;
let ts = ''; // open, the default teamspace: everyone joins it
let closedTs = ''; // alice owner, bob member

type Change = { seq: number; page_id: string; kind: string };
type Changes = { epoch: string; seq: number; more: boolean; changes: Change[] };

async function api(who: Who, method: string, path: string, body?: unknown) {
  const res = await send(method, path, who, body);
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, any> };
}
async function create(who: Who, parent: unknown, title = 'Sayfa'): Promise<string> {
  const r = await api(who, 'POST', '/api/pages', { parent, title });
  expect(r.status, r.text).toBe(201);
  return r.body.page.id as string;
}
async function changes(who: Who, since: number): Promise<Changes & { text: string }> {
  const r = await api(who, 'GET', `/api/changes?since=${since}`);
  expect(r.status).toBe(200);
  return { ...(r.body as Changes), text: r.text };
}
const top = async () => Number(await env.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first('value'));
const ok = async (p: Promise<{ status: number; text: string }>) => {
  const r = await p;
  expect(r.status, r.text).toBeLessThan(300);
};
const logRows = async (from: number) =>
  (await env.DB.prepare('SELECT seq, page_id, kind, acl_id FROM changes WHERE seq > ? ORDER BY seq').bind(from).all<{ seq: number; page_id: string; kind: string; acl_id: string }>()).results;

beforeAll(async () => {
  owner = await bootstrapOwner('owner@changes.test');
  ts = await createTeamspace(owner, 'Genel', 'open');
  alice = await newUser(owner, 'alice@changes.test', 'member');
  bob = await newUser(owner, 'bob@changes.test', 'member');
  carol = await newUser(owner, 'carol@changes.test', 'member');
  closedTs = await createTeamspace(alice, 'Kapalı', 'closed');
  await ok(api(alice, 'POST', `/api/teamspaces/${closedTs}/members`, { user_id: bob.id, role: 'member' }));
});

describe('change log', () => {
  it('archive and restore notify people a page of the teamspace was shared with; repeating them appends nothing', async () => {
    const page = await create(alice, { kind: 'teamspace', id: closedTs }, 'Carol ile');
    await ok(api(alice, 'PUT', `/api/pages/${page}/share`, { principal: `u:${carol.id}`, level: 'comment' }));
    const none = await create(alice, { kind: 'teamspace', id: closedTs }, 'Owner hiçbir şey');
    await ok(api(alice, 'PUT', `/api/pages/${none}/share`, { principal: `u:${owner.id}`, level: 'none' }));
    let before = await top();
    await ok(api(alice, 'POST', `/api/teamspaces/${closedTs}/archive`, {}));
    const c = await changes(carol, before);
    expect(c.changes.map((x) => [x.page_id, x.kind])).toEqual([['', 'acl']]);
    expect((await changes(owner, before)).changes).toEqual([]); // a `none` grant is no access
    expect((await logRows(before)).filter((r) => r.acl_id === `u:${carol.id}`)).toHaveLength(1);
    before = await top();
    await ok(api(alice, 'POST', `/api/teamspaces/${closedTs}/archive`, {}));
    expect(await top()).toBe(before);
    await ok(api(alice, 'POST', `/api/teamspaces/${closedTs}/restore`, {}));
    expect((await changes(carol, before)).changes.map((x) => x.kind)).toEqual(['acl']);
    before = await top();
    await ok(api(alice, 'POST', `/api/teamspaces/${closedTs}/restore`, {}));
    expect(await top()).toBe(before);
  });

  it('favorites append a change only when they change', async () => {
    const page = await create(alice, { kind: 'teamspace', id: ts }, 'Favori');
    const hidden = await create(bob, { kind: 'private', id: bob.id }, 'Bob’un');
    let before = await top();
    expect((await api(alice, 'PUT', `/api/favorites/${hidden}`, {})).status).toBe(404);
    expect((await api(alice, 'DELETE', `/api/favorites/${page}`)).status).toBe(200); // not a favorite
    expect(await top()).toBe(before);
    await ok(api(alice, 'PUT', `/api/favorites/${page}`, {}));
    expect(await top()).toBe(before + 1);
    before = await top();
    await ok(api(alice, 'PUT', `/api/favorites/${page}`, {})); // already there, no new place
    expect(await top()).toBe(before);
    await ok(api(alice, 'PUT', `/api/favorites/${page}`, { after: null }));
    expect(await top()).toBe(before + 1);
    await ok(api(alice, 'DELETE', `/api/favorites/${page}`));
    expect(await top()).toBe(before + 2);
    await ok(api(alice, 'DELETE', `/api/favorites/${page}`));
    expect(await top()).toBe(before + 2);
  });

  it('changes are numbered without gaps and a client that saw N gets only later ones', async () => {
    const start = await top();
    const page = await create(alice, { kind: 'teamspace', id: ts }, 'Günlük');
    await ok(api(alice, 'PATCH', `/api/pages/${page}`, { title: 'Günlük 2' }));
    // Concurrent writers never share or skip a number.
    await Promise.all([alice, bob, carol, alice, bob, carol, alice, bob].map((w, i) => create(w, { kind: 'page', id: page }, `Eş ${i}`)));
    const other = await create(bob, { kind: 'teamspace', id: ts }, 'Hedef');
    await ok(api(alice, 'POST', `/api/pages/${page}/move`, { parent: { kind: 'page', id: other } }));
    await ok(api(alice, 'PUT', `/api/favorites/${page}`, {}));
    await ok(api(alice, 'PUT', `/api/pages/${page}/share`, { principal: `u:${carol.id}`, level: 'edit' }));
    await ok(api(alice, 'DELETE', `/api/pages/${page}/share/${encodeURIComponent(`u:${carol.id}`)}`));
    await ok(api(alice, 'DELETE', `/api/pages/${page}`));
    await ok(api(alice, 'POST', `/api/pages/${page}/restore`, {}));
    await ok(api(alice, 'POST', `/api/pages/${page}/share/reset`, {}));
    await ok(api(alice, 'POST', `/api/teamspaces/${closedTs}/members`, { user_id: carol.id, role: 'member' }));
    await ok(api(alice, 'DELETE', `/api/teamspaces/${closedTs}/members/${carol.id}`));
    await ok(api(alice, 'POST', `/api/teamspaces/${closedTs}/archive`, {}));
    await ok(api(alice, 'POST', `/api/teamspaces/${closedTs}/restore`, {}));
    await ok(api(alice, 'PATCH', `/api/teamspaces/${closedTs}`, { levels: { members: 'edit' } }));

    const rows = await logRows(start);
    expect(rows.length).toBeGreaterThan(20);
    rows.forEach((r, i) => expect(r.seq).toBe(start + i + 1));
    expect(await top()).toBe(rows.at(-1)!.seq);
    expect(new Set(rows.map((r) => r.kind))).toEqual(new Set(['create', 'update', 'move', 'favorite', 'acl', 'trash', 'restore']));

    const all = await changes(alice, start);
    expect(all.epoch).toBe(await env.DB.prepare(`SELECT value FROM meta WHERE key = 'epoch'`).first('value'));
    expect(all.seq).toBe(await top());
    expect(all.more).toBe(false);
    expect(all.changes.length).toBeGreaterThan(0);
    for (const c of all.changes) expect(c.seq).toBeGreaterThan(start);
    expect(Object.keys(all.changes[0]!)).toEqual(['seq', 'page_id', 'kind']);
    const mid = all.changes[Math.floor(all.changes.length / 2)]!.seq;
    const later = await changes(alice, mid);
    expect(later.changes.map((c) => c.seq)).toEqual(all.changes.filter((c) => c.seq > mid).map((c) => c.seq));
    expect((await changes(alice, await top())).changes).toEqual([]);
    // A bad or missing since is 0.
    expect((await changes(alice, -5)).changes.length).toBeGreaterThan(0);
  });

  it('a reader gets only rows they may read, and still advances to the latest seq', async () => {
    const before = await top();
    const secret = await create(alice, { kind: 'private', id: alice.id }, 'Kimse görmesin');
    await ok(api(alice, 'PATCH', `/api/pages/${secret}`, { title: 'Kimse görmesin 2' }));
    const closedPage = await create(alice, { kind: 'teamspace', id: closedTs }, 'Kapalı not');
    const b = await changes(bob, before);
    expect(b.changes.map((c) => c.page_id)).toEqual([closedPage]); // bob is a member of the closed teamspace
    const c = await changes(carol, before);
    expect(c.changes).toEqual([]);
    expect(c.seq).toBe(await top());
    expect(c.text).not.toContain(secret);
    const a = await changes(alice, before);
    expect(a.changes.filter((x) => x.page_id === secret).map((x) => x.kind)).toEqual(['create', 'update']);
  });

  it('GET /api/tree carries the epoch and seq it was read at, so a client starts its cursor there (R15)', async () => {
    const t1 = await api(alice, 'GET', '/api/tree');
    expect(t1.status).toBe(200);
    const epoch = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'epoch'`).first('value');
    expect(t1.body.epoch).toBe(epoch);
    expect(t1.body.seq).toBe(await top());
    // Nothing new since the tree: the cursor is already at the end.
    expect((await changes(alice, t1.body.seq)).changes).toEqual([]);
    // A later write shows up after that cursor, and in the next tree's seq.
    const page = await create(bob, { kind: 'teamspace', id: ts }, 'Sonra');
    const after = await changes(alice, t1.body.seq);
    expect(after.changes.map((c) => [c.page_id, c.kind])).toEqual([[page, 'create']]);
    const t2 = await api(alice, 'GET', '/api/tree');
    expect(t2.body.seq).toBe(after.seq);
    expect(t2.body.pages.some((p: { id: string }) => p.id === page)).toBe(true);
  });

  it('returns 1000 rows at a time with more until the end', async () => {
    const before = await top();
    await env.DB.batch([
      env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1005)
        ${insertChangesSql(`SELECT '' AS page_id, 'acl' AS kind, 'u:' || ?1 AS acl_id, ?1 AS actor_id, 0 AS at FROM n`, { id: alice.id })}`).bind(alice.id),
      bumpSeq(env.DB),
    ]);
    expect(await top()).toBe(before + 1005);
    const first = await changes(alice, before);
    expect(first.changes.length).toBe(1000);
    expect(first.more).toBe(true);
    expect(first.seq).toBe(before + 1000);
    const rest = await changes(alice, first.seq);
    expect(rest.changes.length).toBe(5);
    expect(rest.more).toBe(false);
    expect(rest.seq).toBe(before + 1005);
    expect((await changes(bob, before)).changes).toEqual([]); // under u:alice only
  });

  it('a move between ACLs writes gone under the old ACL and move under the new', async () => {
    const page = await create(alice, { kind: 'teamspace', id: ts }, 'Göçmen');
    const kid = await create(alice, { kind: 'page', id: page }, 'Göçmenin çocuğu');
    const target = await create(alice, { kind: 'teamspace', id: closedTs }, 'Yeni yuva');
    const before = await top();
    await ok(api(alice, 'POST', `/api/pages/${page}/move`, { parent: { kind: 'page', id: target } }));
    const rows = await logRows(before);
    expect(rows.map((r) => [r.page_id, r.kind, r.acl_id]).sort()).toEqual([
      [kid, 'gone', `t:${ts}`], [kid, 'move', `t:${closedTs}`], [page, 'gone', `t:${ts}`], [page, 'move', `t:${closedTs}`],
    ].sort());
    // Carol (open teamspace, not in the closed one) learns something went away, without the ids.
    const c = await changes(carol, before);
    expect(c.changes.map((x) => [x.page_id, x.kind])).toEqual([['', 'gone'], ['', 'gone']]);
    const b = await changes(bob, before);
    expect(b.changes.map((x) => x.page_id).sort()).toEqual([kid, kid, page, page].sort());
  });

  it('access changes notify the people they affect, never with a page they cannot see', async () => {
    const page = await create(alice, { kind: 'teamspace', id: closedTs }, 'Paylaşım');
    let before = await top();
    await ok(api(alice, 'PUT', `/api/pages/${page}/share`, { principal: `u:${carol.id}`, level: 'view' }));
    let c = await changes(carol, before);
    expect(c.changes.map((x) => [x.page_id, x.kind])).toContainEqual([page, 'acl']);
    before = await top();
    await ok(api(alice, 'DELETE', `/api/pages/${page}/share/${encodeURIComponent(`u:${carol.id}`)}`));
    c = await changes(carol, before);
    expect(c.changes.map((x) => [x.page_id, x.kind])).toEqual([['', 'acl']]); // she lost it: refetch, no id
    // Teamspace membership: the person added or removed gets a row.
    before = await top();
    await ok(api(alice, 'DELETE', `/api/teamspaces/${closedTs}/members/${bob.id}`));
    const b = await changes(bob, before);
    expect(b.changes.map((x) => x.kind)).toEqual(['acl']);
    before = await top();
    await ok(api(alice, 'POST', `/api/teamspaces/${closedTs}/members`, { user_id: bob.id, role: 'member' }));
    expect((await changes(bob, before)).changes.map((x) => x.kind)).toContain('acl');
    // Archiving: every member hears about it, though the teamspace's own ACL is unreadable now.
    before = await top();
    await ok(api(alice, 'POST', `/api/teamspaces/${closedTs}/archive`, {}));
    expect((await changes(bob, before)).changes.map((x) => x.kind)).toContain('acl');
    expect((await changes(carol, before)).changes.map((x) => x.kind)).toEqual(['acl']); // shared a page of it earlier
    expect((await changes(owner, before)).changes).toEqual([]); // only a `none` grant there
    await ok(api(alice, 'POST', `/api/teamspaces/${closedTs}/restore`, {}));
    // Moving into the private section: whoever had access through a group gets a row without the id.
    const shared = await create(alice, { kind: 'teamspace', id: ts }, 'Grupla paylaşılan');
    await ok(api(alice, 'PUT', `/api/pages/${shared}/share`, { principal: `u:${bob.id}`, level: 'edit' }));
    before = await top();
    await ok(api(alice, 'POST', `/api/pages/${shared}/move`, { parent: { kind: 'private', id: alice.id } }));
    for (const who of [bob, carol, owner]) {
      const r = await changes(who, before);
      expect(r.changes.length, who.id).toBeGreaterThan(0);
      expect(r.text).not.toContain(shared);
    }
  });
});
