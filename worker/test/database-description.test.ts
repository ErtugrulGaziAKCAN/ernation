import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AuthUser } from '../src/auth/session';
import { databaseBody } from '../src/databases/routes';
import type { Env } from '../src/env';
import type { Workspace } from '../src/databases/workspace-do';
import type { DbResult } from '../src/databases/result';

const unwrapDb = (r: DbResult<string>) => {
  if (!r.ok) throw new Error(`${r.status} ${r.code}`);
  return r.value;
};
import { connectLive, dbHelpers, json, refusal } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { ok as mcpOk, refused as mcpRefused } from './mcp-helpers';

// A database's description (P7-R78; Notion's rich-text description under the title): stored in
// `databases.description` as rich text with a rich_text value's limits. Written with the database
// (POST /api/databases) and through PATCH /api/databases/:id/description, which the Workspace DO
// merges against the stored value under its lock (P7-R92 F3); read with the database (GET
// /api/databases/:id, MCP fetch, /v1), masked as rich_text cells are for the same caller (F5): a
// page the reader cannot see (hidden, in the trash, missing; template content for a token) reads
// as an id-less page mention, which a write puts back. A change moves schema_version and is sent
// live (F6).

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
/** A reference the reader cannot see, as every read gives it (maskAgentInline). */
const masked = pageMention('', 'Erişilemeyen sayfa');
const read = async (who: Who, db: string) => {
  const res = await send('GET', `/api/databases/${db}`, who);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json(res)).database as { description: unknown[] | null; schema_version: number; [k: string]: unknown };
};
const stored = async (db: string) => {
  const v = await e.DB.prepare('SELECT description FROM databases WHERE page_id = ?').bind(db).first<string | null>('description');
  return v === null ? null : JSON.parse(v);
};
const describe_ = (who: Who, db: string, description: unknown, extra: Record<string, unknown> = {}) =>
  send('PATCH', `/api/databases/${db}/description`, who, { description, ...extra });
