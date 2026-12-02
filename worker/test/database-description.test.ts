import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AuthUser } from '../src/auth/session';
import { databaseStatements } from '../src/databases/routes';
import type { Env } from '../src/env';
import { dbHelpers, json, refusal } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, mintToken, newUser, send, type Who } from './helpers';
import { ok as mcpOk, refused as mcpRefused } from './mcp-helpers';

// A database's description (P7-R78; Notion's rich-text description under the title): stored in
// `databases.description` as rich text with a rich_text value's limits, written with the database
// (POST /api/databases) and its page (PATCH /api/pages/:id, edit access, unlocked), read with the
// database (GET /api/databases/:id, MCP fetch). A page mention the reader cannot see reads as an
// id-less, label-less mention: neither its id nor its title leaves D1.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@aciklama.test');
  ali = await newUser(owner, 'ali@aciklama.test', 'member');
  bea = await newUser(owner, 'bea@aciklama.test', 'member');
  can = await newUser(owner, 'can@aciklama.test', 'member');
  ts = await createTeamspace(owner, 'Açıklama alanı', 'closed');
});

const { newDb, pageFor } = dbHelpers(() => ({ owner, teamspace: ts }));
const text = (t: string, styles: Record<string, unknown> = {}) => ({ type: 'text', text: t, styles });
const pageMention = (id: string, label: string) => ({ type: 'mention', props: { kind: 'page', id, date: '', label }, content: undefined });
const read = async (who: Who, db: string) => {
  const res = await send('GET', `/api/databases/${db}`, who);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json(res)).database as { description: unknown[] | null; [k: string]: unknown };
};
const stored = async (db: string) => {
  const v = await e.DB.prepare('SELECT description FROM databases WHERE page_id = ?').bind(db).first<string | null>('description');
  return v === null ? null : JSON.parse(v);
};
const describe_ = (who: Who, db: string, description: unknown) => send('PATCH', `/api/pages/${db}`, who, { description });

