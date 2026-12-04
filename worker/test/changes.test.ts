import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bumpSeq, CHANGE_KINDS, insertChangesSql } from '../src/changes';
import worker from '../src/index';
import { dbHelpers, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, mintToken, newUser, ORIGIN, send, type Who } from './helpers';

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

describe('the database-aware poll (rows=1, P7-R8/F1, P7-R9/F2)', () => {
  type Entry = Change & { ds?: string; db?: boolean };
  const logTop = async () => Number(await env.DB.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM changes').first('s'));
  async function poll(who: Who, since: number, rowsMode: boolean): Promise<Changes & { changes: Entry[]; text: string }> {
    const r = await api(who, 'GET', `/api/changes?since=${since}${rowsMode ? '&rows=1' : ''}`);
    expect(r.status, r.text).toBe(200);
    return { ...(r.body as Changes), text: r.text } as Changes & { changes: Entry[]; text: string };
  }
  /** Rows read by one poll through the real Worker (the session lookup included). */
  async function readsOf(who: Who, path: string) {
    const counting = countingDb(env.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(ORIGIN + path, { headers: { cookie: who.cookie } }), { ...env, DB: counting.db } as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    return { rows: counting.rowsRead(), body: (await res.json()) as Changes };
  }
  const fixtures = dbHelpers(() => ({ owner, teamspace: ts }));

  it('a value write appears in the rows=1 poll (with ds) and not in the default poll', async () => {
    const db = await fixtures.newDb(owner, 'Yoklanan', [{ name: 'Puan', type: 'number' }], [[alice, 'edit']]);
    const [row] = await rows(owner, db.id, [{ title: 'Satır' }]);
    const since = await logTop();
    const metaSince = await top();
    const w = await send('PATCH', `/api/pages/${row.id}/properties`, owner, { values: { [pid(db.schema, 'Puan')]: 3 } });
    expect(w.status).toBe(200);
    expect((await poll(alice, metaSince, false)).changes).toEqual([]);
    const r = await poll(alice, since, true);
    expect(r.changes).toEqual([{ seq: expect.any(Number), page_id: row.id, kind: 'row', ds: db.id }]);
    expect(r.seq).toBe(await logTop());
    // Polling again from there is idle.
    expect((await poll(alice, r.seq, true)).changes).toEqual([]);
  });

  it('an idle rows=1 poll reads ≤ 6 rows; the default idle poll still reads 5 rows', async () => {
    const idle = await readsOf(alice, `/api/changes?since=${await logTop()}&rows=1`);
    expect(idle.body.changes).toEqual([]);
    expect(idle.rows).toBeLessThanOrEqual(6);
    const plain = await readsOf(alice, `/api/changes?since=${await top()}`);
    expect(plain.body.changes).toEqual([]);
    expect(plain.rows).toBeLessThanOrEqual(5);
  });

  it('a database share logs entries with ds and db true on the database page: as many for 30 rows as for 3 (P7-R59)', async () => {
    const shared = async (n: number, who: Who) => {
      const db = await fixtures.newDb(owner, `Paylaşılan veritabanı ${n}`);
      await rows(owner, db.id, Array.from({ length: n }, (_, i) => ({ title: `Satır ${i}` })));
      const since = await logTop();
      await ok(api(owner, 'PUT', `/api/pages/${db.id}/share`, { principal: `u:${who.id}`, level: 'view' }));
      const r = await poll(who, since, true);
      // The share's aggregated row entry and its acl entries: each names the database, with ds and db.
      for (const c of r.changes) expect(c).toEqual({ seq: expect.any(Number), page_id: db.id, kind: expect.stringMatching(/^(acl|row)$/), ds: db.id, db: true });
      return r.changes.map((c) => c.kind).sort();
    };
    const few = await shared(3, carol);
    expect(few).toContain('acl');
    expect(few.length).toBeLessThanOrEqual(3);
    expect(await shared(30, bob)).toEqual(few);
  });

  it('a computed-only change and a view edit log entries with ds and db true', async () => {
    const proj = await fixtures.newDb(owner, 'Kaynak projeler', [{ name: 'Bütçe', type: 'number' }], [[alice, 'edit']]);
    const task = await fixtures.newDb(owner, 'Toplayan görevler', [], [[alice, 'edit']]);
    const s1 = await ops(owner, task.id, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: proj.id } } }]);
    await ops(owner, task.id, [{ op: 'add', property: { name: 'Toplam', type: 'rollup', config: { relation: pid(s1, 'Proje'), target: pid(proj.schema, 'Bütçe'), function: 'sum' } } }]);
    const [p] = await rows(owner, proj.id, [{ title: 'P', values: { [pid(proj.schema, 'Bütçe')]: 5 } }]);
    await rows(owner, task.id, [{ title: 'G', values: { [pid(s1, 'Proje')]: [p.id] } }]);
    let since = await logTop();
    await ok(api(owner, 'PATCH', `/api/pages/${p.id}/properties`, { values: { [pid(proj.schema, 'Bütçe')]: 9 } }));
    let r = await poll(alice, since, true);
    expect(r.changes).toContainEqual({ seq: expect.any(Number), page_id: task.id, kind: 'computed', ds: task.id, db: true });
    expect(r.changes).toContainEqual({ seq: expect.any(Number), page_id: p.id, kind: 'row', ds: proj.id });
    since = await logTop();
    const views = (await (await send('GET', `/api/databases/${task.id}`, owner)).json()) as { database: { views: { id: string }[] } };
    await ok(api(owner, 'PATCH', `/api/databases/${task.id}/views`, { ops: [{ op: 'update', id: views.database.views[0]!.id, patch: { name: 'Tablo' } }] }));
    r = await poll(alice, since, true);
    expect(r.changes).toEqual([{ seq: expect.any(Number), page_id: task.id, kind: 'schema', ds: task.id, db: true }]);
  });

  it('template content is left out of the rows=1 poll and of any token poll; the web default poll keeps it (P7-R57, P7-R68)', async () => {
    const db = await fixtures.newDb(owner, 'Şablonlu günlük', [], [[alice, 'edit']]);
    const since = await logTop();
    const metaSince = await top();
    const made = await api(owner, 'POST', `/api/databases/${db.id}/templates`, { title: 'Şablon' });
    expect(made.status, made.text).toBe(201);
    const tpl = made.body.template.id as string;
    const inner = await api(owner, 'POST', '/api/databases', { parent: { kind: 'page', id: tpl }, title: 'İç', inline: true, properties: [], subpage_block: false });
    expect(inner.status, inner.text).toBe(201);
    const innerId = inner.body.page.id as string;
    const [row] = await rows(owner, innerId, [{ title: 'Şablon satırı' }]);
    await ok(api(owner, 'PATCH', `/api/pages/${row.id}/properties`, { values: { title: 'Değişti' } }));
    await ok(api(owner, 'PATCH', `/api/pages/${tpl}/properties`, { values: { title: 'Şablon 2' } }));
    const ours = [tpl, innerId, row.id];
    // An ordinary page's change in the same span is still listed.
    const plain = await create(owner, { kind: 'teamspace', id: ts }, 'Sıradan sayfa');
    const r = await poll(alice, since, true);
    expect(r.changes.filter((c) => ours.includes(c.page_id))).toEqual([]);
    expect(r.text).not.toMatch(new RegExp(ours.join('|')));
    expect(r.changes.map((c) => c.page_id)).toContain(plain);
    // A token's poll, either mode, leaves them out too.
    const token = await mintToken(alice);
    for (const q of [`since=${since}&rows=1`, `since=${metaSince}`]) {
      const res = await SELF.fetch(`${ORIGIN}/api/changes?${q}`, { headers: { authorization: `Bearer ${token}` } });
      const text = await res.text();
      expect(res.status, text).toBe(200);
      expect(text, q).not.toMatch(new RegExp(ours.join('|')));
    }
    // The web session's default poll (its tree sync) is unchanged: the inline database's entry is there.
    expect((await changes(alice, metaSince)).changes.map((c) => c.page_id)).toContain(innerId);
  });

  it('a row whose database is hidden carries no ds in the rows=1 poll', async () => {
    const db = await fixtures.newDb(owner, 'Gizli tablo', [{ name: 'Puan', type: 'number' }]);
    const [row] = await rows(owner, db.id, [{ title: 'Paylaşılan satır' }]);
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(row.id),
      env.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?), (?, ?, ?)').bind(`c:${row.id}`, `u:${owner.id}`, 'full', `c:${row.id}`, `u:${carol.id}`, 'edit'),
    ]);
    const since = await logTop();
    await ok(api(owner, 'PATCH', `/api/pages/${row.id}/properties`, { values: { [pid(db.schema, 'Puan')]: 1 } }));
    const r = await poll(carol, since, true);
    expect(r.changes).toEqual([{ seq: expect.any(Number), page_id: row.id, kind: 'row' }]);
    expect(r.text).not.toContain(db.id);
  });
});

