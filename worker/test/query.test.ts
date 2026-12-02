import { env, runInDurableObject } from 'cloudflare:test';
import { runQuery, type Level, type Query, type QueryRow, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { emailEntry, touchedBytes } from '../src/databases/cache';
import { USERS_SQL } from '../src/databases/rows';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { dbHelpers, json, ops, pid, query as dbQuery, queryRaw, refusal, rows as dbRows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, send, type Who } from './helpers';
import { ok as mcpOk } from './mcp-helpers';

// Database queries, row reads and unique-ID addresses (Plan 4 Task 7): every read of row values
// goes through the Workspace DO, which filters, sorts and groups with the shared engine, pages
// with a cursor, and masks what the reader cannot see (rows with their own ACL, related rows and
// the formulas and rollups that read them).

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
/** The P4-R67 tests' guest, and a member they disable (made here, so the DO's account names hold them from the start). */
let misafir: Who;
let gidecek: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@sorgu.test');
  ali = await newUser(owner, 'ali@sorgu.test', 'member');
  bea = await newUser(owner, 'bea@sorgu.test', 'member');
  can = await newUser(owner, 'can@sorgu.test', 'member');
  misafir = await newUser(owner, 'misafir-eposta@sorgu.test', 'guest');
  gidecek = await newUser(owner, 'gidecek@sorgu.test', 'member');
  ts = await createTeamspace(owner, 'Sorgu alanı', 'closed');
});

/** The database fixtures (db-helpers.ts) bound to this file's owner and teamspace. */
const { pageFor, newDb } = dbHelpers(() => ({ owner, teamspace: ts }));
/** Gives page `id` its own ACL with exactly these grants (a row shared with fewer people). */
async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

type RowOut = { id: string; title: string; level: Level; position: string; unique_id: string | null; values: Record<string, any>; group?: string; sub_group?: string };
type Answer = { version: number; total: number; rows: RowOut[]; groups?: { key: string; count: number }[]; next_cursor: string | null };

const rows = (who: Who, db: string, list: unknown[]) => dbRows<RowOut>(who, db, list);
const query = (who: Who, db: string, body: Record<string, unknown> = {}) => dbQuery<Answer>(who, db, body);
const workspaceStub = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
const b64url = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const tz = 'Europe/Istanbul';

