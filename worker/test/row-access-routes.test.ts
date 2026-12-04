import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { EDITOR_SCHEMA_VERSION } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { checkRoomAccessMany } from '../src/rooms/access';
import worker from '../src/index';
import type { Env } from '../src/env';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { attach } from './room-client';
import { bootstrapOwner, countingDb, createTeamspace, mintToken, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';

// Every Worker route that resolves a page sees a row grant (Plan 5b Task 3): the one rule lives in
// `acl/acl.ts` and the Worker's SQL asks it (guarded by shared/test/visibility-sites.test.ts).
// Fixture: M has `view` on the database D and `edit` on row A through Sorumlu; G (a guest with no ACL
// at all) holds `edit` on A only; B is listed for X alone.

const e = env as unknown as Env;
let owner: Who;
let m: Who;
let g: Who;
let x: Who;
let ts = '';
let since0 = 0;

const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));
let made = 0;
/** Each database needs its own unique-id prefix (GOREVA, GOREVB, …). */
const props = () => [
  { name: 'Kod', type: 'unique_id', config: { prefix: `GOREV${String.fromCharCode(65 + made++)}` } },
  { name: 'Sorumlu', type: 'people' },
];
const top = async () => Number(await e.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first('value'));
const status = async (who: Who, path: string) => (await send('GET', path, who)).status;
const notFound = { error: 'Sayfa bulunamadı.', code: 'page_not_found' };

type Fx = { db: string; parent: string; sorumlu: string; a: string; b: string; unique: string };
let fx: Fx;

/** The database "Görevler" under a page where M has `view`; rows A (M and G) and B (X). */
async function fixture(level: 'edit' | 'full' = 'edit', extra: [Who, 'view' | 'edit'][] = []): Promise<Fx> {
  const { id: db, schema, parent } = await newDb(owner, 'Görevler', props(), [[m, 'view'], ...extra]);
  const sorumlu = pid(schema, 'Sorumlu');
  await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: level } }]);
  const [a, b] = await rows(owner, db, [{ title: 'A satırı', values: { [sorumlu]: [m.id, g.id] } }, { title: 'B satırı', values: { [sorumlu]: [x.id] } }]);
  return { db, parent, sorumlu, a: a.id, b: b.id, unique: a.unique_id };
}

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@satirrota.test');
  m = await newUser(owner, 'uye@satirrota.test', 'member');
  g = await newUser(owner, 'misafir@satirrota.test', 'guest');
  x = await newUser(owner, 'diger@satirrota.test', 'member');
  ts = await createTeamspace(owner, 'Satır rotaları', 'closed');
  since0 = await top();
  fx = await fixture();
});

async function upload(who: Who | { token: string }, page: string, name = 'rapor.bin') {
  const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
  if ('cookie' in who) headers.cookie = who.cookie;
  else headers.authorization = `Bearer ${who.token}`;
  return SELF.fetch(`${ORIGIN}/api/files?page=${page}&name=${name}`, { method: 'POST', headers, body: new Uint8Array([1, 2, 3, 4]) });
}
const download = (who: Who | { token: string }, url: string) =>
  SELF.fetch(ORIGIN + url, { headers: 'cookie' in who ? { cookie: who.cookie } : { authorization: `Bearer ${who.token}` } });
const credential = async (who: Who) => ({ kind: 'session' as const, hash: await sha256Hex(/^ern_session=(.*)$/.exec(who.cookie)![1]!) });

async function roomUpgrade(who: Who, page: string) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`${ORIGIN}/api/rooms/${page}?schema=${EDITOR_SCHEMA_VERSION}`, { headers: { upgrade: 'websocket', cookie: who.cookie } }), e as never, ctx);
  await waitOnExecutionContext(ctx);
  if (res.webSocket) attach(res.webSocket).close();
  return res.status;
}

