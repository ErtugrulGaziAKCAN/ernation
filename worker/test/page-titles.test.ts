import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { MAX_TITLE_IDS } from '../src/pages/titles';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';

// Masked batch titles (P5b-R46): POST /api/pages/titles { ids ≤ 50 } → { pages: [{ id, title, icon }] }
// for the pages the web session may see, database rows and pages under rows included (the sidebar
// tree holds neither). A hidden, trashed or unknown id is simply absent: hidden == missing.
// Fixture: M (member) sees database D through its parent page; G (guest) holds only the row grant
// on row A (a person property); SA is a sub-page of A (inherits D's ACL, so G's grant never reaches it).

/** Rows read pinned for 50 visible ids (measured 314: the session check, then about 6 per page; the pk lookup alone is 3, an unknown id 2). */
const TITLES_50_ROWS = 330;
const e = env as unknown as Env;
let owner: Who;
let m: Who;
let g: Who;
let z: Who;
let ts = '';
let tokenM = '';
const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));
const fx = { db: '', a: '', b: '', sa: '', tpl: '' };

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@baslik.test');
  m = await newUser(owner, 'uye@baslik.test', 'member');
  g = await newUser(owner, 'misafir@baslik.test', 'guest');
  z = await newUser(owner, 'yabanci@baslik.test', 'member');
  ts = await createTeamspace(owner, 'Başlık alanı', 'closed');
  tokenM = await mintToken(m);
  const { id: db, schema } = await newDb(owner, 'Görevler', [{ name: 'Sorumlu', type: 'people' }], [[m, 'view']]);
  const sorumlu = pid(schema, 'Sorumlu');
  await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'edit' } }]);
  const [a, b] = await rows(owner, db, [
    { title: 'Verilen satır', values: { [sorumlu]: [g.id] } },
    { title: 'Saklanan satır' },
  ]);
  fx.db = db;
  fx.a = a.id;
  fx.b = b.id;
  fx.sa = await insertPage({ title: 'Satırın alt sayfası', createdBy: owner.id, parent: a.id });
  const tpl = await send('POST', `/api/databases/${db}/templates`, owner, { title: 'Şablon sayfası' });
  expect(tpl.status).toBe(201);
  const made = await json(tpl);
  fx.tpl = (made.page ?? made.template).id;
  await e.DB.prepare(`UPDATE pages SET icon = ?2 WHERE id = ?1`).bind(a.id, '🎯').run();
});

type Answer = { pages: { id: string; title: string; icon: string | null }[] };
const titles = async (who: Who | null, ids: unknown) => {
  const res = await send('POST', '/api/pages/titles', who, { ids });
  return { status: res.status, body: (await res.json()) as Answer & { code?: string } };
};
const byId = (a: Answer) => Object.fromEntries(a.pages.map((p) => [p.id, p.title]));

describe('POST /api/pages/titles', () => {
  it('a member who can open the database gets its rows, a page under a row and the database itself, with icons', async () => {
    const r = await titles(m, [fx.db, fx.a, fx.b, fx.sa]);
    expect(r.status).toBe(200);
    expect(byId(r.body)).toEqual({ [fx.db]: 'Görevler', [fx.a]: 'Verilen satır', [fx.b]: 'Saklanan satır', [fx.sa]: 'Satırın alt sayfası' });
    expect(r.body.pages.find((p) => p.id === fx.a)!.icon).toBe('🎯');
    expect(r.body.pages.find((p) => p.id === fx.b)!.icon).toBeNull();
    expect(Object.keys(r.body.pages[0]!).sort()).toEqual(['icon', 'id', 'title']);
  });

  it('the owner gets everything; a stranger member gets nothing', async () => {
    expect(byId((await titles(owner, [fx.a, fx.sa, fx.db])).body)).toEqual({ [fx.a]: 'Verilen satır', [fx.sa]: 'Satırın alt sayfası', [fx.db]: 'Görevler' });
    expect((await titles(z, [fx.a, fx.sa, fx.db, fx.b])).body).toEqual({ pages: [] });
  });

  it('a guest with only a row grant gets that row and nothing under or around it', async () => {
    expect(byId((await titles(g, [fx.db, fx.a, fx.b, fx.sa])).body)).toEqual({ [fx.a]: 'Verilen satır' });
  });

  it('hidden == missing: a hidden id answers exactly as an unknown one, and neither is named', async () => {
    const unknown = crypto.randomUUID();
    const hidden = await titles(g, [fx.b]);
    const missing = await titles(g, [unknown]);
    expect(hidden).toEqual(missing);
    expect(hidden.body).toEqual({ pages: [] });
    const mixed = await titles(g, [unknown, fx.a, fx.b, fx.sa]);
    expect(mixed.body.pages.map((p) => p.id)).toEqual([fx.a]);
    expect(JSON.stringify(mixed)).not.toContain('Saklanan');
  });

  it('a trashed page is absent', async () => {
    const id = await insertPage({ title: 'Çöpteki', createdBy: owner.id, teamspace: ts });
    expect(byId((await titles(owner, [id])).body)).toEqual({ [id]: 'Çöpteki' });
    await e.DB.prepare('UPDATE pages SET trashed_at = ?2 WHERE id = ?1').bind(id, Date.now()).run();
    expect((await titles(owner, [id])).body).toEqual({ pages: [] });
  });

  it('a database template follows its database for the session; an access token is refused (session only)', async () => {
    expect(byId((await titles(m, [fx.tpl])).body)).toEqual({ [fx.tpl]: 'Şablon sayfası' });
    expect((await titles(z, [fx.tpl])).body).toEqual({ pages: [] });
    const res = await SELFAs(tokenM, [fx.a]);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('account_session_required');
  });

  it('refuses a bad body: no session, a non-list, more than the cap, a non-uuid; an empty list is empty', async () => {
    expect((await titles(null, [fx.a])).status).toBe(401);
    expect((await titles(m, 'x')).status).toBe(400);
    expect((await titles(m, ['nope'])).status).toBe(400);
    expect((await titles(m, Array.from({ length: MAX_TITLE_IDS + 1 }, () => crypto.randomUUID()))).status).toBe(400);
    expect(await titles(m, [])).toEqual({ status: 200, body: { pages: [] } });
    // Duplicates answer once.
    expect((await titles(m, [fx.a, fx.a])).body.pages).toHaveLength(1);
  });

  it('cost: a few rows per id (the lookup alone is 3) plus a constant, in one D1 call after the session check', async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_TITLE_IDS; i++) ids.push(await insertPage({ title: `Sayfa ${i}`, createdBy: owner.id, teamspace: ts }));
    const counting = countingDb(e.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/pages/titles`, { method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ids }) }),
      { ...e, DB: counting.db } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Answer).pages).toHaveLength(MAX_TITLE_IDS);
    expect(counting.calls()).toBe(2);
    console.log(`[measure] titles of ${MAX_TITLE_IDS} ids (all visible, the worst case): ${counting.rowsRead()} rows read in ${counting.calls()} D1 calls`);
    expect(counting.rowsRead()).toBeLessThanOrEqual(TITLES_50_ROWS);
  });
});

function SELFAs(token: string, ids: string[]) {
  return worker.fetch(new Request(`${ORIGIN}/api/pages/titles`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ids }) }), e as never, createExecutionContext());
}