describe('queries', () => {
  it('a filter, two sorts and a status group answer like the shared engine', async () => {
    const { id: db, schema } = await newDb(ali, 'Motor', [
      { name: 'Durum', type: 'status' },
      { name: 'Puan', type: 'number' },
      { name: 'Etiket', type: 'select', config: { options: [{ name: 'Kırmızı', color: 'red' }, { name: 'Mavi', color: 'blue' }] } },
    ]);
    const durum = schema.properties.find((p) => p.name === 'Durum')! as { id: string; config: { options: { id: string }[] } };
    const etiket = schema.properties.find((p) => p.name === 'Etiket')! as { id: string; config: { options: { id: string }[] } };
    const puan = pid(schema, 'Puan');
    const made = await rows(ali, db, Array.from({ length: 30 }, (_, i) => ({
      title: `Satır ${i}`,
      values: { [puan]: (i * 7) % 11, [etiket.id]: etiket.config.options[i % 2]!.id, [durum.id]: durum.config.options[i % 3]!.id },
    })));
    const q: Query = {
      filter: { property: puan, condition: 'greater_than', value: 2 },
      sorts: [{ property: etiket.id, direction: 'ascending' }, { property: puan, direction: 'descending' }],
      group_by: { property: durum.id },
    };
    const got = await query(ali, db, { ...q, tz, locale: 'tr', week_start: 'monday' });
    const full = (await json(await send('GET', `/api/databases/${db}`, ali))).database.schema as Schema;
    const local: QueryRow[] = made.map((r) => ({
      id: r.id, title: r.title, position: r.position, created_at: 0, created_by: ali.id, edited_at: 0, edited_by: ali.id, unique_num: null,
      values: r.values, computed: {}, parent_item: null,
    }));
    const want = runQuery(full, local, q, { now: Date.now(), tz, week_start: 'monday', locale: 'tr', me: ali.id, users: new Map(), titles: new Map() });
    expect(got.rows.map((r) => [r.id, r.group])).toEqual(want.entries.map((x) => [x.row.id, x.group]));
    expect(got.groups).toEqual(want.groups);
    expect(got.total).toBe(want.entries.length);
    expect(got.next_cursor).toBeNull();
    expect(got.rows[0]).toMatchObject({ level: 'full', title: expect.stringMatching(/^Satır /) });
  });

  it("a view_id applies the view's filter; explicit fields override it", async () => {
    const { id: db, schema } = await newDb(ali, 'Görünümlü', [{ name: 'Puan', type: 'number' }]);
    const puan = pid(schema, 'Puan');
    await rows(ali, db, [1, 5, 9].map((n) => ({ title: `P${n}`, values: { [puan]: n } })));
    const viewId = crypto.randomUUID();
    const view = {
      id: viewId, name: 'Yüksek', type: 'table', filter: { property: puan, condition: 'greater_than', value: 4 }, sorts: [{ property: puan, direction: 'descending' }],
      group_by: null, sub_group_by: null, sub_items: 'parents_and_children', hidden: [], widths: {}, order: [], open_in: 'side', calculations: {},
    };
    await e.DB.prepare('UPDATE databases SET views = ? WHERE page_id = ?').bind(JSON.stringify([view]), db).run();
    expect((await query(ali, db, { view_id: viewId })).rows.map((r) => r.title)).toEqual(['P9', 'P5']);
    // An explicit filter replaces the view's; the view's sorts stay.
    expect((await query(ali, db, { view_id: viewId, filter: { property: puan, condition: 'less_than', value: 6 } })).rows.map((r) => r.title)).toEqual(['P5', 'P1']);
    expect(await refusal(await queryRaw(ali, db, { view_id: crypto.randomUUID() }))).toEqual({ status: 400, code: 'invalid_request' });
  });

  it('page_size 100 and the cursor walk 250 rows in 3 pages with no repeats', async () => {
    const { id: db } = await newDb(ali, 'Uzun');
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at)
       SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
              d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Satır ' || i, 'satir ' || i, '', 'a' || printf('%04d', i), ?2, 1, ?2, 1
       FROM n, pages d WHERE d.id = ?1`,
    ).bind(db, ali.id).run();
    const seen: string[] = [];
    let cursor: string | null = null;
    const sizes: number[] = [];
    do {
      const page: Answer = await query(ali, db, cursor ? { page_size: 100, cursor } : { page_size: 100 });
      expect(page.total).toBe(250);
      sizes.push(page.rows.length);
      seen.push(...page.rows.map((r) => r.id));
      cursor = page.next_cursor;
    } while (cursor);
    expect(sizes).toEqual([100, 100, 50]);
    expect(new Set(seen).size).toBe(250);
    expect(await refusal(await queryRaw(ali, db, { page_size: 101 }))).toEqual({ status: 400, code: 'invalid_request' });
  });

  it('a malformed cursor → invalid_cursor', async () => {
    const { id: db } = await newDb(ali, 'İmleç');
    for (const cursor of ['%%%', b64url('{"d":1}'), b64url('dizi'), b64url(JSON.stringify({ d: db, o: 1.5, v: 0 })), 7]) {
      expect(await refusal(await queryRaw(ali, db, { cursor }))).toEqual({ status: 400, code: 'invalid_cursor' });
    }
  });

  it('an unknown property in a filter → invalid_filter', async () => {
    const { id: db, schema } = await newDb(ali, 'Filtreli', [{ name: 'Puan', type: 'number' }]);
    expect(await refusal(await queryRaw(ali, db, { filter: { property: 'yok12345', condition: 'equals', value: 'x' } }))).toEqual({
      status: 400, code: 'invalid_filter', params: { property: 'yok12345' },
    });
    expect(await refusal(await queryRaw(ali, db, { sorts: [{ property: 'yok12345', direction: 'ascending' }] }))).toMatchObject({ status: 400, code: 'invalid_sort' });
    expect(await refusal(await queryRaw(ali, db, { group_by: { property: pid(schema, 'Puan'), by: 'option' } }))).toMatchObject({ status: 400, code: 'invalid_group' });
  });

  it('a row with its own ACL the caller cannot see is neither returned nor counted', async () => {
    const { id: db } = await newDb(ali, 'Paylaşımlı', [], [[bea, 'view']]);
    const made = await rows(ali, db, [{ title: 'Açık 1' }, { title: 'Gizli satır' }, { title: 'Açık 2' }]);
    await ownAcl(made[1]!.id, [[ali, 'full']]);
    const mine = await query(ali, db);
    expect(mine.total).toBe(3);
    const hers = await query(bea, db);
    expect(hers.total).toBe(2);
    expect(hers.rows.map((r) => r.title)).toEqual(['Açık 1', 'Açık 2']);
    expect(hers.rows.every((r) => r.level === 'view')).toBe(true);
    // Shared with her at edit_content: it comes back with that level.
    await e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${made[1]!.id}`, `u:${bea.id}`, 'edit_content').run();
    const again = await query(bea, db);
    expect(again.total).toBe(3);
    expect(again.rows.find((r) => r.id === made[1]!.id)!.level).toBe('edit_content');
    // A database the caller cannot see is 404, a page that is not a database 400.
    expect(await refusal(await queryRaw(can, db))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await queryRaw(ali, made[0]!.id))).toEqual({ status: 400, code: 'not_a_database' });
  });

  it('a relation, formula or rollup over a row the reader cannot see never shows its id or title', async () => {
    // Review Focus 1: a private project row related from a teamspace database.
    const { id: projeler } = await newDb(ali, 'Projeler', [], [[bea, 'view'], [can, 'view']]);
    const [acik, gizli] = await rows(ali, projeler, [{ title: 'Açık Proje' }, { title: 'Gizli Proje' }]);
    await ownAcl(gizli!.id, [[ali, 'full']]);
    const { id: gorevler } = await newDb(ali, 'Görevler', [{ name: 'Not', type: 'number' }], [[bea, 'view'], [can, 'edit_content']]);
    const s1 = await ops(ali, gorevler, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]);
    const proje = pid(s1, 'Proje');
    const s2 = await ops(ali, gorevler, [
      { op: 'add', property: { name: 'Adlar', type: 'rollup', config: { relation: proje, target: 'title', function: 'show_original' } } },
      { op: 'add', property: { name: 'Sayı', type: 'rollup', config: { relation: proje, target: 'title', function: 'count' } } },
      { op: 'add', property: { name: 'Birleşik', type: 'formula', config: { expression: 'prop("Proje").map(current.format()).join("|")' } } },
      { op: 'add', property: { name: 'Bir', type: 'formula', config: { expression: 'prop("Not") + 1' } } },
    ]);
    const [adlar, sayi, birlesik, bir] = ['Adlar', 'Sayı', 'Birleşik', 'Bir'].map((n) => pid(s2, n)) as [string, string, string, string];
    const [g] = await rows(ali, gorevler, [{ title: 'Görev', values: { [proje]: [acik!.id, gizli!.id], [pid(s2, 'Not')]: 1 } }]);

    // The owner sees everything.
    const mine = (await query(ali, gorevler)).rows[0]!;
    expect(mine.values[proje]).toEqual([acik!.id, gizli!.id]);
    expect(mine.values[adlar]).toEqual({ t: 'list', v: [{ t: 'text', v: 'Açık Proje' }, { t: 'text', v: 'Gizli Proje' }] });
    expect(mine.values[birlesik]).toEqual({ t: 'text', v: 'Açık Proje|Gizli Proje' });

    // A member: the visible project plus a hidden count, `restricted` for what read the hidden one.
    const res = await queryRaw(bea, gorevler);
    const text = await res.clone().text();
    const hers = ((await json(res)) as Answer).rows[0]!;
    expect(hers.values[proje]).toEqual([acik!.id, { hidden: 1 }]);
    expect(hers.values[adlar]).toEqual({ t: 'error', code: 'restricted' });
    expect(hers.values[sayi]).toEqual({ t: 'error', code: 'restricted' });
    expect(hers.values[birlesik]).toEqual({ t: 'error', code: 'restricted' });
    expect(hers.values[bir]).toEqual({ t: 'number', v: 2 });
    expect(text).not.toContain(gizli!.id);
    expect(text).not.toContain('Gizli Proje');
    // A filter cannot probe the hidden page either.
    const probe = await query(bea, gorevler, { filter: { property: proje, condition: 'contains', value: gizli!.id } });
    expect(probe.total).toBe(0);
    const grouped = await queryRaw(bea, gorevler, { group_by: { property: proje } });
    expect(grouped.status).toBe(200);
    expect(await grouped.text()).not.toContain(gizli!.id);

    // The row's properties read the same way.
    const props = await send('GET', `/api/pages/${g!.id}/properties?tz=${encodeURIComponent(tz)}&locale=tr`, bea);
    expect(props.status).toBe(200);
    const propsText = await props.text();
    expect(propsText).not.toContain(gizli!.id);
    expect(propsText).not.toContain('Gizli Proje');
    expect(JSON.parse(propsText).row.values[proje]).toEqual([acik!.id, { hidden: 1 }]);

    // A writer who cannot see the hidden project: the write's answer is masked too.
    const wrote = await send('PATCH', `/api/pages/${g!.id}/properties`, can, { values: { [pid(s2, 'Not')]: 5 } });
    expect(wrote.status).toBe(200);
    const wroteText = await wrote.text();
    expect(wroteText).not.toContain(gizli!.id);
    expect(wroteText).not.toContain('Gizli Proje');
    const row = JSON.parse(wroteText).row as RowOut;
    expect(row.values[proje]).toEqual([acik!.id, { hidden: 1 }]);
    expect(row.values[bir]).toEqual({ t: 'number', v: 6 });
    expect(row.values[birlesik]).toEqual({ t: 'error', code: 'restricted' });
    // The hidden target stays in the stored list.
    const stored = JSON.parse((await e.DB.prepare('SELECT props FROM pages WHERE id = ?').bind(g!.id).first<string>('props'))!);
    expect(stored[proje]).toEqual([acik!.id, gizli!.id]);

    // After the DO restarts (touched sets are memory only) the member is still masked.
    await runInDurableObject(workspaceStub(), (inst: Workspace) => {
      for (const d of [...inst.cache.all()].map((x) => x.id)) inst.cache.evict(d);
    });
    const cold = await queryRaw(bea, gorevler);
    const coldText = await cold.text();
    expect(coldText).not.toContain(gizli!.id);
    expect(JSON.parse(coldText).rows[0].values[birlesik]).toEqual({ t: 'error', code: 'restricted' });
  });

  it('related titles come with the rows: a row the reader can see in a database they cannot open is named, a hidden one never (P4-R76)', async () => {
    // Projeler is Ali's alone; one project is shared with Bea on its own, the other stays hidden.
    const { id: projeler } = await newDb(ali, 'Kapalı Projeler');
    const [paylasilan, saklı] = await rows(ali, projeler, [{ title: 'Paylaşılan Proje' }, { title: 'Saklı Proje' }]);
    await ownAcl(paylasilan!.id, [[ali, 'full'], [bea, 'view']]);
    await ownAcl(saklı!.id, [[ali, 'full']]);
    const { id: gorevler } = await newDb(ali, 'Açık Görevler', [], [[bea, 'view']]);
    const proje = pid(await ops(ali, gorevler, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]), 'Proje');
    const [g] = await rows(ali, gorevler, [{ title: 'Görev', values: { [proje]: [paylasilan!.id, saklı!.id] } }]);
    // Bea cannot open Projeler.
    expect((await queryRaw(bea, projeler)).status).toBe(404);

    const res = await queryRaw(bea, gorevler);
    const text = await res.clone().text();
    const answer = (await json(res)) as Answer & { titles: Record<string, string> };
    expect(answer.rows[0]!.values[proje]).toEqual([paylasilan!.id, { hidden: 1 }]);
    expect(answer.titles).toEqual({ [paylasilan!.id]: 'Paylaşılan Proje' });
    expect(text).not.toContain(saklı!.id);
    expect(text).not.toContain('Saklı Proje');

    // The row's own read names it the same way.
    const props = await send('GET', `/api/pages/${g!.id}/properties`, bea);
    const propsText = await props.text();
    expect(JSON.parse(propsText).titles).toEqual({ [paylasilan!.id]: 'Paylaşılan Proje' });
    expect(propsText).not.toContain('Saklı Proje');
    // The owner gets both.
    expect((await query(ali, gorevler) as Answer & { titles: Record<string, string> }).titles).toEqual({ [paylasilan!.id]: 'Paylaşılan Proje', [saklı!.id]: 'Saklı Proje' });
  });

  it('query rows say whether the row page is locked; a lock set through PATCH /api/pages/:id shows in the next query (P4-R76)', async () => {
    const { id: db } = await newDb(ali, 'Kilitli Satırlar', [], [[bea, 'edit_content']]);
    const [a, b] = await rows(ali, db, [{ title: 'Açık satır' }, { title: 'Kilitlenecek' }]);
    expect((await query(bea, db)).rows.map((r) => (r as RowOut & { locked: boolean }).locked)).toEqual([false, false]);
    expect((await send('PATCH', `/api/pages/${b!.id}`, ali, { locked: true })).status).toBe(200);
    const after = (await query(bea, db)).rows as (RowOut & { locked: boolean })[];
    expect(after.find((r) => r.id === a!.id)!.locked).toBe(false);
    expect(after.find((r) => r.id === b!.id)!.locked).toBe(true);
    // The row read says so too, and the value write is refused.
    expect(JSON.parse(await (await send('GET', `/api/pages/${b!.id}/properties`, bea)).text()).row.locked).toBe(true);
    expect(await refusal(await send('PATCH', `/api/pages/${b!.id}/properties`, bea, { values: { title: 'X' } }))).toEqual({ status: 409, code: 'page_locked' });
  });

  it('a now() formula is recomputed at read', async () => {
    const { id: db } = await newDb(ali, 'Saatli');
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'An', type: 'formula', config: { expression: 'timestamp(now())' } } }]);
    const an = pid(s, 'An');
    const [r] = await rows(ali, db, [{ title: 'Şimdi' }]);
    // A stale value straight into D1, read into a fresh cache.
    await e.DB.prepare(`UPDATE pages SET computed = json_set(COALESCE(computed, '{}'), '$.' || ?2, json('{"t":"number","v":1000}')) WHERE id = ?1`).bind(r!.id, an).run();
    await runInDurableObject(workspaceStub(), (inst: Workspace) => inst.cache.evict(db));
    const got = (await query(ali, db, { tz })).rows[0]!.values[an] as { t: string; v: number };
    expect(got.t).toBe('number');
    expect(Math.abs(got.v - Date.now())).toBeLessThan(120_000);
  });

  it('a value written with no DO in between (title PATCH) shows in the next query', async () => {
    const { id: db } = await newDb(ali, 'Atlayan');
    const [r] = await rows(ali, db, [{ title: 'Eski ad' }]);
    expect((await query(ali, db)).rows[0]!.title).toBe('Eski ad');
    await e.DB.prepare(`UPDATE pages SET title = 'Doğrudan ad', search_title = 'dogrudan ad' WHERE id = ?`).bind(r!.id).run();
    expect((await query(ali, db)).rows[0]!.title).toBe('Doğrudan ad');
    const patched = await send('PATCH', `/api/pages/${r!.id}`, ali, { title: 'PATCH adı' });
    expect(patched.status).toBe(200);
    expect((await query(ali, db)).rows[0]!.title).toBe('PATCH adı');
  });

  it('a cursor from before a write keeps its offset and the response carries the new version; a cursor of another database or a negative offset → invalid_cursor', async () => {
    const { id: db, schema } = await newDb(ali, 'Sayfalı', [{ name: 'Puan', type: 'number' }]);
    const { id: other } = await newDb(ali, 'Başka');
    const made = await rows(ali, db, Array.from({ length: 5 }, (_, i) => ({ title: `S${i}` })));
    const first = await query(ali, db, { page_size: 2 });
    expect(first.rows.map((r) => r.title)).toEqual(['S0', 'S1']);
    const v = first.version;
    const w = await send('PATCH', `/api/pages/${made[4]!.id}/properties`, ali, { values: { [pid(schema, 'Puan')]: 3 } });
    expect(w.status).toBe(200);
    const next = await query(ali, db, { page_size: 2, cursor: first.next_cursor });
    expect(next.rows.map((r) => r.title)).toEqual(['S2', 'S3']);
    expect(next.version).toBeGreaterThan(v);
    expect(await refusal(await queryRaw(ali, other, { cursor: first.next_cursor }))).toEqual({ status: 400, code: 'invalid_cursor' });
    expect(await refusal(await queryRaw(ali, db, { cursor: b64url(JSON.stringify({ d: db, o: -1, v })) }))).toEqual({ status: 400, code: 'invalid_cursor' });
  });

  it('by_name maps filter and sort names in the DO; an unknown name → invalid_filter {property: name}', async () => {
    const { id: db } = await newDb(ali, 'Adlarla', [{ name: 'Puan', type: 'number' }, { name: 'Not', type: 'rich_text' }]);
    const s = (await json(await send('GET', `/api/databases/${db}`, ali))).database.schema as Schema;
    await rows(ali, db, [3, 8, 6].map((n) => ({ title: `N${n}`, values: { [pid(s, 'Puan')]: n } })));
    const got = await query(ali, db, {
      by_name: true,
      filter: { and: [{ property: 'Puan', condition: 'greater_than', value: 4 }, { property: 'Ad', condition: 'starts_with', value: 'N' }] },
      sorts: [{ property: 'Puan', direction: 'descending' }],
      properties: ['Puan'],
    });
    expect(got.rows.map((r) => r.title)).toEqual(['N8', 'N6']);
    expect(Object.keys(got.rows[0]!.values)).toEqual([pid(s, 'Puan')]);
    // The agent format (MCP): properties by name, the row as a link.
    const agent = (await query(ali, db, { by_name: true, format: 'agent', origin: 'https://ernation.test', sorts: [{ property: 'Puan', direction: 'descending' }], properties: ['Puan', 'Ad'] })) as any;
    expect(agent.rows[0]).toMatchObject({ title: 'N8', url: `https://ernation.test/p/${agent.rows[0].id}`, properties: { Ad: 'N8', Puan: 8 } });
    expect(Object.keys(agent.rows[0].properties)).toEqual(['Ad', 'Puan']);
    expect(await refusal(await queryRaw(ali, db, { by_name: true, filter: { property: 'Yok', condition: 'equals', value: 1 } }))).toEqual({
      status: 400, code: 'invalid_filter', params: { property: 'Yok' },
    });
    expect(await refusal(await queryRaw(ali, db, { by_name: true, sorts: [{ property: 'Yok', direction: 'ascending' }] }))).toEqual({
      status: 400, code: 'invalid_sort', params: { property: 'Yok' },
    });
    expect(await refusal(await queryRaw(ali, db, { by_name: true, group_by: { property: 'Yok' } }))).toEqual({
      status: 400, code: 'invalid_group', params: { property: 'Yok' },
    });
  });
});