describe('a row grant through every Worker route that resolves a page (Plan 5b Task 3)', () => {
  it('G reaches A, and B is a 404 that names neither B nor D', async () => {
    const t = fx;
    // The room upgrade, and the write right it carries.
    expect(await roomUpgrade(g, t.a)).toBe(101);
    expect(await checkRoomAccessMany(e.DB, t.a, [await credential(g)])).toEqual([{ level: 'edit', trashed: false, template: false }]);
    // The address GOREV-n (resolve), a file of A (cookie and token), A's history list, a title patch.
    expect(await json(await send('GET', `/api/resolve/${t.unique}`, g))).toEqual({ id: t.a });
    const file = (await json(await upload(g, t.a))).file as { url: string };
    expect((await download(g, file.url)).status).toBe(200);
    const token = await mintToken(g);
    expect((await download({ token }, file.url)).status).toBe(200);
    expect((await upload({ token }, t.a, 'ikinci.bin')).status).toBe(201);
    expect(await status(g, `/api/pages/${t.a}/history`)).toBe(200);
    const patched = await send('PATCH', `/api/pages/${t.a}`, g, { title: 'A satırı (düzenlendi)' });
    expect(patched.status).toBe(200);

    // B: the same calls are 404 with the missing-page body.
    const bad: Response[] = [
      await send('GET', `/api/resolve/${t.unique.replace(/-\d+$/, '')}-${Number(t.unique.split('-')[1]) + 1}`, g),
      await send('GET', `/api/pages/${t.b}`, g),
      await send('GET', `/api/pages/${t.b}/history`, g),
      await send('PATCH', `/api/pages/${t.b}`, g, { title: 'Y' }),
    ];
    for (const res of bad) {
      expect(res.status).toBe(404);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual(notFound);
      expect(text).not.toContain(t.b);
      expect(text).not.toContain(t.db);
    }
    expect((await upload(g, t.b)).status).toBe(404);
    expect(await roomUpgrade(g, t.b)).toBe(404);
    expect(await checkRoomAccessMany(e.DB, t.b, [await credential(g)])).toEqual([{ level: 'none', trashed: false, template: false }]);
  });

  it('revocation is immediate on every route', async () => {
    const t = await fixture();
    const file = (await json(await upload(g, t.a))).file as { url: string };
    expect(await status(g, `/api/pages/${t.a}`)).toBe(200);
    const live = await roomUpgrade(g, t.a);
    expect(live).toBe(101);
    // One write takes G off Sorumlu.
    expect((await send('PATCH', `/api/pages/${t.a}/properties`, owner, { values: { [t.sorumlu]: [m.id] } })).status).toBe(200);
    expect(await status(g, `/api/pages/${t.a}`)).toBe(404);
    expect(await status(g, `/api/resolve/${t.unique}`)).toBe(404);
    expect(await status(g, `/api/pages/${t.a}/history`)).toBe(404);
    expect((await download(g, file.url)).status).toBe(404);
    expect((await upload(g, t.a)).status).toBe(404);
    expect((await send('PATCH', `/api/pages/${t.a}`, g, { title: 'Z' })).status).toBe(404);
    expect(await roomUpgrade(g, t.a)).toBe(404);
    expect(await checkRoomAccessMany(e.DB, t.a, [await credential(g)])).toEqual([{ level: 'none', trashed: false, template: false }]);
    // M keeps its grant: the write only removed G.
    expect(await checkRoomAccessMany(e.DB, t.a, [await credential(m)])).toEqual([{ level: 'edit', trashed: false, template: false }]);
  });

  it('moved out of the database, the row is 404 for G', async () => {
    const t = await fixture();
    expect(await status(g, `/api/pages/${t.a}`)).toBe(200);
    const away = await pageFor([[owner, 'full']], 'Taşınan yer');
    const res = await send('POST', `/api/pages/${t.a}/move`, owner, { parent: { kind: 'page', id: away } });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await status(g, `/api/pages/${t.a}`)).toBe(404);
  });

  it('the change log shows the granted row only, with no database', async () => {
    const t = fx;
    type Entry = { seq: number; page_id: string; kind: string; ds?: string; db?: boolean };
    const poll = async (who: Who, query: string) => {
      const res = await send('GET', `/api/changes?${query}`, who);
      expect(res.status).toBe(200);
      const text = await res.text();
      return { text, changes: (JSON.parse(text) as { changes: Entry[] }).changes };
    };
    for (const query of [`since=${since0}&rows=1`, `since=${since0}`]) {
      const got = await poll(g, query);
      const ids = got.changes.map((c) => c.page_id);
      expect(ids.length, query).toBeGreaterThan(0);
      expect(new Set(ids), query).toEqual(new Set([t.a]));
      for (const c of got.changes) expect(c.ds, query).toBeUndefined();
      expect(got.text).not.toContain(t.b);
      expect(got.text).not.toContain(t.db);
    }
    // Hidden entries are missing, not blanked: M sees B and D through the ACL, G does not.
    const mine = await poll(m, `since=${since0}&rows=1`);
    expect(mine.changes.map((c) => c.page_id)).toEqual(expect.arrayContaining([t.a, t.b]));
    // An idle poll still reads the two meta rows (5 in all).
    const counting = countingDb(e.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(new Request(`${ORIGIN}/api/changes?since=${await top()}`, { headers: { cookie: g.cookie } }), { ...e, DB: counting.db } as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { changes: unknown[] }).changes).toEqual([]);
    expect(counting.rowsRead()).toBeLessThanOrEqual(5);
  });

  it('a guest lists the people on a row they hold', async () => {
    const ids = async (who: Who) => ((await json(await send('GET', '/api/users', who))).users as { id: string }[]).map((u) => u.id);
    const seen = await ids(g);
    expect(seen).toContain(g.id);
    expect(seen).toContain(m.id);
    expect(seen).not.toContain(x.id);
    expect(seen).not.toContain(owner.id);
  });

  it('the owner\'s guest list names the granted rows the caller sees, with the grant level', async () => {
    const t = fx;
    const list = (await json(await send('GET', '/api/users/manage', owner))).users as { id: string; pages: { id: string; title: string; level: string }[] }[];
    const guest = list.find((u) => u.id === g.id)!;
    expect(guest.pages).toEqual([expect.objectContaining({ id: t.a, level: 'edit' })]);
    // A caller who cannot see the row sees no such page: a membership admin outside D's ACL and the row.
    const hidden = await newDb(owner, 'Gizli görevler', props(), []);
    const sorumlu = pid(hidden.schema, 'Sorumlu');
    await ops(owner, hidden.id, [{ op: 'update', id: sorumlu, config: { row_access: 'view' } }]);
    const [h] = await rows(owner, hidden.id, [{ title: 'Gizli satır', values: { [sorumlu]: [g.id] } }]);
    const ma = await newUser(owner, 'yonetici@satirrota.test', 'membership_admin');
    const bySee = async (who: Who) => ((await json(await send('GET', '/api/users/manage', who))).users as typeof list).find((u) => u.id === g.id)!.pages.map((p) => p.id);
    expect(await bySee(owner)).toEqual(expect.arrayContaining([t.a, h.id]));
    expect(await bySee(ma)).not.toContain(h.id);
    expect(await bySee(ma)).not.toContain(t.a);
  });

  it('a full grant cannot invite, and the invite list shows a granted row\'s title only to who sees it', async () => {
    const ma = await newUser(owner, 'yonetici2@satirrota.test', 'membership_admin');
    // The database sits under a page the admin has no ACL on; the row grants them `full`.
    const parent = await pageFor([[owner, 'full']], 'Kapalı üst');
    const { id: db, schema } = await newDb(owner, 'Kapalı görevler', props(), [], { parent });
    const sorumlu = pid(schema, 'Sorumlu');
    await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'full' } }]);
    const [a, b] = await rows(owner, db, [{ title: 'Verilen', values: { [sorumlu]: [ma.id] } }, { title: 'Verilmeyen' }]);
    expect((await send('POST', '/auth/invite', owner, { email: 'konuk-a@satirrota.test', role: 'guest', page_id: a.id, level: 'view' })).status).toBe(200);
    expect((await send('POST', '/auth/invite', owner, { email: 'konuk-b@satirrota.test', role: 'guest', page_id: b.id, level: 'view' })).status).toBe(200);
    expect(await status(ma, `/api/pages/${a.id}`)).toBe(200);
    // The list: the title of the row they see, nothing of the other.
    const list = (await json(await send('GET', '/api/invites', ma))).invites as { email: string; page_id: string | null; page_title: string | null }[];
    expect(list.find((i) => i.email === 'konuk-a@satirrota.test')).toMatchObject({ page_id: a.id, page_title: 'Verilen' });
    expect(list.find((i) => i.email === 'konuk-b@satirrota.test')).toMatchObject({ page_id: null, page_title: null });
    // `full` through the grant is no right to invite (hasFullSql is ACL-only).
    const refused = await send('POST', '/auth/invite', ma, { email: 'konuk-c@satirrota.test', role: 'guest', page_id: a.id, level: 'view' });
    expect(refused.status).toBe(403);
    expect((await send('PUT', `/api/pages/${a.id}/share`, ma, { principal: `u:${x.id}`, level: 'view' })).status).toBe(403);
  });
});