const describeOk = async (who: Who, db: string, description: unknown, extra: Record<string, unknown> = {}) => {
  const res = await describe_(who, db, description, extra);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json(res)) as { description: unknown[] | null; schema_version: number };
};
/** A raw body of `bytes` bytes at PATCH /api/databases/:id/description (the size limit). */
const rawPatch = (who: Who, db: string, body: string) =>
  SELF.fetch(`${ORIGIN}/api/databases/${db}/description`, { method: 'PATCH', headers: { cookie: who.cookie, origin: ORIGIN, 'content-type': 'application/json' }, body });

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
    // Not rich text, longer than a rich_text value, or naming a page the writer cannot see → refused, nothing made.
    const parent = await pageFor([[ali, 'full']]);
    const hidden = await insertPage({ title: 'Sahibin', createdBy: owner.id, privateOf: owner.id });
    for (const [bad, status, code] of [
      ['düz metin', 400, 'invalid_request'],
      [[{ type: 'image' }], 400, 'invalid_request'],
      [[text('a'.repeat(20_001))], 400, 'invalid_request'],
      [[pageMention(hidden, 'Sahibin')], 409, 'hidden_reference_changed'],
      [[masked], 409, 'hidden_reference_changed'],
    ] as const) {
      const r = await refusal(await send('POST', '/api/databases', ali, { parent: { kind: 'page', id: parent }, title: 'X', description: bad }));
      expect(r.status, JSON.stringify(bad).slice(0, 60)).toBe(status);
      expect(r.code).toBe(code);
    }
  });

  it('PATCH /api/databases/:id/description sets, replaces and clears it with edit access; logs the change, moves edited_at and schema_version', async () => {
    const { id: db } = await newDb(ali, 'Ekranlar', [], [[bea, 'edit'], [can, 'view']]);
    const before = await read(ali, db);
    const changes = async () => (await e.DB.prepare(`SELECT COUNT(*) AS n FROM changes WHERE page_id = ?`).bind(db).first<number>('n'))!;
    const logged = await changes();
    const out = await describeOk(bea, db, [text('Oyunun ekranları')]);
    expect(out).toEqual({ description: [text('Oyunun ekranları')], schema_version: before.schema_version + 1 });
    expect((await read(can, db)).description).toEqual([text('Oyunun ekranları')]);
    expect(await changes()).toBe(logged + 1);
    // The same value again writes nothing.
    expect((await describeOk(bea, db, [text('Oyunun ekranları')])).schema_version).toBe(before.schema_version + 1);
    expect(await changes()).toBe(logged + 1);
    // Empty runs and null clear it.
    await describeOk(ali, db, [text('')]);
    expect(await stored(db)).toBeNull();
    await describeOk(ali, db, [text('Geri')]);
    await describeOk(ali, db, null);
    expect((await read(ali, db)).description).toBeNull();
  });

  it('refusals: a viewer → 403, a hidden database → 404, locked → 409, bad shape → 400, a plain page → 400 not_a_database', async () => {
    const { id: db } = await newDb(ali, 'Korunan', [], [[can, 'view']]);
    expect(await refusal(await describe_(can, db, [text('x')]))).toEqual({ status: 403, code: 'forbidden' });
    expect(await refusal(await describe_(bea, db, [text('x')]))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await describe_(ali, db, 'düz metin'))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await describe_(ali, db, [text('a'.repeat(20_001))]))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await describe_(ali, db, [text('x')], { if_schema_version: 'bir' }))).toEqual({ status: 400, code: 'invalid_request' });
    expect((await send('PATCH', `/api/pages/${db}`, ali, { locked: true })).status).toBe(200);
    expect(await refusal(await describe_(ali, db, [text('x')]))).toEqual({ status: 409, code: 'page_locked' });
    expect(await stored(db)).toBeNull();
    const page = await pageFor([[ali, 'full']]);
    expect(await refusal(await describe_(ali, page, [text('x')]))).toEqual({ status: 400, code: 'not_a_database' });
  });

  it('size (F9): 20,000 characters fit in any script on /api; one more is refused; a body past 256 KB is 413', async () => {
    const { id: db } = await newDb(ali, 'Uzun');
    await describeOk(ali, db, [text('ç'.repeat(20_000))]);
    await describeOk(ali, db, [text('😀'.repeat(20_000))]);
    expect((await stored(db))[0].text).toHaveLength(40_000);
    expect(await refusal(await describe_(ali, db, [text('😀'.repeat(20_001))]))).toEqual({ status: 400, code: 'invalid_request' });
    const big = JSON.stringify({ description: [text('x'.repeat(270_000))] });
    expect((await rawPatch(ali, db, big)).status).toBe(413);
  });

  it('masking (F5): a page the reader cannot see, one in the trash and a missing one read as the same placeholder on /api and MCP; a write puts them back', async () => {
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const open = await pageFor([[ali, 'full'], [bea, 'view']], 'Kurallar');
    const gone = await pageFor([[ali, 'full'], [bea, 'view']], 'Silinen');
    const { id: db } = await newDb(ali, 'Koordinasyon', [], [[bea, 'edit']]);
    const desc = [text('Kurallar: '), pageMention(open, 'Kurallar'), text(' ve '), pageMention(secret, 'Gizli plan'), text(', '), pageMention(gone, 'Silinen')];
    await describeOk(ali, db, desc);
    expect((await send('DELETE', `/api/pages/${gone}`, ali)).status).toBe(200);
    expect(await stored(db)).toEqual(desc);
    const res = await send('GET', `/api/databases/${db}`, bea);
    const body = await res.text();
    expect(body).not.toContain(secret);
    expect(body).not.toContain('Gizli plan');
    expect(body).not.toContain(gone);
    const shown = [text('Kurallar: '), pageMention(open, 'Kurallar'), text(' ve '), masked, text(', '), masked];
    expect((JSON.parse(body) as { database: { description: unknown } }).database.description).toEqual(shown);
    // The writer sees the page in the trash masked too, as their own rich_text cells show it.
    expect((await read(ali, db)).description).toEqual([text('Kurallar: '), pageMention(open, 'Kurallar'), text(' ve '), pageMention(secret, 'Gizli plan'), text(', '), masked]);
    // MCP fetch gives it as markdown, masked the same way.
    const token = await mintToken(bea);
    const f = await mcpOk(token, 'fetch', { id: db });
    expect(f.description).toBe(`Kurallar: <mention-page id="${open}">Kurallar</mention-page> ve <mention-page>Erişilemeyen sayfa</mention-page>, <mention-page>Erişilemeyen sayfa</mention-page>`);
    expect(JSON.stringify(f)).not.toContain(secret);
    // Bea edits the text around the placeholders on /api: both hidden mentions stay.
    await describeOk(bea, db, [text('Kural: '), ...shown.slice(1)]);
    expect(await stored(db)).toEqual([text('Kural: '), ...desc.slice(1)]);
    // Dropping, forging or adding a hidden reference is refused, and nothing is written.
    for (const bad of [shown.slice(0, 4), [...shown, masked], [pageMention(secret, 'x')]]) {
      expect(await refusal(await describe_(bea, db, bad))).toEqual({ status: 409, code: 'hidden_reference_changed', params: { property: 'description' } });
    }
    expect(await stored(db)).toEqual([text('Kural: '), ...desc.slice(1)]);
    // A database without one has none in fetch.
    const { id: plain } = await newDb(ali, 'Boş', [], [[bea, 'view']]);
    expect((await mcpOk(token, 'fetch', { id: plain })).description).toBeUndefined();
  });

  it('masking (F5): a token reading /api does not see template content; the web session does', async () => {
    const { id: db } = await newDb(ali, 'Şablonlu', [], [[bea, 'view']]);
    const tpl = (await json(await send('POST', `/api/databases/${db}/templates`, ali, { title: 'Şablon' }))).template.id as string;
    await describeOk(ali, db, [text('Şablon: '), pageMention(tpl, 'Şablon')]);
    expect((await read(ali, db)).description).toEqual([text('Şablon: '), pageMention(tpl, 'Şablon')]);
    const token = await mintToken(ali);
    const res = await SELF.fetch(`${ORIGIN}/api/databases/${db}`, { headers: { authorization: `Bearer ${token}` } });
    const body = await res.text();
    expect(res.status, body).toBe(200);
    expect(body).not.toContain(tpl);
    expect((JSON.parse(body) as { database: { description: unknown } }).database.description).toEqual([text('Şablon: '), masked]);
  });

  it('F3: a write merges against the value stored when it runs, not the one the writer read: a hidden mention added meanwhile is never dropped', async () => {
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const { id: db } = await newDb(ali, 'Yarış', [], [[bea, 'edit']]);
    await describeOk(ali, db, [text('Başlangıç')]);
    const token = await mintToken(bea);
    const seen = (await mcpOk(token, 'fetch', { id: db })).description as string;
    expect(seen).toBe('Başlangıç');
    // Meanwhile ali adds a mention bea cannot see.
    await describeOk(ali, db, [text('Başlangıç '), pageMention(secret, 'Gizli plan')]);
    // Bea writes over what she read: refused, ali's mention stays.
    expect(await mcpRefused(token, 'update-database', { id: db, description: `${seen} ve daha fazlası`, changes: [] })).toBe('hidden_reference_changed');
    expect(await stored(db)).toEqual([text('Başlangıç '), pageMention(secret, 'Gizli plan')]);
    // Through /v1 alike.
    const v1 = await SELF.fetch(`${ORIGIN}/v1/databases/${db}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03', 'content-type': 'application/json' },
      body: JSON.stringify({ description: [{ type: 'text', text: { content: 'Başlangıç' } }] }),
    });
    expect(v1.status).toBe(409);
    expect(await stored(db)).toEqual([text('Başlangıç '), pageMention(secret, 'Gizli plan')]);
  });

  it('F6: a change is sent live as a schema notice; a tab that read an older schema version cannot overwrite it', async () => {
    const { id: db } = await newDb(ali, 'Canlı', [], [[bea, 'edit']]);
    const v0 = (await read(bea, db)).schema_version;
    const live = await connectLive(db, bea);
    try {
      const out = await describeOk(ali, db, [text('Yeni')], { if_schema_version: v0 });
      for (let i = 0; i < 50 && !live.messages.some((m) => m.t === 'schema'); i++) await new Promise((r) => setTimeout(r, 20));
      expect(live.messages).toContainEqual(expect.objectContaining({ t: 'schema', db, sv: out.schema_version }));
    } finally {
      live.close();
    }
    // Bea's tab still holds v0: its save is refused, ali's text stays.
    expect(await refusal(await describe_(bea, db, [text('Eski sekme')], { if_schema_version: v0 }))).toMatchObject({ status: 409, code: 'schema_conflict' });
    expect(await stored(db)).toEqual([text('Yeni')]);
  });

  it('MCP create-database and update-database take it as markdown; a masked description written back keeps its hidden mention', async () => {
    const token = await mintToken(ali);
    const parent = await pageFor([[ali, 'full']]);
    const made = await mcpOk(token, 'create-database', { parent: { type: 'page', id: parent }, title: 'Hatalar', description: 'Açık **hatalar**' });
    expect(made.description).toBe('Açık **hatalar**');
    expect(await stored(made.page.id)).toEqual([text('Açık '), text('hatalar', { bold: true })]);
    expect((await mcpOk(token, 'update-database', { id: made.page.id, description: 'Kapalı', changes: [] })).description).toBe('Kapalı');
    const cleared = await mcpOk(token, 'update-database', { id: made.page.id, description: '', changes: [] });
    expect(cleared.description).toBeUndefined();
    expect(await stored(made.page.id)).toBeNull();

    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const { id: db } = await newDb(ali, 'Ortak', [], [[bea, 'edit']]);
    await describeOk(ali, db, [text('Bkz. '), pageMention(secret, 'Gizli plan')]);
    const beaToken = await mintToken(bea);
    const seen = (await mcpOk(beaToken, 'fetch', { id: db })).description as string;
    expect(seen).toBe('Bkz. <mention-page>Erişilemeyen sayfa</mention-page>');
    const out = await mcpOk(beaToken, 'update-database', { id: db, description: `Bakınız: ${seen.slice(5)}`, changes: [] });
    expect(out.description).toBe('Bakınız: <mention-page>Erişilemeyen sayfa</mention-page>');
    expect(await stored(db)).toEqual([text('Bakınız: '), pageMention(secret, 'Gizli plan')]);
    for (const bad of ['Bakınız: yok', 'Bakınız: <mention-page>Başka</mention-page>', `<mention-page id="${secret}">Gizli plan</mention-page>`]) {
      expect(await mcpRefused(beaToken, 'update-database', { id: db, description: bad, changes: [] }), bad).toBe('hidden_reference_changed');
    }
    expect(await mcpRefused(beaToken, 'create-database', { parent: { type: 'page', id: await pageFor([[bea, 'full']]) }, title: 'Yeni', description: `<mention-page id="${secret}">x</mention-page>` }))
      .toBe('hidden_reference_changed');
    // F9: the markdown may be longer than 20,000 characters (tags, astral characters); the content limit is 20,000.
    const long = '😀'.repeat(20_000);
    expect((await mcpOk(token, 'update-database', { id: made.page.id, description: long, changes: [] })).description).toBe(long);
  });

  it('copies keep it: a database copy, and a page copy holding an inline database (the D1 subtree copy, F12)', async () => {
    const { id: db } = await newDb(ali, 'Kopyalanan');
    await describeOk(ali, db, [text('Aslı')]);
    const res = await send('POST', `/api/databases/${db}/duplicate`, ali, {});
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await stored((await json(res)).page.id as string)).toEqual([text('Aslı')]);

    // The teamspace's owner copies a page (its parent is the teamspace) holding an inline database.
    const host = await pageFor([[owner, 'full']], 'Ev sayfası');
    const made = await send('POST', '/api/databases', owner, { parent: { kind: 'page', id: host }, title: 'Satır içi', inline: true, description: [text('İçeride')] });
    expect(made.status).toBe(201);
    const dup = await send('POST', `/api/pages/${host}/duplicate`, owner, {});
    expect(dup.status, await dup.clone().text()).toBe(201);
    const copyHost = (await json(dup)).page.id as string;
    const inner = await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND kind = 'database'`).bind(copyHost).first<string>('id');
    expect(await stored(inner!)).toEqual([text('İçeride')]);
  });

  it('D1 cost: without page references the description rides in the database read; with them, one more call (spec §12)', async () => {
    const pages = await Promise.all(Array.from({ length: 5 }, (_, i) => pageFor([[ali, 'full']], `Sayfa ${i}`)));
    const { id: db } = await newDb(ali, 'Ölçülen');
    const me = { id: ali.id, role: ali.role, via: 'session', capabilities: [] } as unknown as AuthUser;
    const measure = async () => {
      const counting = countingDb(e.DB);
      await databaseBody(counting.db, me, db, null, ORIGIN);
      return { calls: counting.calls(), rows: counting.rowsRead() };
    };
    const none = await measure();
    await describeOk(ali, db, [text('Düz metin')]);
    const plain = await measure();
    await describeOk(ali, db, pages.flatMap((p) => [pageMention(p, 'S'), text(' ')]));
    const five = await measure();
    console.log(`GET /api/databases/:id: ${none.calls} call / ${none.rows} rows without a description, ${plain.calls} / ${plain.rows} with text, ${five.calls} / ${five.rows} with 5 page mentions`);
    expect(plain.calls).toBe(none.calls);
    expect(five.calls).toBe(none.calls + 1);
    // The lookup is cells' (VISIBLE_SQL): it reads the reader's ACLs once and each named page once.
    expect(five.rows - none.rows).toBeLessThanOrEqual(400);
  });
});