describe('row reads and addresses', () => {
  it('GET properties of a row; an invisible row → 404', async () => {
    const { id: db, schema } = await newDb(ali, 'Okunan', [{ name: 'Puan', type: 'number' }], [[bea, 'view']]);
    const [r] = await rows(ali, db, [{ title: 'Okunacak', values: { [pid(schema, 'Puan')]: 4 } }]);
    const res = await send('GET', `/api/pages/${r!.id}/properties?tz=${encodeURIComponent(tz)}&locale=en`, bea);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.database).toMatchObject({ id: db, title: 'Okunan' });
    expect(body.database.schema.properties.map((p: { name: string }) => p.name)).toEqual(['Ad', 'Puan']);
    expect(body.row).toMatchObject({ id: r!.id, title: 'Okunacak', level: 'view', values: { [pid(schema, 'Puan')]: 4 } });
    expect(await refusal(await send('GET', `/api/pages/${r!.id}/properties`, can))).toEqual({ status: 404, code: 'page_not_found' });
    // A row shared with someone on its own: its properties and schema, not the database's name.
    const [own] = await rows(ali, db, [{ title: 'Yalnız satır' }]);
    await ownAcl(own!.id, [[ali, 'full'], [can, 'view']]);
    const alone = await json(await send('GET', `/api/pages/${own!.id}/properties`, can));
    expect(alone.database).toMatchObject({ id: db, title: null });
    expect(alone.row).toMatchObject({ id: own!.id, title: 'Yalnız satır', level: 'view' });
    // A relation to a database that reader cannot see names neither it nor its partner (P4-R62 M4).
    const { id: other } = await newDb(ali, 'Görünmeyen hedef');
    const s2 = await ops(ali, db, [{ op: 'add', property: { name: 'Bağ', type: 'relation', config: { target: other }, two_way: true, partner_name: 'Geri' } }]);
    const bag = s2.properties.find((p) => p.name === 'Bağ')! as { id: string; config: { target: string; partner: string | null } };
    expect(bag.config.target).toBe(other);
    const masked = await send('GET', `/api/pages/${own!.id}/properties`, can);
    const maskedText = await masked.text();
    expect(maskedText).not.toContain(other);
    expect(maskedText).not.toContain(bag.config.partner!);
    const prop = JSON.parse(maskedText).database.schema.properties.find((p: { id: string }) => p.id === bag.id);
    expect(prop).toMatchObject({ name: 'Bağ', type: 'relation', config: { target: null, partner: null } });
    // A reader who sees that database too gets the full schema.
    const full = (await json(await send('GET', `/api/pages/${own!.id}/properties`, ali))).database.schema.properties.find((p: { id: string }) => p.id === bag.id);
    expect(full.config).toMatchObject({ target: other, partner: bag.config.partner });
    expect(await refusal(await send('GET', `/api/pages/${db}/properties`, ali))).toEqual({ status: 400, code: 'not_a_row' });
    expect(await refusal(await send('GET', `/api/pages/${r!.id}/properties?tz=Mars%2FOlympus`, ali))).toEqual({ status: 400, code: 'invalid_request' });
    // A row in the trash still reads (as GET /api/pages/:id does).
    expect((await send('DELETE', `/api/pages/${r!.id}`, ali)).status).toBe(200);
    const trashed = await send('GET', `/api/pages/${r!.id}/properties`, ali);
    expect(trashed.status).toBe(200);
    expect((await json(trashed)).row).toMatchObject({ id: r!.id, values: { [pid(schema, 'Puan')]: 4 } });
  });

  it('GET /api/resolve/GOREV-2 → the row; GOREV-99 → 404', async () => {
    const { id: db } = await newDb(ali, 'Kimlikli', [{ name: 'Kod', type: 'unique_id', config: { prefix: 'GOREV' } }], [[bea, 'view']]);
    const made = await rows(ali, db, [{ title: 'Bir' }, { title: 'İki' }, { title: 'Üç' }]);
    expect(made[1]!.unique_id).toBe('GOREV-2');
    expect(await json(await send('GET', '/api/resolve/GOREV-2', bea))).toEqual({ id: made[1]!.id });
    expect(await json(await send('GET', '/api/resolve/gorev-2', bea))).toEqual({ id: made[1]!.id });
    expect(await refusal(await send('GET', '/api/resolve/GOREV-99', bea))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await send('GET', '/api/resolve/GOREV-2', can))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await send('GET', '/api/resolve/YOK-1', bea))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await send('GET', '/api/resolve/bozuk', bea))).toEqual({ status: 404, code: 'page_not_found' });
  });
});

