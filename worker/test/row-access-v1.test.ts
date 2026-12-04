import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { dbHelpers, json, ops, pid, rows } from './db-helpers';
import { bootstrapOwner, createTeamspace, mintToken, newUser, ORIGIN, send, type Who } from './helpers';

// Row grants through /v1 (Plan 5b Task 7, R12/F7, R28/F23): a token acts with its user's row grants,
// the blocks routes included. Fixture: G (a guest with no ACL at all) holds `edit` on row A through
// Sorumlu, `view` on row V of another database; B is listed for X alone.

const e = env as unknown as Env;
let owner: Who;
let g: Who;
let x: Who;
let ts = '';
let gToken = '';
let ownerToken = '';

const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));
let made = 0;
const props = () => [
  { name: 'Kod', type: 'unique_id', config: { prefix: `V1G${String.fromCharCode(65 + made++)}` } },
  { name: 'Sorumlu', type: 'people' },
];

function v1(method: string, path: string, token: string, body?: unknown) {
  return SELF.fetch(ORIGIN + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
async function code(res: Response): Promise<{ status: number; code: string | null }> {
  const t = await res.clone().text();
  let c: string | null = null;
  try {
    c = (JSON.parse(t) as { ernation_code?: string; code?: string }).ernation_code ?? (JSON.parse(t) as { code?: string }).code ?? null;
  } catch {
    // not JSON
  }
  return { status: res.status, code: c };
}
const para = (text: string) => ({ type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: text } }] } });

type Fx = { db: string; sorumlu: string; a: string; b: string; v: string; db2: string; e: string; title: string };
let fx: Fx;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@v1satir.test');
  g = await newUser(owner, 'misafir@v1satir.test', 'guest');
  x = await newUser(owner, 'diger@v1satir.test', 'member');
  ts = await createTeamspace(owner, 'v1 satır', 'closed');
  gToken = await mintToken(g);
  ownerToken = await mintToken(owner);
  const { id: db, schema } = await newDb(owner, 'Görevler', props());
  const sorumlu = pid(schema, 'Sorumlu');
  await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'edit' } }]);
  const [a, b] = await rows(owner, db, [{ title: 'A satırı', values: { [sorumlu]: [g.id] } }, { title: 'B satırı', values: { [sorumlu]: [x.id] } }]);
  // A second database whose grant is `view`.
  const { id: dbv, schema: sv } = await newDb(owner, 'Salt okunur', props());
  const sorv = pid(sv, 'Sorumlu');
  await ops(owner, dbv, [{ op: 'update', id: sorv, config: { row_access: 'view' } }]);
  const [v] = await rows(owner, dbv, [{ title: 'V satırı', values: { [sorv]: [g.id] } }]);
  // E: a row of a third database (grant: view to G) that relates to A and B.
  const { id: db2, schema: s2 } = await newDb(owner, 'İlişkili', props());
  const sor2 = pid(s2, 'Sorumlu');
  const withRel = await ops(owner, db2, [
    { op: 'update', id: sor2, config: { row_access: 'view' } },
    { op: 'add', property: { name: 'Görev', type: 'relation', config: { target: db } } },
  ]);
  const rel = pid(withRel, 'Görev');
  const [ee] = await rows(owner, db2, [{ title: 'E satırı', values: { [sor2]: [g.id], [rel]: [a.id, b.id] } }]);
  fx = { db, sorumlu, a: a.id, b: b.id, v: v.id, db2, e: ee.id, title: 'A satırı' };
  await pageFor([]); // keeps helpers used
});