describe('rich_text cells on /api mask as the description does (P7-R92 F5: a pre-existing leak)', () => {
  it('a mention of or a link to a page the reader cannot see reads as the placeholder in queries, row reads and write answers; a write puts it back', async () => {
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const open = await pageFor([[ali, 'full'], [bea, 'view']], 'Kurallar');
    const { id: db, schema } = await newDb(ali, 'Notlar', [{ name: 'Not', type: 'rich_text' }], [[bea, 'edit']]);
    const note = schema.properties.find((p) => p.name === 'Not')!.id;
    const link = { type: 'link', href: `${ORIGIN}/p/${secret}`, content: [text('plan')] };
    const value = [text('Bkz. '), pageMention(open, 'Kurallar'), text(', '), pageMention(secret, 'Gizli plan'), text(' ve '), link];
    const made = await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'Satır', values: { [note]: value } }] });
    expect(made.status, await made.clone().text()).toBe(201);
    const row = (await json(made)).rows[0].id as string;
    const shown = [text('Bkz. '), pageMention(open, 'Kurallar'), text(', '), masked, text(' ve '), pageMention('', 'plan')];
    // A query, a row read: no id or title of the hidden page.
    const q = await send('POST', `/api/databases/${db}/query`, bea, {});
    const qText = await q.text();
    expect(q.status, qText).toBe(200);
    expect(qText).not.toContain(secret);
    expect(qText).not.toContain('Gizli plan');
    expect((JSON.parse(qText) as { rows: { id: string; values: Record<string, unknown> }[] }).rows.find((r) => r.id === row)!.values[note]).toEqual(shown);
    const r = await send('GET', `/api/pages/${row}/properties`, bea);
    const rText = await r.text();
    expect(rText).not.toContain(secret);
    expect((JSON.parse(rText) as { row: { values: Record<string, unknown> } }).row.values[note]).toEqual(shown);
    // The writer still reads it whole.
    expect((await json(await send('GET', `/api/pages/${row}/properties`, ali))).row.values[note]).toEqual(value);
    // Bea edits the text around the placeholders: the hidden mention and link stay; the answer is masked.
    const w = await send('PATCH', `/api/pages/${row}/properties`, bea, { values: { [note]: [text('Bakınız: '), ...shown.slice(1)] } });
    const wText = await w.text();
    expect(w.status, wText).toBe(200);
    expect(wText).not.toContain(secret);
    const storedRow = JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(row).first<string>('props'))!) as Record<string, unknown>;
    expect(storedRow[note]).toEqual([text('Bakınız: '), ...value.slice(1)]);
    // Dropping or forging a placeholder, or a new hidden mention, is refused.
    for (const bad of [[text('yok')], [...shown, masked], [pageMention(secret, 'x')]]) {
      expect(await refusal(await send('PATCH', `/api/pages/${row}/properties`, bea, { values: { [note]: bad } }))).toEqual({ status: 409, code: 'hidden_reference_changed', params: { property: 'Not' } });
    }
  });

  it('fail-closed (P7-R99): a reader called without the request origin still masks; only the explicit raw read gives stored values', async () => {
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const { id: db, schema } = await newDb(ali, 'Kapalı', [{ name: 'Not', type: 'rich_text' }, { name: 'Adres', type: 'url' }], [[bea, 'edit']]);
    const note = schema.properties.find((p) => p.name === 'Not')!.id;
    const url = schema.properties.find((p) => p.name === 'Adres')!.id;
    const value = [text('Bkz. '), pageMention(secret, 'Gizli plan'), text(' '), { type: 'link', href: `${ORIGIN}/p/${secret}`, content: [text('plan')] }];
    const made = await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'Satır', values: { [note]: value, [url]: `${ORIGIN}/p/${secret}` } }] });
    const row = (await json(made)).rows[0].id as string;
    const caller = { id: bea.id, role: bea.role };
    const ws = e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
    const read = (opts: Record<string, unknown>) =>
      runInDurableObject(ws, async (inst: Workspace) => JSON.parse(unwrapDb(await inst.rows(caller, [row], { one: true, ...opts }))) as { row: { values: Record<string, unknown> } });
    const plain = await read({});
    expect(JSON.stringify(plain)).not.toContain(secret);
    expect(plain.row.values[note]).toEqual([text('Bkz. '), masked, text(' '), pageMention('', 'plan')]);
    expect(plain.row.values[url]).toBeUndefined();
    const q = await runInDurableObject(ws, async (inst: Workspace) => unwrapDb(await inst.query(caller, db, {}, { level: 'edit' })));
    expect(q).not.toContain(secret);
    // The raw read (only /v1's write merge asks for it) gives the stored values.
    expect((await read({ raw: true })).row.values[note]).toEqual(value);
  });
});