describe('database description', () => {
  it('POST /api/databases takes a description; GET /api/databases/:id returns it; none reads null', async () => {
    const desc = [text('Numaralı GDD mekaniklerinin '), text('uygulama durumu', { bold: true }), text('.')];
    const res = await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: await pageFor([[ali, 'full']]) }, title: 'Mekanikler', description: desc });
    expect(res.status, await res.clone().text()).toBe(201);
    const id = (await json(res)).page.id as string;
    expect(await stored(id)).toEqual(desc);
    expect((await read(ali, id)).description).toEqual(desc);
    const { id: plain } = await newDb(ali, 'Açıklamasız');
    expect((await read(ali, plain)).description).toBeNull();
    expect(await stored(plain)).toBeNull();
    // Not rich text, or longer than a rich_text value → refused, nothing made.
    const parent = await pageFor([[ali, 'full']]);
    for (const bad of ['düz metin', [{ type: 'image' }], [text('a'.repeat(20_001))]]) {
      expect(await refusal(await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: parent }, title: 'X', description: bad })), JSON.stringify(bad).slice(0, 40))
        .toEqual({ status: 400, code: 'invalid_request' });
    }
  });

  it('PATCH /api/pages/:id sets, replaces and clears it with edit access; logs the change and moves edited_at', async () => {
    const { id: db } = await newDb(ali, 'Ekranlar', [], [[bea, 'edit'], [can, 'view']]);
    const before = await e.DB.prepare('SELECT edited_at FROM pages WHERE id = ?').bind(db).first<number>('edited_at');
    const changes = async () => (await e.DB.prepare(`SELECT COUNT(*) AS n FROM changes WHERE page_id = ?`).bind(db).first<number>('n'))!;
    const logged = await changes();
    const res = await describe_(bea, db, [text('Oyunun ekranları')]);
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await read(can, db)).description).toEqual([text('Oyunun ekranları')]);
    expect(await changes()).toBe(logged + 1);
    expect(await e.DB.prepare('SELECT edited_at FROM pages WHERE id = ?').bind(db).first<number>('edited_at')).toBeGreaterThanOrEqual(before!);
    // With another field in the same call.
    expect((await send('PATCH', `/api/pages/${db}`, ali, { title: 'Ekranlar 2', description: [text('Yeni')] })).status).toBe(200);
    expect((await read(ali, db)).description).toEqual([text('Yeni')]);
    // Empty runs and null clear it.
    expect((await describe_(ali, db, [text('')])).status).toBe(200);
    expect(await stored(db)).toBeNull();
    expect((await describe_(ali, db, [text('Geri')])).status).toBe(200);
    expect((await describe_(ali, db, null)).status).toBe(200);
    expect((await read(ali, db)).description).toBeNull();
  });

  it('refusals: a viewer → 403, a hidden database → 404, locked → 409, bad shape → 400, a plain page → 400 not_a_database', async () => {
    const { id: db } = await newDb(ali, 'Korunan', [], [[can, 'view']]);
    expect(await refusal(await describe_(can, db, [text('x')]))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await describe_(bea, db, [text('x')]))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await describe_(ali, db, 'düz metin'))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await describe_(ali, db, [text('a'.repeat(20_001))]))).toEqual({ status: 400, code: 'invalid_request' });
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: true })).status).toBe(200);
    expect(await refusal(await describe_(ali, db, [text('x')]))).toEqual({ status: 409, code: 'page_locked' });
    expect(await stored(db)).toBeNull();
    const page = await pageFor([[ali, 'full']]);
    expect(await refusal(await describe_(ali, page, [text('x')]))).toEqual({ status: 400, code: 'not_a_database' });
  });

  it('a mentioned page the reader cannot see reads as an id-less, label-less mention (GET and MCP fetch); the writer’s stored value is kept', async () => {
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const open = await pageFor([[ali, 'full'], [bea, 'view']], 'Kurallar');
    const { id: db } = await newDb(ali, 'Koordinasyon', [], [[bea, 'view']]);
    const desc = [text('Kurallar: '), pageMention(open, 'Kurallar'), text(' ve '), pageMention(secret, 'Gizli plan')];
    expect((await describe_(ali, db, desc)).status).toBe(200);
    expect(await stored(db)).toEqual(desc);
    const masked = pageMention('', '');
    const res = await send('GET', `/api/databases/${db}`, bea);
    const body = await res.text();
    expect(body).not.toContain(secret);
    expect(body).not.toContain('Gizli plan');
    expect((JSON.parse(body) as { database: { description: unknown } }).database.description).toEqual([text('Kurallar: '), pageMention(open, 'Kurallar'), text(' ve '), masked]);
    // The writer sees both.
    expect((await read(ali, db)).description).toEqual(desc);
    // MCP fetch gives it as markdown, masked the same way.
    const token = await mintToken(bea);
    const f = await mcpOk(token, 'fetch', { id: db });
    expect(f.description).toBe(`Kurallar: <mention-page id="${open}">Kurallar</mention-page> ve <mention-page>Erişilemeyen sayfa</mention-page>`);
    expect(JSON.stringify(f)).not.toContain(secret);
    // A database without one has none in fetch.
    const { id: plain } = await newDb(ali, 'Boş', [], [[bea, 'view']]);
    expect((await mcpOk(token, 'fetch', { id: plain })).description).toBeUndefined();
  });

  it('MCP: a masked description written back keeps its hidden mention; a dropped or forged placeholder, or a new hidden mention, is refused', async () => {
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const { id: db } = await newDb(ali, 'Ortak', [], [[bea, 'edit']]);
    expect((await describe_(ali, db, [text('Bkz. '), pageMention(secret, 'Gizli plan')])).status).toBe(200);
    const token = await mintToken(bea);
    const read = (await mcpOk(token, 'fetch', { id: db })).description as string;
    expect(read).toBe('Bkz. <mention-page>Erişilemeyen sayfa</mention-page>');
    const out = await mcpOk(token, 'update-database', { id: db, description: `Bakınız: ${read.slice(5)}`, changes: [] });
    expect(out.description).toBe('Bakınız: <mention-page>Erişilemeyen sayfa</mention-page>');
    expect(await stored(db)).toEqual([text('Bakınız: '), pageMention(secret, 'Gizli plan')]);
    for (const bad of ['Bakınız: yok', 'Bakınız: <mention-page>Başka</mention-page>', `<mention-page id="${secret}">Gizli plan</mention-page>`]) {
      expect(await mcpRefused(token, 'update-database', { id: db, description: bad, changes: [] }), bad).toBe('hidden_reference_changed');
    }
    expect(await stored(db)).toEqual([text('Bakınız: '), pageMention(secret, 'Gizli plan')]);
    // A new database's description may name only pages the agent sees.
    expect(await mcpRefused(token, 'create-database', { parent: { type: 'page', id: await pageFor([[bea, 'full']]) }, title: 'Yeni', description: `<mention-page id="${secret}">x</mention-page>` }))
      .toBe('hidden_reference_changed');
  });

  it('MCP create-database and update-database take it as markdown', async () => {
    const token = await mintToken(ali);
    const parent = await pageFor([[ali, 'full']]);
    const made = await mcpOk(token, 'create-database', { parent: { type: 'page', id: parent }, title: 'Hatalar', description: 'Açık **hatalar**' });
    expect(made.description).toBe('Açık **hatalar**');
    expect(await stored(made.page.id)).toEqual([text('Açık '), text('hatalar', { bold: true })]);
    const changed = await mcpOk(token, 'update-database', { id: made.page.id, description: 'Kapalı', changes: [] });
    expect(changed.description).toBe('Kapalı');
    const cleared = await mcpOk(token, 'update-database', { id: made.page.id, description: '', changes: [] });
    expect(cleared.description).toBeUndefined();
    expect(await stored(made.page.id)).toBeNull();
  });

  it('a database copy keeps its description', async () => {
    const { id: db } = await newDb(ali, 'Kopyalanan');
    expect((await describe_(ali, db, [text('Aslı')])).status).toBe(200);
    const res = await send('POST', `/api/databases/${db}/duplicate`, ali, {});
    expect(res.status, await res.clone().text()).toBe(201);
    const copy = (await json(res)).page.id as string;
    expect(await stored(copy)).toEqual([text('Aslı')]);
  });

  it('D1 cost: the description rides in the database read; masking reads a few rows per mentioned page (spec §12)', async () => {
    const pages = await Promise.all(Array.from({ length: 5 }, (_, i) => pageFor([[ali, 'full']], `Sayfa ${i}`)));
    const { id: db } = await newDb(ali, 'Ölçülen');
    const me = { id: ali.id, role: ali.role } as unknown as AuthUser;
    const measure = async () => {
      const counting = countingDb(e.DB);
      await databaseStatements(counting.db, me, db)[0]!.all();
      return counting.rowsRead();
    };
    const none = await measure();
    expect((await describe_(ali, db, pages.flatMap((p) => [pageMention(p, 'S'), text(' ')]))).status).toBe(200);
    const five = await measure();
    console.log(`database read: ${none} rows without a description, ${five} with 5 page mentions`);
    expect(five - none).toBeLessThanOrEqual(5 * 8);
  });
});