// P7-R107, P7-R108 (Atlas's sync contract): a restore moves edited_at as an edit does (Notion
// parity), its entry names the row's data source; every answer carries the log's raw top (`top`)
// beside `seq`, so a client sees a rollback (a D1 restore drops the top below what it saw); and every
// kind the log holds is one of the contract's list (spec §8, CHANGE_KINDS), which Atlas's mock is made from.
describe('restores, the raw top and the kinds (P7-R107, P7-R108)', () => {
  const fixtures = dbHelpers(() => ({ owner, teamspace: ts }));
  const logTop = async () => Number(await env.DB.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM changes').first('s'));
  const edited = async (id: string) => env.DB.prepare('SELECT edited_at, edited_by FROM pages WHERE id = ?').bind(id).first<{ edited_at: number; edited_by: string }>();

  it('restoring a page moves its edited_at and edited_by, as an edit does', async () => {
    const page = await create(owner, { kind: 'teamspace', id: ts }, 'Geri gelen sayfa');
    await env.DB.prepare('UPDATE pages SET edited_at = 1000, edited_by = ? WHERE id = ?').bind(owner.id, page).run();
    await ok(api(owner, 'DELETE', `/api/pages/${page}`));
    const before = Date.now();
    await ok(api(alice, 'POST', `/api/pages/${page}/restore`, {}));
    const e = (await edited(page))!;
    expect(e.edited_at).toBeGreaterThanOrEqual(before);
    expect(e.edited_by).toBe(alice.id);
  });

  it('restoring a row moves its edited_at; its rows=1 entry is a row entry naming the data source', async () => {
    const db = await fixtures.newDb(owner, 'Geri gelen satırlar', [], [[alice, 'edit_content']]);
    const ds = crypto.randomUUID();
    await env.DB.prepare('UPDATE databases SET data_source_id = ? WHERE page_id = ?').bind(ds, db.id).run();
    const [row] = await rows(owner, db.id, [{ title: 'Satır' }]);
    await ok(api(owner, 'DELETE', `/api/pages/${row.id}`));
    await env.DB.prepare('UPDATE pages SET edited_at = 1000 WHERE id = ?').bind(row.id).run();
    const since = await logTop();
    const before = Date.now();
    await ok(api(alice, 'POST', `/api/pages/${row.id}/restore`, {}));
    const e = (await edited(row.id))!;
    expect(e.edited_at).toBeGreaterThanOrEqual(before);
    expect(e.edited_by).toBe(alice.id);
    const r = await api(alice, 'GET', `/api/changes?since=${since}&rows=1`);
    expect(r.body.changes).toContainEqual({ seq: expect.any(Number), page_id: row.id, kind: 'row', ds });
    // The row page reads the new time on /v1 too.
    const token = await mintToken(alice);
    const res = await SELF.fetch(`${ORIGIN}/v1/pages/${row.id}`, { headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03' } });
    expect(Date.parse(((await res.json()) as { last_edited_time: string }).last_edited_time)).toBeGreaterThanOrEqual(before - 1000);
  });

  it('every answer carries `top`, the raw top it follows; after a rollback it is below what the client saw while `seq` is not', async () => {
    await create(owner, { kind: 'teamspace', id: ts }, 'Tepe');
    // rows=1 follows the log's top; the default poll meta.seq (equal here: the last write was a page's).
    const tops: Record<string, number> = { '': await top(), '&rows=1': await logTop() };
    for (const [q, t] of Object.entries(tops)) {
      const r = await api(owner, 'GET', `/api/changes?since=0${q}`);
      expect(r.body.top, q).toBe(t);
      // A D1 restore (Time Travel) drops the log below a client's cursor: `seq` answers the cursor, `top` the truth.
      const saw = t + 50;
      const back = await api(owner, 'GET', `/api/changes?since=${saw}${q}`);
      expect(back.body.seq, q).toBe(saw);
      expect(back.body.top, q).toBe(t);
      expect(back.body.top, q).toBeLessThan(saw);
    }
  });
});

afterAll(async () => {
  // Every kind this file's writes logged is in the contract's list (P7-R108).
  const kinds = (await env.DB.prepare(`SELECT DISTINCT CASE WHEN substr(kind, 1, 5) = 'left:' THEN 'left' ELSE kind END AS k FROM changes`).all<{ k: string }>()).results.map((r) => r.k);
  for (const k of kinds) expect(CHANGE_KINDS, k).toContain(k);
});