describe('url and files values on /api (P7-R99): a hidden page reads as a missing one; a write-back keeps it', () => {
  it('a url naming a hidden page reads as none and a file naming one is left out; written back they stay; replacing the hidden url or a new hidden reference is refused', async () => {
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const { id: db, schema } = await newDb(ali, 'Adresler', [{ name: 'Adres', type: 'url' }, { name: 'Ekler', type: 'files' }], [[bea, 'edit']]);
    const url = schema.properties.find((p) => p.name === 'Adres')!.id;
    const files = schema.properties.find((p) => p.name === 'Ekler')!.id;
    const hiddenFile = { name: 'gizli.pdf', url: `${ORIGIN}/p/${secret}` };
    const openFile = { name: 'açık.pdf', url: 'https://ornek.test/acik.pdf' };
    const made = await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'Satır', values: { [url]: `${ORIGIN}/p/${secret}`, [files]: [hiddenFile, openFile] } }] });
    const row = (await json(made)).rows[0].id as string;
    const q = await send('POST', `/api/databases/${db}/query`, bea, {});
    const qText = await q.text();
    expect(qText).not.toContain(secret);
    const values = (JSON.parse(qText) as { rows: { id: string; values: Record<string, unknown> }[] }).rows.find((r) => r.id === row)!.values;
    expect(values[url]).toBeUndefined();
    expect(values[files]).toEqual([openFile]);
    // Written back as read: the hidden url and file stay; a new file list keeps the hidden file in its place.
    const w = await send('PATCH', `/api/pages/${row}/properties`, bea, { values: { [url]: null, [files]: [openFile, { name: 'yeni.pdf', url: 'https://ornek.test/yeni.pdf' }] } });
    const wText = await w.text();
    expect(w.status, wText).toBe(200);
    expect(wText).not.toContain(secret);
    const stored = JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(row).first<string>('props'))!) as Record<string, unknown>;
    expect(stored[url]).toBe(`${ORIGIN}/p/${secret}`);
    expect(stored[files]).toEqual([hiddenFile, openFile, { name: 'yeni.pdf', url: 'https://ornek.test/yeni.pdf' }]);
    for (const [k, v] of [[url, 'https://ornek.test/yeni'], [files, [{ name: 'x', url: `${ORIGIN}/p/${secret}` }]]] as const) {
      expect(await refusal(await send('PATCH', `/api/pages/${row}/properties`, bea, { values: { [k]: v } }))).toMatchObject({ status: 409, code: 'hidden_reference_changed' });
    }
  });
});