/** The rows of a query for `who`, by id. */
async function byId(who: Who, db: string): Promise<{ text: string; rows: Map<string, RowOut> }> {
  const res = await queryRaw(who, db);
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, rows: new Map((JSON.parse(text) as Answer).rows.map((r) => [r.id, r])) };
}
const evictAll = () =>
  runInDurableObject(workspaceStub(), (inst: Workspace) => {
    for (const d of [...inst.cache.all()].map((x) => x.id)) inst.cache.evict(d);
  });

describe('masking through formulas that read other rows’ formulas (P4-R62)', () => {
  // A self relation Rel and formulas f1..fL: fL joins the titles of the related rows, f(k) joins
  // f(k+1) of the related rows. Rows R0 → R1 → … → RL, related in that order (so the outer rows were
  // written first: on a cold load they come first, before the values they read), and RL has its own
  // ACL that leaves bea out. R0's f1 reads RL's title through L hops.
  it.each([2, 3, 4])('a %i-hop chain over a hidden row is restricted for the reader, warm and after a cold start', async (L) => {
    const { id: db } = await newDb(ali, `Zincir ${L}`, [], [[bea, 'view']]);
    const s1 = await ops(ali, db, [{ op: 'add', property: { name: 'Rel', type: 'relation', config: { target: db } } }]);
    const rel = pid(s1, 'Rel');
    const fs = [];
    for (let k = L; k >= 1; k--) {
      fs.push({ op: 'add', property: { name: `f${k}`, type: 'formula', config: { expression: `prop("Rel").map(current.prop("${k === L ? 'Ad' : `f${k + 1}`}")).join(",")` } } });
    }
    const s = await ops(ali, db, fs);
    const titles = [...Array.from({ length: L }, (_, i) => `R${i}`), 'SIR'];
    const made = await rows(ali, db, titles.map((t) => ({ title: t })));
    for (let i = 0; i < L; i++) {
      const w = await send('PATCH', `/api/pages/${made[i]!.id}/properties`, ali, { values: { [rel]: [made[i + 1]!.id] } });
      expect(w.status, await w.clone().text()).toBe(200);
    }
    const hidden = made[L]!;
    await ownAcl(hidden.id, [[ali, 'full']]);
    const f1 = pid(s, 'f1');
    // The owner reads the hidden title through the chain.
    expect((await byId(ali, db)).rows.get(made[0]!.id)!.values[f1]).toEqual({ t: 'text', v: 'SIR' });
    for (const phase of ['warm', 'cold']) {
      if (phase === 'cold') await evictAll();
      const { text, rows: got } = await byId(bea, db);
      expect(text, phase).not.toContain('SIR');
      expect(text, phase).not.toContain(hidden.id);
      for (let i = 0; i < L; i++) expect(got.get(made[i]!.id)!.values[pid(s, `f${i + 1}`)], `${phase} R${i}.f${i + 1}`).toEqual({ t: 'error', code: 'restricted' });
    }
  });

  it('relinking to a hidden row whose title equals the old one re-masks every formula that reads it (warm)', async () => {
    const { id: db } = await newDb(ali, 'Aynı ad', [], [[bea, 'view']]);
    const s1 = await ops(ali, db, [{ op: 'add', property: { name: 'Rel', type: 'relation', config: { target: db } } }]);
    const rel = pid(s1, 'Rel');
    const s = await ops(ali, db, [
      { op: 'add', property: { name: 'f3', type: 'formula', config: { expression: 'prop("Rel").map(current.prop("Ad")).join(",")' } } },
      { op: 'add', property: { name: 'f2', type: 'formula', config: { expression: 'prop("Rel").map(current.prop("f3")).join(",")' } } },
      { op: 'add', property: { name: 'f1', type: 'formula', config: { expression: 'prop("Rel").map(current.prop("f2")).join(",")' } } },
    ]);
    const [a, b, c, visible, hidden] = await rows(ali, db, ['A', 'B', 'C', 'Ayni', 'Ayni'].map((t) => ({ title: t })));
    await ownAcl(hidden!.id, [[ali, 'full']]);
    for (const [x, y] of [[a, b], [b, c], [c, visible]] as const) {
      expect((await send('PATCH', `/api/pages/${x!.id}/properties`, ali, { values: { [rel]: [y!.id] } })).status).toBe(200);
    }
    expect((await byId(bea, db)).rows.get(a!.id)!.values[pid(s, 'f1')]).toEqual({ t: 'text', v: 'Ayni' });
    // C now relates to the hidden row: every value stays "Ayni", but each one now reads it.
    expect((await send('PATCH', `/api/pages/${c!.id}/properties`, ali, { values: { [rel]: [hidden!.id] } })).status).toBe(200);
    const { text, rows: got } = await byId(bea, db);
    expect(text).not.toContain(hidden!.id);
    for (const [row, f] of [[c, 'f3'], [b, 'f2'], [a, 'f1']] as const) expect(got.get(row!.id)!.values[pid(s, f)], `${f}`).toEqual({ t: 'error', code: 'restricted' });
  });

  it('a rollup over another database’s formula over a hidden row is restricted, warm and cold', async () => {
    const { id: p } = await newDb(ali, 'Kaynaklar', [], [[bea, 'view']]);
    const { id: q } = await newDb(ali, 'Aracılar', [], [[bea, 'view']]);
    const { id: r } = await newDb(ali, 'Özetler', [], [[bea, 'view']]);
    const sq = await ops(ali, q, [{ op: 'add', property: { name: 'Kaynak', type: 'relation', config: { target: p } } }]);
    const sq2 = await ops(ali, q, [{ op: 'add', property: { name: 'Adı', type: 'formula', config: { expression: 'prop("Kaynak").map(current.prop("Ad")).join(",")' } } }]);
    const sr = await ops(ali, r, [{ op: 'add', property: { name: 'Aracı', type: 'relation', config: { target: q } } }]);
    const sr2 = await ops(ali, r, [{ op: 'add', property: { name: 'Özet', type: 'rollup', config: { relation: pid(sr, 'Aracı'), target: pid(sq2, 'Adı'), function: 'show_original' } } }]);
    // The outer row first, so a cold load meets it before the values it reads.
    const [outer] = await rows(ali, r, [{ title: 'Dış' }]);
    const [mid] = await rows(ali, q, [{ title: 'Orta' }]);
    const [secret] = await rows(ali, p, [{ title: 'SIR' }]);
    expect((await send('PATCH', `/api/pages/${outer!.id}/properties`, ali, { values: { [pid(sr, 'Aracı')]: [mid!.id] } })).status).toBe(200);
    expect((await send('PATCH', `/api/pages/${mid!.id}/properties`, ali, { values: { [pid(sq, 'Kaynak')]: [secret!.id] } })).status).toBe(200);
    await ownAcl(secret!.id, [[ali, 'full']]);
    const ozet = pid(sr2, 'Özet');
    expect((await byId(ali, r)).rows.get(outer!.id)!.values[ozet]).toEqual({ t: 'list', v: [{ t: 'text', v: 'SIR' }] });
    for (const phase of ['warm', 'cold']) {
      if (phase === 'cold') await evictAll();
      const { text, rows: got } = await byId(bea, r);
      expect(text, phase).not.toContain('SIR');
      expect(got.get(outer!.id)!.values[ozet], phase).toEqual({ t: 'error', code: 'restricted' });
    }
  });
});