describe('row grants through /v1 (Plan 5b Task 7)', () => {
  it('a grant-only token reads and, with edit, appends A\'s blocks; B\'s blocks are block_not_found', async () => {
    const read = await v1('GET', `/v1/blocks/${fx.a}/children`, gToken);
    expect(read.status, await read.clone().text()).toBe(200);
    const patch = await v1('PATCH', `/v1/blocks/${fx.a}/children`, gToken, { children: [para('Misafir notu')] });
    expect(patch.status, await patch.clone().text()).toBe(200);
    const after = JSON.stringify(await (await v1('GET', `/v1/blocks/${fx.a}/children`, gToken)).json());
    expect(after).toContain('Misafir notu');
    // A view grant reads and cannot append.
    expect((await v1('GET', `/v1/blocks/${fx.v}/children`, gToken)).status).toBe(200);
    expect(await code(await v1('PATCH', `/v1/blocks/${fx.v}/children`, gToken, { children: [para('x')] }))).toMatchObject({ status: 403 });
    // B: the same calls answer as for a missing block, naming neither B nor D.
    const missing = crypto.randomUUID();
    for (const [method, suffix, body] of [['GET', '/children', undefined], ['PATCH', '/children', { children: [para('x')] }], ['GET', '', undefined]] as const) {
      const none = await v1(method, `/v1/blocks/${missing}${suffix}`, gToken, body);
      const hidden = await v1(method, `/v1/blocks/${fx.b}${suffix}`, gToken, body);
      expect(hidden.status).toBe(404);
      expect(await code(hidden.clone())).toEqual(await code(none));
      expect(await code(hidden.clone())).toEqual({ status: 404, code: 'block_not_found' });
      const text = await hidden.text();
      expect(text).not.toContain(fx.b);
      expect(text).not.toContain(fx.db);
    }
  });

  it('a token acts with its user\'s row grants', async () => {
    const page = await v1('GET', `/v1/pages/${fx.a}`, gToken);
    const body = (await json(page)) as { properties: Record<string, unknown>; parent: unknown };
    expect(page.status).toBe(200);
    expect(Object.keys(body.properties).length).toBeGreaterThan(0);
    // A's database is not visible to G: the inaccessible-database parent shape, no title.
    expect(body.parent).toEqual({ type: 'workspace', workspace: true });
    const missing = crypto.randomUUID();
    for (const [method, path, payload] of [
      ['GET', '/v1/pages/ID', undefined],
      ['GET', '/v1/databases/ID', undefined],
      ['POST', '/v1/data_sources/ID/query', {}],
    ] as const) {
      const none = await v1(method, path.replace('ID', missing), gToken, payload);
      for (const id of [fx.b, fx.db]) {
        const res = await v1(method, path.replace('ID', id), gToken, payload);
        expect(res.status, `${method} ${path} ${id}`).toBe(404);
        expect(await code(res.clone())).toEqual(await code(none));
        expect(await res.text()).not.toContain(id);
      }
    }
  });

  it('relations and people through /v1 mask as the DO does', async () => {
    const res = await v1('GET', `/v1/pages/${fx.e}`, gToken);
    expect(res.status, await res.clone().text()).toBe(200);
    const text = await res.text();
    const relation = (JSON.parse(text) as { properties: Record<string, { relation?: { id: string }[] }> }).properties['Görev']!.relation!;
    expect(relation).toEqual([{ id: fx.a }]);
    expect(text).not.toContain(fx.b);
  });

  it('/v1 does not expose row_access', async () => {
    const ds = (await json(await v1('GET', `/v1/data_sources/${fx.db}`, ownerToken))) as { properties: Record<string, { type: string; people?: unknown }> };
    expect(ds.properties['Sorumlu']!.people).toEqual({});
    const renamed = await v1('PATCH', `/v1/data_sources/${fx.db}`, ownerToken, { properties: { Sorumlu: { name: 'Sorumlu kişi' } } });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    const schema = (await json(await send('GET', `/api/databases/${fx.db}`, owner))) as { database: { schema: { properties: { id: string; config: { row_access?: string } }[] } } };
    expect(schema.database.schema.properties.find((p) => p.id === fx.sorumlu)!.config.row_access).toBe('edit');
    await v1('PATCH', `/v1/data_sources/${fx.db}`, ownerToken, { properties: { 'Sorumlu kişi': { name: 'Sorumlu' } } });
  });

  it('a template row listing a guest stays 404 on /api, /v1 and MCP', async () => {
    const made = await send('POST', `/api/databases/${fx.db}/templates`, owner, { title: 'Şablon satırı' });
    expect(made.status, await made.clone().text()).toBe(201);
    const t = ((await json(made)) as { template: { id: string } }).template.id;
    expect((await send('PATCH', `/api/pages/${t}/properties`, owner, { values: { [fx.sorumlu]: [g.id] } })).status).toBe(200);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM row_access WHERE page_id = ?1').bind(t).first('n')).toBe(0);
    const missing = crypto.randomUUID();
    expect(await code(await v1('GET', `/v1/pages/${t}`, gToken))).toEqual(await code(await v1('GET', `/v1/pages/${missing}`, gToken)));
    expect((await v1('GET', `/v1/pages/${t}`, gToken)).status).toBe(404);
    expect((await send('GET', `/api/pages/${t}`, g)).status).toBe(404);
    expect((await send('GET', `/api/pages/${missing}`, g)).status).toBe(404);
    const { call } = await import('./mcp-helpers');
    const a = await call(gToken, 'fetch', { id: t });
    const b = await call(gToken, 'fetch', { id: missing });
    expect(a.isError).toBe(true);
    expect(a.data?.error?.code).toBe(b.data?.error?.code);
  });
});