describe('computed values over references to hidden pages (P7-R103)', () => {
  it('a formula reading a rich text cell or a url that names a hidden page is restricted for an outsider on /api, /v1 and MCP; shown to whom sees the page', async () => {
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const { id: db, schema } = await newDb(ali, 'Formüllü', [{ name: 'Not', type: 'rich_text' }, { name: 'Adres', type: 'url' }], [[bea, 'edit']]);
    const note = schema.properties.find((p) => p.name === 'Not')!.id;
    const url = schema.properties.find((p) => p.name === 'Adres')!.id;
    const s2 = await (await import('./db-helpers')).ops(ali, db, [
      { op: 'add', property: { name: 'Metin', type: 'formula', config: { expression: 'prop("Not") + "!"' } } },
      { op: 'add', property: { name: 'Bağ', type: 'formula', config: { expression: 'prop("Adres")' } } },
    ]);
    const f = s2.properties.find((p) => p.name === 'Metin')!.id;
    const g = s2.properties.find((p) => p.name === 'Bağ')!.id;
    const made = await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'Satır', values: { [note]: [text('Bkz. '), pageMention(secret, 'Gizli plan')], [url]: `${ORIGIN}/p/${secret}` } }] });
    const row = (await json(made)).rows[0].id as string;
    // The writer sees the page: the values are shown.
    const aliRow = (await json(await send('GET', `/api/pages/${row}/properties`, ali))).row.values as Record<string, unknown>;
    expect(aliRow[f]).toEqual({ t: 'text', v: 'Bkz. Gizli plan!' });
    expect(aliRow[g]).toEqual({ t: 'text', v: `${ORIGIN}/p/${secret}` });
    // The outsider: restricted, neither the title nor the id, on every /api read.
    const restricted = { t: 'error', code: 'restricted' };
    for (const res of [await send('POST', `/api/databases/${db}/query`, bea, {}), await send('GET', `/api/pages/${row}/properties`, bea)]) {
      const body = await res.text();
      expect(res.status, body).toBe(200);
      expect(body).not.toContain('Gizli plan');
      expect(body).not.toContain(secret);
      const parsed = JSON.parse(body) as { rows?: { values: Record<string, unknown> }[]; row?: { values: Record<string, unknown> } };
      const values = parsed.row?.values ?? parsed.rows![0]!.values;
      expect(values[f]).toEqual(restricted);
      expect(values[g]).toEqual(restricted);
    }
    // /v1 and MCP alike.
    const token = await mintToken(bea);
    const v1 = await SELF.fetch(`${ORIGIN}/v1/pages/${row}`, { headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03' } });
    const v1Text = await v1.text();
    expect(v1.status, v1Text).toBe(200);
    expect(v1Text).not.toContain('Gizli plan');
    expect(v1Text).not.toContain(secret);
    const mcp = JSON.stringify(await mcpOk(token, 'query', { database: db }));
    expect(mcp).not.toContain('Gizli plan');
    expect(mcp).not.toContain(secret);
    // MCP SQL mode (Plan 7 Task 8): its tables mask the cells and restrict the formulas alike; the writer's show them.
    const all = (who: string) => mcpOk(who, 'query', { mode: 'sql', data_sources: [`collection://${db}`], query: `SELECT * FROM "collection://${db}"` });
    const sqlText = JSON.stringify(await all(token));
    expect(sqlText).toContain('Satır');
    expect(sqlText).not.toContain('Gizli plan');
    expect(sqlText).not.toContain(secret);
    const mine = JSON.stringify(await all(await mintToken(ali)));
    expect(mine).toContain('Gizli plan');
    expect(mine).toContain(secret);
  });

  it('D1 cost: a response whose computed values read no page reference makes no extra call; one that does makes one', async () => {
    const other = await pageFor([[ali, 'full'], [bea, 'view']], 'Açık sayfa');
    const { id: db, schema } = await newDb(ali, 'Ölçülen formül', [{ name: 'Not', type: 'rich_text' }], [[bea, 'edit']]);
    const note = schema.properties.find((p) => p.name === 'Not')!.id;
    await (await import('./db-helpers')).ops(ali, db, [{ op: 'add', property: { name: 'Metin', type: 'formula', config: { expression: 'prop("Not")' } } }]);
    const [plain, named] = (await json(await send('POST', `/api/databases/${db}/rows`, ali, { rows: [{ title: 'Düz', values: { [note]: [text('metin')] } }, { title: 'Bahsetmeli', values: { [note]: [text('Bkz. ')] } }] }))).rows as { id: string }[];
    const ws = e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
    const caller = { id: bea.id, role: bea.role };
    const calls = async (id: string) =>
      runInDurableObject(ws, async (inst: Workspace) => {
        const holder = inst as unknown as { env: Env };
        const real = holder.env;
        const c = countingDb(real.DB);
        holder.env = { ...real, DB: c.db };
        try {
          unwrapDb(await inst.rows(caller, [id], { one: true, origin: ORIGIN }));
          return c.calls();
        } finally {
          holder.env = real;
        }
      });
    await calls(plain!.id); // warm
    const none = await calls(plain!.id);
    // The same read over a value that mentions a page (not a row the DO knows): one lookup.
    expect((await send('PATCH', `/api/pages/${named!.id}/properties`, ali, { values: { [note]: [text('Bkz. '), pageMention(other, 'Açık sayfa')] } })).status).toBe(200);
    await calls(named!.id);
    const one = await calls(named!.id);
    // Without one: the row read's own access call only. With one: a single lookup for the cell and the formula that reads it.
    const { id: bare } = await newDb(ali, 'Formülsüz', [{ name: 'Not', type: 'rich_text' }], [[bea, 'edit']]);
    const [b] = (await json(await send('POST', `/api/databases/${bare}/rows`, ali, { rows: [{ title: 'Düz', values: {} }] }))).rows as { id: string }[];
    await calls(b!.id);
    const baseline = await calls(b!.id);
    console.log(`row read: ${baseline} D1 calls with no formula, ${none} with a formula over plain text, ${one} over a page mention`);
    expect(none).toBe(baseline);
    expect(one).toBe(baseline + 1);
  });
});