describe('reads and write answers, their D1 work (P4-R62)', () => {
  it('a query’s catch-up writes name the system, not the reader', async () => {
    const { id: db } = await newDb(ali, 'Sistem', [], [[bea, 'view']]);
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Ünlem', type: 'formula', config: { expression: 'prop("Ad") + "!"' } } }]);
    const [r] = await rows(ali, db, [{ title: 'Eski' }]);
    await query(bea, db);
    const seq = (await e.DB.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM changes').first<number>('s'))!;
    // A title written past the DO: the reader's query recomputes the formula and logs it.
    await e.DB.prepare(`UPDATE pages SET title = 'Yeni', search_title = 'yeni' WHERE id = ?`).bind(r!.id).run();
    expect((await query(bea, db)).rows[0]!.values[pid(s, 'Ünlem')]).toEqual({ t: 'text', v: 'Yeni!' });
    const logged = (await e.DB.prepare('SELECT kind, actor_id FROM changes WHERE seq > ? ORDER BY seq').bind(seq).all<{ kind: string; actor_id: string }>()).results;
    expect(logged).toEqual([{ kind: 'computed', actor_id: 'system' }]);
  });

  it('a warm value write masks its answer within its 2 D1 calls, also when it relates to rows of other ACLs', async () => {
    const { id: target } = await newDb(ali, 'Hedefler', [], [[can, 'view']]);
    const [open_, secret] = await rows(ali, target, [{ title: 'Açık' }, { title: 'Gizli' }]);
    await ownAcl(secret!.id, [[ali, 'full']]);
    const { id: db } = await newDb(ali, 'Yazılan', [{ name: 'Not', type: 'number' }], [[can, 'edit_content']]);
    const s1 = await ops(ali, db, [{ op: 'add', property: { name: 'Hedef', type: 'relation', config: { target } } }]);
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Adlar', type: 'formula', config: { expression: 'prop("Hedef").map(current.prop("Ad")).join(",")' } } }]);
    const [row] = await rows(ali, db, [{ title: 'Satır', values: { [pid(s1, 'Hedef')]: [open_!.id, secret!.id] } }]);
    // Warm up the DO (the write's databases and the writer's ranks on their ACLs are known).
    expect((await send('PATCH', `/api/pages/${row!.id}/properties`, can, { values: { [pid(s, 'Not')]: 1 } })).status).toBe(200);
    const out = await runInDurableObject(workspaceStub(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const counted = countingDb(real.DB);
      holder.env = { ...real, DB: counted.db };
      try {
        const r = await inst.writeValues({ id: can.id, role: can.role }, row!.id, { [pid(s, 'Not')]: 2 });
        return { r, calls: counted.calls() };
      } finally {
        holder.env = real;
      }
    });
    expect(out.r.ok).toBe(true);
    expect(out.calls).toBe(2);
    const text = (out.r as { value: string }).value;
    expect(text).not.toContain(secret!.id);
    expect(text).not.toContain('Gizli');
    const answer = JSON.parse(text).row as RowOut;
    expect(answer.values[pid(s1, 'Hedef')]).toEqual([open_!.id, { hidden: 1 }]);
    expect(answer.values[pid(s, 'Adlar')]).toEqual({ t: 'error', code: 'restricted' });

    // An agent's write (MCP, Task 8: names, answered by name) reuses the same ranks: 2 calls, masked.
    const agent = await runInDurableObject(workspaceStub(), async (inst: Workspace) => {
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const counted = countingDb(real.DB);
      holder.env = { ...real, DB: counted.db };
      try {
        const r = await inst.writeValues({ id: can.id, role: can.role }, row!.id, { Not: 3 }, { agent: { origin: 'https://ernation.test' } });
        return { r, calls: counted.calls() };
      } finally {
        holder.env = real;
      }
    });
    expect(agent.r.ok).toBe(true);
    expect(agent.calls).toBe(2);
    const agentText = (agent.r as { value: string }).value;
    expect(agentText).not.toContain(secret!.id);
    expect(agentText).not.toContain('Gizli');
    const agentRow = JSON.parse(agentText).row as { properties: Record<string, unknown>; hidden_pages: Record<string, number> };
    expect(agentRow.properties).toMatchObject({ Not: 3, Hedef: [`https://ernation.test/p/${open_!.id}`], Adlar: { error: 'restricted' } });
    expect(agentRow.hidden_pages).toEqual({ Hedef: 1 });
  });
});

describe('emails a formula reads, per reader (P4-R65, P4-R67)', () => {
  // A formula is computed once for every reader, so a value that read a person's email is
  // `restricted` for a reader who may not list that person, as a value that read a hidden row is.
  // Names stay visible (P4-R65). The people of this test are named `Kişi <email>`, so a name holds
  // the email text: values are compared one by one, not the whole answer.
  const restricted = { t: 'error', code: 'restricted' };
  const agentOf = (who: Who) => ({ id: who.id, role: who.role });

  it('a guest gets `restricted` for the email of a member it may not list, through 2 hops, warm and cold; a member who may list them sees it', async () => {
    // The guest may list itself and ali (granted on the database's page), never can.
    const { id: db } = await newDb(ali, 'Kişi zinciri', [], [[misafir, 'edit_content']]);
    const s1 = await ops(ali, db, [
      { op: 'add', property: { name: 'Kişi', type: 'people' } },
      { op: 'add', property: { name: 'Rel', type: 'relation', config: { target: db } } },
    ]);
    const s = await ops(ali, db, [
      { op: 'add', property: { name: 'e', type: 'formula', config: { expression: 'prop("Kişi").map(current.email()).join(",")' } } },
      { op: 'add', property: { name: 'n', type: 'formula', config: { expression: 'prop("Kişi").map(current.name()).join(",")' } } },
      { op: 'add', property: { name: 'f2', type: 'formula', config: { expression: 'prop("Rel").map(current.prop("e")).join(",")' } } },
      { op: 'add', property: { name: 'f1', type: 'formula', config: { expression: 'prop("Rel").map(current.prop("f2")).join(",")' } } },
    ]);
    const [kisi, rel] = [pid(s1, 'Kişi'), pid(s1, 'Rel')];
    const [eP, nP, f2, f1] = ['e', 'n', 'f2', 'f1'].map((x) => pid(s, x)) as [string, string, string, string];
    // The outer rows first, so a cold load meets them before the values they read.
    const [r0, r1, r2, open_, self] = await rows(ali, db, [
      { title: 'R0' }, { title: 'R1' }, { title: 'R2', values: { [kisi]: [can.id] } },
      { title: 'Açık', values: { [kisi]: [ali.id] } }, { title: 'Kendi', values: { [kisi]: [misafir.id] } },
    ]);
    for (const [x, y] of [[r1, r2], [r0, r1]] as const) {
      expect((await send('PATCH', `/api/pages/${x!.id}/properties`, ali, { values: { [rel]: [y!.id] } })).status).toBe(200);
    }
    const email = 'can@sorgu.test';
    const chain: [RowOut, string][] = [[r2!, eP], [r1!, f2], [r0!, f1]];

    for (const phase of ['warm', 'cold']) {
      // A member may list can: the email through every hop.
      if (phase === 'cold') await evictAll();
      const his = (await byId(ali, db)).rows;
      for (const [row, p] of chain) expect(his.get(row.id)!.values[p], `${phase} ali ${row.title}`).toEqual({ t: 'text', v: email });

      if (phase === 'cold') await evictAll();
      const hers = (await byId(misafir, db)).rows;
      for (const [row, p] of chain) expect(hers.get(row.id)!.values[p], `${phase} guest ${row.title}`).toEqual(restricted);
      // Names are shown; the emails of people the guest may list too.
      expect(hers.get(r2!.id)!.values[nP], phase).toEqual({ t: 'text', v: `Kişi ${email}` });
      expect(hers.get(open_!.id)!.values[eP], phase).toEqual({ t: 'text', v: 'ali@sorgu.test' });
      expect(hers.get(self!.id)!.values[eP], phase).toEqual({ t: 'text', v: 'misafir-eposta@sorgu.test' });

      // A row read (GET properties) and an agent's read mask the same way.
      if (phase === 'cold') await evictAll();
      const props = await send('GET', `/api/pages/${r0!.id}/properties`, misafir);
      expect(props.status).toBe(200);
      expect(((await json(props)) as { row: RowOut }).row.values[f1], phase).toEqual(restricted);
      if (phase === 'cold') await evictAll();
      const agent = await runInDurableObject(workspaceStub(), (inst: Workspace) =>
        inst.rows(agentOf(misafir), [r0!.id, r2!.id, open_!.id], { format: 'agent', origin: 'https://ernation.test' }),
      );
      expect(agent.ok).toBe(true);
      const agentRows = JSON.parse((agent as { value: string }).value).rows as { id: string; properties: Record<string, unknown> }[];
      const byRow = new Map(agentRows.map((r) => [r.id, r.properties]));
      expect(byRow.get(r0!.id)!.f1, phase).toEqual({ error: 'restricted' });
      expect(byRow.get(r2!.id)!.e, phase).toEqual({ error: 'restricted' });
      expect(byRow.get(open_!.id)!.e, phase).toEqual('ali@sorgu.test');
    }

    // The guest's own write answers mask the same way (warm).
    const wrote = await send('PATCH', `/api/pages/${r0!.id}/properties`, misafir, { values: { title: 'R0 yeni' } });
    expect(wrote.status).toBe(200);
    expect(((await json(wrote)) as { row: RowOut }).row.values[f1]).toEqual(restricted);
    const made = await send('POST', `/api/databases/${db}/rows`, misafir, { rows: [{ title: 'Yeni', values: { [rel]: [r2!.id] } }] });
    expect(made.status).toBe(201);
    expect(((await json(made)) as { rows: RowOut[] }).rows[0]!.values[f2]).toEqual(restricted);
  });

  it('an account disabled after the value was computed is `restricted` for a member at once; a warm write still answers in 2 D1 calls', async () => {
    const { id: db } = await newDb(ali, 'Ayrılanlar', [{ name: 'Not', type: 'number' }], [[bea, 'edit_content']]);
    const s1 = await ops(ali, db, [{ op: 'add', property: { name: 'Kişi', type: 'people' } }]);
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'e', type: 'formula', config: { expression: 'prop("Kişi").map(current.email()).join(",")' } } }]);
    const eP = pid(s, 'e');
    const [row] = await rows(ali, db, [{ title: 'Satır', values: { [pid(s1, 'Kişi')]: [gidecek.id] } }]);
    expect((await byId(bea, db)).rows.get(row!.id)!.values[eP]).toEqual({ t: 'text', v: 'gidecek@sorgu.test' });
    // The email read is an entry of the value's touched set, so the cache's memory estimate counts it.
    const kept = await runInDurableObject(workspaceStub(), (inst: Workspace) => {
      const m = inst.cache.touched.get(row!.id);
      return { entries: [...(m?.get(eP) ?? [])], bytes: touchedBytes(m) };
    });
    expect(kept.entries).toEqual([emailEntry(gidecek.id)]);
    expect(kept.bytes).toBe(64 + 64 + 40);
    // A warm write whose answer reads an email: the listable check rides in the write's read batch.
    const write = (n: number) =>
      runInDurableObject(workspaceStub(), async (inst: Workspace) => {
        const holder = inst as unknown as { env: Env };
        const real = holder.env;
        const counted = countingDb(real.DB);
        holder.env = { ...real, DB: counted.db };
        try {
          const r = await inst.writeValues(agentOf(bea), row!.id, { [pid(s, 'Not')]: n });
          return { r, calls: counted.calls() };
        } finally {
          holder.env = real;
        }
      });
    expect((await send('PATCH', `/api/pages/${row!.id}/properties`, bea, { values: { [pid(s, 'Not')]: 1 } })).status).toBe(200);
    const before = await write(2);
    expect(before.calls).toBe(2);
    expect(JSON.parse((before.r as { value: string }).value).row.values[eP]).toEqual({ t: 'text', v: 'gidecek@sorgu.test' });

    await e.DB.prepare('UPDATE users SET disabled_at = 1 WHERE id = ?').bind(gidecek.id).run();
    expect((await byId(bea, db)).rows.get(row!.id)!.values[eP]).toEqual(restricted);
    const after = await write(3);
    expect(after.calls).toBe(2);
    expect(JSON.parse((after.r as { value: string }).value).row.values[eP]).toEqual(restricted);
  });

  it('a warm write whose answer reads the writer’s own email (last edited by, created by) stays at 2 D1 calls (P4-R69 I1)', async () => {
    const { id: db } = await newDb(ali, 'Düzenleyenler', [{ name: 'Not', type: 'number' }], [[bea, 'edit_content'], [misafir, 'edit_content']]);
    const s1 = await ops(ali, db, [
      { op: 'add', property: { name: 'Düzenleyen', type: 'last_edited_by' } },
      { op: 'add', property: { name: 'Oluşturan', type: 'created_by' } },
    ]);
    const s = await ops(ali, db, [
      { op: 'add', property: { name: 'DE', type: 'formula', config: { expression: 'prop("Düzenleyen").email()' } } },
      { op: 'add', property: { name: 'OE', type: 'formula', config: { expression: 'prop("Oluşturan").email()' } } },
    ]);
    void s1;
    const [row] = await rows(ali, db, [{ title: 'Satır' }]);
    const not = pid(s, 'Not');
    const counted = <T>(fn: (inst: Workspace) => Promise<T>) =>
      runInDurableObject(workspaceStub(), async (inst: Workspace) => {
        const holder = inst as unknown as { env: Env };
        const real = holder.env;
        const c = countingDb(real.DB);
        holder.env = { ...real, DB: c.db };
        try {
          const r = await fn(inst);
          return { r, calls: c.calls() };
        } finally {
          holder.env = real;
        }
      });
    // Editors alternate: each write's answer reads a new editor's email, the writer's own.
    for (const [who, n] of [[bea, 1], [misafir, 2], [ali, 3], [bea, 4]] as const) {
      const out = await counted((inst) => inst.writeValues(agentOf(who), row!.id, { [not]: n }));
      expect(out.calls, who.id).toBe(2);
      const answer = JSON.parse((out.r as { value: string }).value).row as RowOut;
      expect(answer.values[pid(s, 'DE')]).toEqual({ t: 'text', v: who === ali ? 'ali@sorgu.test' : who === bea ? 'bea@sorgu.test' : 'misafir-eposta@sorgu.test' });
    }
    // A create by the guest: its own email as the creator's.
    const made = await counted((inst) => inst.createRows(agentOf(misafir), db, [{ title: 'Yeni' }]));
    expect(made.calls).toBe(2);
    const created = JSON.parse((made.r as { value: string }).value).rows[0] as RowOut;
    expect(created.values[pid(s, 'OE')]).toEqual({ t: 'text', v: 'misafir-eposta@sorgu.test' });
  });
});