describe('template cells keep hidden references through a web edit (P7-R103)', () => {
  it('a template cell written back keeps its hidden mention, url and file', async () => {
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const { id: db, schema } = await newDb(ali, 'Şablonlu hücre', [{ name: 'Not', type: 'rich_text' }, { name: 'Adres', type: 'url' }, { name: 'Ekler', type: 'files' }], [[bea, 'edit']]);
    const pid = (n: string) => schema.properties.find((p) => p.name === n)!.id;
    const tpl = (await json(await send('POST', `/api/databases/${db}/templates`, ali, { title: 'Şablon' }))).template.id as string;
    const hiddenFile = { name: 'gizli.pdf', url: `${ORIGIN}/p/${secret}` };
    const value = { [pid('Not')]: [text('Bkz. '), pageMention(secret, 'Gizli plan')], [pid('Adres')]: `${ORIGIN}/p/${secret}`, [pid('Ekler')]: [hiddenFile] };
    const w = await send('PATCH', `/api/pages/${tpl}/properties`, ali, { values: value });
    expect(w.status, await w.clone().text()).toBe(200);
    const read = await send('GET', `/api/pages/${tpl}/properties`, bea);
    const readText = await read.text();
    expect(readText).not.toContain(secret);
    const shown = (JSON.parse(readText) as { row: { values: Record<string, unknown> } }).row.values;
    expect(shown[pid('Not')]).toEqual([text('Bkz. '), masked]);
    const back = await send('PATCH', `/api/pages/${tpl}/properties`, bea, { values: { [pid('Not')]: [text('Bakınız: '), masked], [pid('Adres')]: null, [pid('Ekler')]: [] } });
    const backText = await back.text();
    expect(back.status, backText).toBe(200);
    expect(backText).not.toContain(secret);
    const stored = JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(tpl).first<string>('props'))!) as Record<string, unknown>;
    expect(stored[pid('Not')]).toEqual([text('Bakınız: '), pageMention(secret, 'Gizli plan')]);
    expect(stored[pid('Adres')]).toBe(`${ORIGIN}/p/${secret}`);
    expect(stored[pid('Ekler')]).toEqual([hiddenFile]);
    expect(await refusal(await send('PATCH', `/api/pages/${tpl}/properties`, bea, { values: { [pid('Not')]: [text('yok')] } }))).toMatchObject({ status: 409, code: 'hidden_reference_changed' });
  });
});