describe('placeholders of the Notion import are named, never listable (Plan 8 Task 2, P4-R64/R65)', () => {
  it('a placeholder is named in cells but absent from list-users', async () => {
    // As the import makes one (import/users.ts): a made-up email, disabled, the real email waiting.
    const ph = crypto.randomUUID();
    const nid = crypto.randomUUID();
    const fake = `notion-${nid}@placeholder.invalid`;
    await e.DB.prepare(
      `INSERT INTO users (id, email, name, role, created_at, disabled_at, placeholder, source, claim_email)
       VALUES (?1, ?2, 'Notion Kişisi', 'member', 1, 1, 1, ?3, 'notion-kisi@sorgu.test')`,
    ).bind(ph, fake, `notion:${nid}`).run();
    const { id: db } = await newDb(ali, 'Taşınan', [], [[bea, 'edit_content']]);
    const s1 = await ops(ali, db, [
      { op: 'add', property: { name: 'Kişi', type: 'people' } },
      { op: 'add', property: { name: 'Yazan', type: 'created_by' } },
    ]);
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'e', type: 'formula', config: { expression: 'prop("Kişi").map(current.email()).join(",")' } } }]);
    const [kisi, eP] = [pid(s1, 'Kişi'), pid(s, 'e')];
    const [row] = await rows(ali, db, [{ title: 'İçe aktarılan' }]);
    // The cell and the author (`created_by`, read by the Yazan property) name the placeholder, as an imported row does.
    await e.DB.prepare('UPDATE pages SET created_by = ?1, props = ?2 WHERE id = ?3').bind(ph, JSON.stringify({ [kisi]: [ph] }), row!.id).run();
    await evictAll();
    // The DO's account names are re-read once their USERS_TTL_MS passes (as for any new account).
    await runInDurableObject(workspaceStub(), (inst: Workspace) => {
      (inst as unknown as { usersAt: { at: number } }).usersAt.at = 0;
    });

    const res = await queryRaw(bea, db);
    expect(res.status).toBe(200);
    const text = await res.text();
    const answer = JSON.parse(text) as Answer & { people: Record<string, string> };
    const got = answer.rows.find((r) => r.id === row!.id)! as RowOut & { created_by: string };
    expect(got.values[kisi]).toEqual([ph]);
    expect(got.created_by).toBe(ph);
    expect(answer.people[ph]).toBe('Notion Kişisi');
    // Its email reads as empty: the made-up one never shows, and a formula of it is restricted.
    expect(got.values[eP]).toEqual({ t: 'error', code: 'restricted' });
    expect(text).not.toContain(fake);
    expect(text).not.toContain('notion-kisi@sorgu.test');
    const named = await e.DB.prepare(`SELECT email FROM (${USERS_SQL}) WHERE id = ?`).bind(ph).first<{ email: string }>();
    expect(named).toEqual({ email: '' });
    // The row page's read names it too (review 2): GET …/properties answers `people` like a query.
    const props = (await json(await send('GET', `/api/pages/${row!.id}/properties`, bea))) as { people?: Record<string, string> };
    expect(props.people).toEqual({ [ph]: 'Notion Kişisi' });

    // Not in the people picker (GET /api/users), MCP list-users or a filter by its email.
    const listed = (await json(await send('GET', '/api/users', bea))) as { users: { id: string }[] };
    expect(listed.users.map((u) => u.id)).not.toContain(ph);
    const mcp = (await mcpOk(await mintToken(bea), 'list-users')) as { users: { id: string }[] };
    expect(mcp.users.length).toBeGreaterThan(0);
    expect(mcp.users.map((u) => u.id)).not.toContain(ph);
    for (const email of [fake, 'notion-kisi@sorgu.test']) {
      expect(await refusal(await queryRaw(bea, db, { by_name: true, filter: { property: 'Kişi', condition: 'contains', value: email } }))).toEqual({
        status: 400, code: 'invalid_filter', params: { property: 'Kişi' },
      });
    }
  });
});
