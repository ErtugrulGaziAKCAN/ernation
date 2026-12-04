import { env, runInDurableObject, SELF } from 'cloudflare:test';
import { FRAGMENT, IMPORT_MAX_STATEMENTS } from '@ernation/shared';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app';
import type { Workspace } from '../src/databases/workspace-do';
import type { PageRoom } from '../src/rooms/page-room';
import type { Env } from '../src/env';
import { json, query } from './db-helpers';
import { bootstrapOwner, createTeamspace, mintToken, newUser, ORIGIN, send, sha256Hex, type Who } from './helpers';
import { workspaceStub } from './import-helpers';

// Import records applied by the Workspace DO (Plan 8 Task 3, spec §11; F3, F7, F9–F11, F17–F19,
// F22, F25–F27, F29, F35, F41). An invented workspace: teamspace "Takım", Ayşe's private section,
// databases "Görevler" (title, status, number, a two-way relation to itself, people, unique id GRV),
// "Projeler" and "Notlar", related in a cycle (Görevler → Projeler → Notlar → Görevler).

const e = env as unknown as Env;
let owner: Who;
let ayse: Who;
let bora: Who;
let run = '';
let key = '';

const hex = (n: number) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
const h = () => hex(32);
const uuid = () => crypto.randomUUID();
/** A Notion-shaped id of version 1 (Notion ids keep their version, F39). */
const v1 = () => `${hex(4)}-${hex(2)}-1${hex(2).slice(1)}-${hex(2)}-${hex(6)}`;
/** A Notion option id as the CLI maps it (F2): `n` + 32 hex. */
const opt = () => `n${hex(16)}`;
const T0 = 1_700_000_000_000;

type Rec = Record<string, unknown>;
const meta = (id: string, title: string, more: Rec = {}) => ({
  id, title, icon: null, cover: null, position: 'a0', created_by: owner.id, created_at: T0, edited_by: ayse.id, edited_at: T0 + 60_000, locked: false, hash: h(), ...more,
});
const paragraph = (text: string) => ({ id: uuid(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });
const pageRec = (id: string, parent: Rec, more: Rec = {}): Rec => ({ kind: 'page', ...meta(id, 'Sayfa'), parent, acl: 'inherit', content: [paragraph('Merhaba')], ...more });
const table = () => ({ id: uuid(), name: '', type: 'table' });
const dbRec = (id: string, parent: Rec, title: string, properties: Rec[], more: Rec = {}): Rec => ({
  kind: 'database', ...meta(id, title), parent, acl: 'inherit', data_source_id: v1(), inline: false,
  schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, ...properties], sub_items: null },
  views: [table()], uid_prefix: null, next_unique_id: 1, content: null, ...more,
});
const rowRec = (id: string, db: string, title: string, props: Rec = {}, more: Rec = {}): Rec => ({
  kind: 'row', ...meta(id, title), db, props, unique_num: null, content: null, ...more,
});
const teamspaceRec = (id: string, more: Rec = {}): Rec => ({
  kind: 'teamspace', id, source_id: id, mode: 'new', name: 'Takım', icon: null, access: 'open', is_default: false,
  members: [{ user: owner.id, role: 'owner' }, { user: ayse.id, role: 'member' }], hash: h(), ...more,
});

type Result = { id: string; status: 'applied' | 'unchanged' | 'deferred' | 'refused'; code?: string; params?: Rec };
type Answer = { applied: number; unchanged: number; deferred: number; rows_written: number; subrequests: number; wall_ms: number; results: Result[] };

const post = (body: string, headers: Record<string, string> = {}) =>
  SELF.fetch(`${ORIGIN}/api/import/batch`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-ndjson', authorization: `Bearer ${key}`, ...headers },
    body,
  });
const ndjson = (records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';
async function batch(records: unknown[]): Promise<Answer> {
  const res = await post(ndjson(records));
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Answer;
}
const statusOf = (a: Answer, id: string) => a.results.find((r) => r.id === id);
const pageRow = (id: string) => e.DB.prepare('SELECT * FROM pages WHERE id = ?').bind(id).first<Record<string, any>>();
const count = async (sql: string, ...binds: unknown[]) => (await e.DB.prepare(sql).bind(...binds).first<{ n: number }>())!.n;
const metaSeq = async () => Number((await e.DB.prepare(`SELECT value FROM meta WHERE key = 'seq'`).first<{ value: string }>())!.value);

// --- the fixture -----------------------------------------------------------------------------------

const TS = uuid();
const HUB = v1();
const GOREVLER = uuid();
const PROJELER = uuid();
const NOTLAR = uuid();
const ACIK = opt();
const SURUYOR = opt();
const BITTI = opt();
const ROWS = Array.from({ length: 12 }, () => uuid());
const PROJE_ROW = uuid();
const NOT_ROW = uuid();
let fixture: { teamspace: Rec; hub: Rec; gorevler: Rec; projeler: Rec; notlar: Rec; schemas: Rec; rows: Rec[] };

const durum = {
  id: 'durum', type: 'status', name: 'Durum',
  config: {
    options: [{ id: ACIK, name: 'Açık', color: 'default' }, { id: SURUYOR, name: 'Sürüyor', color: 'blue' }, { id: BITTI, name: 'Bitti', color: 'green' }],
    groups: [{ id: 'to_do', option_ids: [ACIK] }, { id: 'in_progress', option_ids: [SURUYOR] }, { id: 'complete', option_ids: [BITTI] }],
    default: ACIK,
  },
};
const gorevlerA = [durum, { id: 'puan', type: 'number', name: 'Puan' }, { id: 'kisi', type: 'people', name: 'Sorumlu' }, { id: 'no', type: 'unique_id', name: 'No', config: { prefix: 'GRV' } }];
const board = () => ({
  id: uuid(), name: 'Pano', type: 'board', group_by: { property: 'durum' },
  group_settings: { hidden: [BITTI], hide_empty: false, sort: 'manual', manual: [SURUYOR, ACIK, BITTI], colored: true },
});
const filtered = () => ({ id: uuid(), name: 'Açıklar', type: 'table', filter: { property: 'durum', condition: 'equals', value: ACIK } });
const fullSchemas = () => ({
  kind: 'schemas', id: `schemas:${[GOREVLER, PROJELER, NOTLAR].sort()[0]}`, hash: h(),
  schemas: [
    {
      db: GOREVLER,
      schema: {
        properties: [
          { id: 'title', type: 'title', name: 'Ad' }, ...gorevlerA,
          { id: 'proje', type: 'relation', name: 'Proje', config: { target: PROJELER } },
          { id: 'ust', type: 'relation', name: 'Üst', config: { target: GOREVLER, partner: 'alt' } },
          { id: 'alt', type: 'relation', name: 'Alt', config: { target: GOREVLER, partner: 'ust' } },
          { id: 'butce', type: 'rollup', name: 'Bütçe', config: { relation: 'proje', target: 'tutar', function: 'sum' } },
        ],
        sub_items: null,
      },
      views: [table(), board(), filtered()],
    },
    {
      db: PROJELER,
      schema: {
        properties: [
          { id: 'title', type: 'title', name: 'Ad' }, { id: 'tutar', type: 'number', name: 'Tutar' },
          { id: 'not', type: 'relation', name: 'Not', config: { target: NOTLAR } },
          { id: 'notlar', type: 'rollup', name: 'Not sayısı', config: { relation: 'not', target: 'title', function: 'count' } },
        ],
        sub_items: null,
      },
      views: [table()],
    },
    {
      db: NOTLAR,
      schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'gorev', type: 'relation', name: 'Görev', config: { target: GOREVLER } }], sub_items: null },
      views: [table()],
    },
  ],
});

/** Opens the run through the owner's session (its key once) and maps Ayşe and Bora as Notion people (Task 2). */
beforeAll(async () => {
  owner = await bootstrapOwner('sahip@ernation.test');
  ayse = await newUser(owner, 'ayse@ernation.test', 'member');
  bora = await newUser(owner, 'bora@ernation.test', 'member');
  const opened = await send('POST', '/api/import/runs', owner, {});
  expect(opened.status, await opened.clone().text()).toBe(201);
  const o = await json(opened);
  [run, key] = [o.run.id, o.key];
  const people = await SELF.fetch(`${ORIGIN}/api/import/users`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ users: [
      { notion_id: uuid(), email: 'ayse@ernation.test', name: 'Ayşe', avatar_url: null, bot: false },
      { notion_id: uuid(), email: 'bora@ernation.test', name: 'Bora', avatar_url: null, bot: false },
    ] }),
  });
  expect(people.status, await people.clone().text()).toBe(200);
  fixture = {
    teamspace: teamspaceRec(TS),
    hub: pageRec(HUB, { kind: 'teamspace', id: TS }, { title: 'Merkez' }),
    gorevler: dbRec(GOREVLER, { kind: 'teamspace', id: TS }, 'Görevler', gorevlerA, { uid_prefix: 'GRV', next_unique_id: 13, position: 'a1' }),
    projeler: dbRec(PROJELER, { kind: 'teamspace', id: TS }, 'Projeler', [{ id: 'tutar', type: 'number', name: 'Tutar' }], { position: 'a2' }),
    notlar: dbRec(NOTLAR, { kind: 'teamspace', id: TS }, 'Notlar', [], { position: 'a3' }),
    schemas: fullSchemas(),
    rows: ROWS.map((id, i) =>
      rowRec(id, GOREVLER, `Görev ${i + 1}`, { durum: i % 3 === 0 ? ACIK : i % 3 === 1 ? SURUYOR : BITTI, puan: i, kisi: [ayse.id], proje: [PROJE_ROW] }, {
        unique_num: i + 1, position: `a${'0123456789ABCDEF'[i]}`, created_at: T0 + i, edited_at: T0 + 1000 + i,
      }),
    ),
  };
  const a = await batch([fixture.teamspace, fixture.hub, fixture.gorevler, fixture.projeler, fixture.notlar]);
  expect(a.results.map((r) => r.status), JSON.stringify(a.results)).toEqual(['applied', 'applied', 'applied', 'applied', 'applied']);
  const b = await batch([fixture.schemas]);
  expect(b.results[0]?.status, JSON.stringify(b.results)).toBe('applied');
  const projeRow = rowRec(PROJE_ROW, PROJELER, 'Proje A', { tutar: 100, not: [NOT_ROW] });
  const notRow = rowRec(NOT_ROW, NOTLAR, 'Not A', { gorev: [ROWS[0]!] });
  const c = await batch([projeRow, notRow, ...fixture.rows.slice(0, 6)]);
  expect(c.applied, JSON.stringify(c.results)).toBe(8);
  const d = await batch(fixture.rows.slice(6));
  expect(d.applied, JSON.stringify(d.results)).toBe(6);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('POST /api/import/batch: the run’s marker and its scope (F6, F7)', () => {
  it('every inserted page, database and row carries import_run = the run; an ordinary page in the same teamspace stays NULL', async () => {
    const items = await e.DB.prepare(
      `SELECT i.kind, p.import_run FROM import_items i JOIN pages p ON p.id = i.target_id WHERE i.run_id = ?1 AND i.kind IN ('page', 'database', 'row')`,
    ).bind(run).all<{ kind: string; import_run: string | null }>();
    expect(items.results.length).toBe(1 + 3 + 12 + 2);
    expect(items.results.every((r) => r.import_run === run)).toBe(true);
    const ordinary = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: TS }, title: 'Sıradan' });
    expect(ordinary.status, await ordinary.clone().text()).toBe(201);
    const id = (await json(ordinary)).page.id as string;
    expect((await pageRow(id))?.import_run).toBeNull();
  });

  it('a record whose id is an ordinary ErNation page is refused with import_target_exists and the page is untouched', async () => {
    const made = await send('POST', '/api/pages', owner, { parent: { kind: 'teamspace', id: TS }, title: 'Benim sayfam' });
    const id = (await json(made)).page.id as string;
    const before = await pageRow(id);
    const a = await batch([pageRec(id, { kind: 'teamspace', id: TS }, { title: 'Üzerine yazma' })]);
    expect(statusOf(a, id)).toMatchObject({ status: 'refused', code: 'import_target_exists' });
    expect(await pageRow(id)).toEqual(before);
    expect(await count('SELECT COUNT(*) AS n FROM import_items WHERE target_id = ?', id)).toBe(0);
  });

  it('a page record under an ordinary private page → refused (import_parent_forbidden)', async () => {
    const mine = await send('POST', '/api/pages', ayse, { parent: { kind: 'private', id: ayse.id }, title: 'Ayşe’nin notu' });
    const priv = (await json(mine)).page.id as string;
    const id = uuid();
    const a = await batch([pageRec(id, { kind: 'page', id: priv })]);
    expect(statusOf(a, id)).toMatchObject({ status: 'refused', code: 'import_parent_forbidden' });
    expect(await pageRow(id)).toBeNull();
    // An ordinary member's private section, someone the import did not map, is no root either.
    const carol = await newUser(owner, 'carol@ernation.test', 'member');
    const other = uuid();
    expect(statusOf(await batch([pageRec(other, { kind: 'private', owner: carol.id })]), other)).toMatchObject({ status: 'refused', code: 'import_parent_forbidden' });
  });

  it('a page under a teamspace the run does not map → refused', async () => {
    const genel = await createTeamspace(owner, 'Genel', 'open');
    const id = uuid();
    const a = await batch([pageRec(id, { kind: 'teamspace', id: genel })]);
    expect(statusOf(a, id)).toMatchObject({ status: 'refused', code: 'import_parent_forbidden' });
    expect(await pageRow(id)).toBeNull();
  });
});

describe('Notion ids, authors, times and numbers (F11)', () => {
  it('a teamspace, a database and its rows land with Notion’s ids, authors and times', async () => {
    const ts = await e.DB.prepare('SELECT * FROM teamspaces WHERE id = ?').bind(TS).first<Record<string, any>>();
    expect(ts).toMatchObject({ name: 'Takım', access: 'open', is_default: 0 });
    expect(await count('SELECT COUNT(*) AS n FROM teamspace_members WHERE teamspace_id = ?', TS)).toBe(2);
    const db = await pageRow(GOREVLER);
    expect(db).toMatchObject({ kind: 'database', title: 'Görevler', created_by: owner.id, created_at: T0, edited_by: ayse.id, edited_at: T0 + 60_000, space_id: TS, acl_id: `t:${TS}` });
    const r = await pageRow(ROWS[4]!);
    expect(r).toMatchObject({ id: ROWS[4], kind: 'row', parent_id: GOREVLER, title: 'Görev 5', created_at: T0 + 4, edited_by: ayse.id, edited_at: T0 + 1004, acl_id: `t:${TS}` });
    expect(r?.computed).toBeNull();
    // Every imported row's properties clock is set, to Notion's last edit (/chairman-memory's lock passes
    // it back as properties_if_unchanged_since; Task 12 round 1): never NULL on a row.
    expect(r?.props_edited_at).toBe(T0 + 1004);
    expect(await count(`SELECT COUNT(*) AS n FROM pages WHERE import_run = ?1 AND kind = 'row' AND props_edited_at IS NULL`, run)).toBe(0);
    // The Notion data source id is kept (F19/P7): in import_items (its key, F8) and Plan 7's databases.data_source_id (Task 3b).
    const ds = await e.DB.prepare(`SELECT source_id FROM import_items WHERE kind = 'data_source' AND target_id = ?`).bind(GOREVLER).first<{ source_id: string }>();
    expect(ds?.source_id).toBe(fixture.gorevler.data_source_id);
    // A version-1 Notion page id is kept as it is.
    expect((await pageRow(HUB))?.id).toBe(HUB);
    expect(JSON.parse((await pageRow(HUB))!.content_json)[0].content[0].text).toBe('Merhaba');
    expect((await pageRow(HUB))!.content_md).toContain('Merhaba');
    expect((await pageRow(HUB))!.search_body).toContain('merhaba');
  });

  it('GRV-1…12 keep their numbers and the next is 13', async () => {
    const nums = await e.DB.prepare(`SELECT unique_num FROM pages WHERE parent_id = ?1 AND kind = 'row' ORDER BY unique_num`).bind(GOREVLER).all<{ unique_num: number }>();
    expect(nums.results.map((r) => r.unique_num)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const d = await e.DB.prepare('SELECT next_unique_id, uid_prefix FROM databases WHERE page_id = ?').bind(GOREVLER).first<{ next_unique_id: number; uid_prefix: string }>();
    expect(d).toEqual({ next_unique_id: 13, uid_prefix: 'GRV' });
    const read = await query(owner, GOREVLER, {});
    expect(read.rows.map((x: any) => x.unique_id).sort((a: string, b: string) => Number(a.slice(4)) - Number(b.slice(4)))).toEqual(ROWS.map((_, i) => `GRV-${i + 1}`));
  });
});

describe('two-phase databases (F3)', () => {
  it('a relation cycle across three databases loads in one schemas record', async () => {
    // The fixture loaded Phase A alone, then one schemas record for all three.
    const schemaOf = async (id: string) => JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(id).first<{ schema: string }>())!.schema);
    expect((await schemaOf(GOREVLER)).properties.map((p: any) => p.id)).toEqual(['title', 'durum', 'puan', 'kisi', 'no', 'proje', 'ust', 'alt', 'butce']);
    expect((await schemaOf(PROJELER)).properties.find((p: any) => p.id === 'notlar').config).toEqual({ relation: 'not', target: 'title', function: 'count' });
    expect((await schemaOf(NOTLAR)).properties.find((p: any) => p.id === 'gorev').config.target).toBe(GOREVLER);
    // A component whose one rollup is wrong writes nothing of it.
    const [a, b] = [uuid(), uuid()];
    const phaseA = await batch([dbRec(a, { kind: 'teamspace', id: TS }, 'A', [], { position: 'b10' }), dbRec(b, { kind: 'teamspace', id: TS }, 'B', [{ id: 'sayi', type: 'number', name: 'Sayı' }], { position: 'b20' })]);
    expect(phaseA.applied).toBe(2);
    const bad = {
      kind: 'schemas', id: `schemas:${[a, b].sort()[0]}`, hash: h(),
      schemas: [
        { db: a, schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'rb', type: 'relation', name: 'B', config: { target: b } },
          { id: 'top', type: 'rollup', name: 'Toplam', config: { relation: 'rb', target: 'yok', function: 'sum' } }] }, views: [table()] },
        { db: b, schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'sayi', type: 'number', name: 'Sayı' }, { id: 'ra', type: 'relation', name: 'A', config: { target: a } }] }, views: [table()] },
      ],
    };
    const out = await batch([bad]);
    expect(out.results[0]).toMatchObject({ status: 'refused', code: 'invalid_schema', params: { database: a, property: 'Toplam' } });
    expect((await schemaOf(a)).properties.map((p: any) => p.id)).toEqual(['title']);
    expect((await schemaOf(b)).properties.map((p: any) => p.id)).toEqual(['title', 'sayi']);
  });

  it('a schemas record that grants row access is refused: an import never grants (Plan 5b Task 5)', async () => {
    const [a] = [uuid()];
    const phaseA = await batch([dbRec(a, { kind: 'teamspace', id: TS }, 'Erişimli', [{ id: 'kisi', type: 'people', name: 'Kişi' }], { position: 'b30' })]);
    expect(phaseA.applied).toBe(1);
    const grant = { kind: 'schemas', id: `schemas:${a}`, hash: h(), schemas: [{ db: a, schema: { properties: [{ id: 'title', type: 'title', name: 'Ad' }, { id: 'kisi', type: 'people', name: 'Kişi', config: { row_access: 'edit' } }] }, views: [table()] }] };
    const out = await batch([grant]);
    expect(out.results[0]).toMatchObject({ status: 'refused', code: 'invalid_schema', params: { database: a, reason: 'row_access' } });
    expect(await e.DB.prepare('SELECT row_access_spec AS s FROM databases WHERE page_id = ?').bind(a).first('s')).toBeNull();
  });

  it('an imported board grouped by status keeps its manual group order and hidden groups for a member, and a status filter matches', async () => {
    const res = await send('GET', `/api/databases/${GOREVLER}`, bora);
    expect(res.status, await res.clone().text()).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('$hidden');
    const views = JSON.parse(text).database.views as any[];
    const pano = views.find((v) => v.type === 'board');
    expect(pano.group_settings).toMatchObject({ hidden: [BITTI], sort: 'manual', manual: [SURUYOR, ACIK, BITTI] });
    const groups = await query(bora, GOREVLER, { view_id: pano.id });
    expect(groups.groups!.map((g) => g.key)).toEqual([SURUYOR, ACIK]);
    const open = views.find((v) => v.name === 'Açıklar');
    expect(open.filter).toEqual({ property: 'durum', condition: 'equals', value: ACIK });
    expect((await query(bora, GOREVLER, { view_id: open.id })).rows.map((r: any) => r.title).sort()).toEqual(['Görev 1', 'Görev 10', 'Görev 4', 'Görev 7']);
  });
});

describe('teamspaces (F26)', () => {
  it('an existing ErNation teamspace target gets the pages and new members; no teamspace row is written', async () => {
    const hq = await createTeamspace(owner, 'HQ', 'open');
    const before = await count('SELECT COUNT(*) AS n FROM teamspaces');
    const notionTs = uuid();
    const page = uuid();
    const a = await batch([
      { kind: 'teamspace', id: hq, source_id: notionTs, mode: 'existing', name: 'HQ', icon: null, access: 'open', is_default: false, members: [{ user: bora.id, role: 'member' }], hash: h() },
      pageRec(page, { kind: 'teamspace', id: hq }),
    ]);
    expect(a.results.map((r) => r.status)).toEqual(['applied', 'applied']);
    expect(await count('SELECT COUNT(*) AS n FROM teamspaces')).toBe(before);
    expect(await count('SELECT COUNT(*) AS n FROM teamspaces WHERE id = ?', notionTs)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM teamspace_members WHERE teamspace_id = ?1 AND user_id = ?2', hq, bora.id)).toBe(1);
    expect(await e.DB.prepare('SELECT target_id, kind FROM import_items WHERE source_id = ?').bind(notionTs).first()).toEqual({ target_id: hq, kind: 'teamspace_existing' });
    expect(await pageRow(page)).toMatchObject({ space_id: hq, acl_id: `t:${hq}`, import_run: run });
  });

  it('a new teamspace is not default unless sent', async () => {
    const [x, y] = [uuid(), uuid()];
    await batch([teamspaceRec(x, { name: 'Yeni' }), teamspaceRec(y, { name: 'Varsayılan', is_default: true })]);
    const rows = await e.DB.prepare('SELECT id, is_default FROM teamspaces WHERE id IN (?1, ?2)').bind(x, y).all<{ id: string; is_default: number }>();
    expect(Object.fromEntries(rows.results.map((r) => [r.id, r.is_default]))).toEqual({ [x]: 0, [y]: 1 });
  });
});

describe('idempotency (Review Focus 1, F25)', () => {
  it('re-applying a batch changes nothing and reports unchanged', async () => {
    const records = [fixture.teamspace, fixture.hub, fixture.gorevler];
    const seqs = (await e.DB.prepare(`SELECT id, seq, rid, dbv, edited_at FROM pages WHERE id IN (?1, ?2) ORDER BY id`).bind(HUB, GOREVLER).all()).results;
    const top = await metaSeq();
    const again = await batch(records);
    expect(again).toMatchObject({ applied: 0, unchanged: 3, deferred: 0, rows_written: 0 });
    expect((await e.DB.prepare(`SELECT id, seq, rid, dbv, edited_at FROM pages WHERE id IN (?1, ?2) ORDER BY id`).bind(HUB, GOREVLER).all()).results).toEqual(seqs);
    expect(await metaSeq()).toBe(top);
  });

  it('a changed hash updates in place', async () => {
    const before = await pageRow(ROWS[1]!);
    const edited = { ...fixture.rows[1]!, title: 'Görev 2 (düzeltildi)', edited_at: T0 + 99_000, hash: h() };
    const a = await batch([edited]);
    expect(statusOf(a, ROWS[1]!)?.status).toBe('applied');
    const after = await pageRow(ROWS[1]!);
    expect(after).toMatchObject({ rid: before!.rid, title: 'Görev 2 (düzeltildi)', edited_at: T0 + 99_000, props_edited_at: T0 + 99_000, unique_num: 2, import_run: run });
    expect(after!.dbv).toBeGreaterThan(before!.dbv);
    // The DO's warm cache has it too (no reconcile, no stale title).
    const read = await query(owner, GOREVLER, {});
    expect(read.rows.find((r: any) => r.id === ROWS[1])?.title).toBe('Görev 2 (düzeltildi)');
    fixture.rows[1] = edited;
  });

  it('a changed record whose row was purged is refused with import_target_purged; one whose row is simply missing is re-inserted', async () => {
    const [gone, missing] = [uuid(), uuid()];
    const recs = [rowRec(gone, NOTLAR, 'Silinecek'), rowRec(missing, NOTLAR, 'Kaybolacak')];
    expect((await batch(recs)).applied).toBe(2);
    await e.DB.batch([
      e.DB.prepare('DELETE FROM pages WHERE id IN (?1, ?2)').bind(gone, missing),
      e.DB.prepare('INSERT INTO purged_rows (row_id, database_id, purged_at) VALUES (?1, ?2, ?3)').bind(gone, NOTLAR, Date.now()),
    ]);
    const a = await batch(recs.map((r) => ({ ...r, title: `${r.title as string} 2`, hash: h() })));
    expect(statusOf(a, gone)).toMatchObject({ status: 'refused', code: 'import_target_purged' });
    expect(statusOf(a, missing)?.status).toBe('applied');
    expect(await pageRow(gone)).toBeNull();
    expect(await pageRow(missing)).toMatchObject({ title: 'Kaybolacak 2', import_run: run, parent_id: NOTLAR });
  });

  it('a row whose database is not there yet is deferred, then applied after its database', async () => {
    const [db, r] = [uuid(), uuid()];
    const row = rowRec(r, db, 'Erken satır');
    const first = await batch([row]);
    expect(statusOf(first, r)?.status).toBe('deferred');
    expect(await pageRow(r)).toBeNull();
    const second = await batch([dbRec(db, { kind: 'teamspace', id: TS }, 'Geç tablo', [], { position: 'b30' }), row]);
    expect(second.results.map((x) => x.status)).toEqual(['applied', 'applied']);
    expect(await pageRow(r)).toMatchObject({ parent_id: db, kind: 'row', import_run: run });
  });
  it('a row moved to another database of the run moves there, one a batch (Task 10 review M7)', async () => {
    const [a, b, r1, r2] = [uuid(), uuid(), uuid(), uuid()];
    const first = await batch([
      dbRec(a, { kind: 'teamspace', id: TS }, 'Kaynak', [], { position: 'b40' }),
      dbRec(b, { kind: 'teamspace', id: TS }, 'Hedef', [], { position: 'b41' }),
      rowRec(r1, a, 'Taşınacak 1'),
      rowRec(r2, a, 'Taşınacak 2'),
    ]);
    expect(first.results.map((x) => x.status)).toEqual(['applied', 'applied', 'applied', 'applied']);
    // Warm the DO's cache of both databases.
    expect((await query(owner, a, {})).rows.map((x: any) => x.id).sort()).toEqual([r1, r2].sort());
    expect((await query(owner, b, {})).rows).toEqual([]);
    const moved = await batch([rowRec(r1, b, 'Taşındı 1', {}, { hash: h() }), rowRec(r2, b, 'Taşındı 2', {}, { hash: h() })]);
    expect(moved.results.map((x) => x.status)).toEqual(['applied', 'deferred']);
    expect(await pageRow(r1)).toMatchObject({ parent_id: b, parent_kind: 'database', kind: 'row', title: 'Taşındı 1', import_run: run });
    // Its dbv is the new database's version as the batch left it.
    const dbv = await e.DB.prepare('SELECT p.dbv AS dbv, d.version AS version FROM pages p JOIN databases d ON d.page_id = p.parent_id WHERE p.id = ?').bind(r1).first<{ dbv: number; version: number }>();
    expect(dbv!.dbv).toBe(dbv!.version);
    const again = await batch([rowRec(r2, b, 'Taşındı 2', {}, { hash: h() })]);
    expect(again.results.map((x) => x.status)).toEqual(['applied']);
    expect((await query(owner, a, {})).rows).toEqual([]);
    expect((await query(owner, b, {})).rows.map((x: any) => x.id).sort()).toEqual([r1, r2].sort());
  });
});

describe('ACLs at insert (F22, F27)', () => {
  it('a private page goes to its owner’s private section; a page with grants is inserted as c:<page> with its grants and its child inherits c:<page>', async () => {
    const [root, child] = [uuid(), uuid()];
    const aclRows = await count(`SELECT COUNT(*) AS n FROM changes WHERE kind = 'acl'`);
    const a = await batch([
      pageRec(root, { kind: 'private', owner: ayse.id }, { title: 'Ayşe’nin Notion sayfası', acl: { grants: [{ principal: `u:${owner.id}`, level: 'edit' }] } }),
      pageRec(child, { kind: 'page', id: root }, { title: 'Alt sayfa' }),
    ]);
    expect(a.results.map((r) => r.status), JSON.stringify(a.results)).toEqual(['applied', 'applied']);
    expect(await pageRow(root)).toMatchObject({ space_kind: 'private', space_id: ayse.id, parent_kind: 'private', parent_id: ayse.id, acl_id: `c:${root}`, perm_custom: 1 });
    expect(await pageRow(child)).toMatchObject({ space_kind: 'private', space_id: ayse.id, parent_kind: 'page', acl_id: `c:${root}`, perm_custom: 0 });
    const grants = await e.DB.prepare('SELECT principal, level FROM acl_grants WHERE acl_id = ? ORDER BY principal').bind(`c:${root}`).all();
    expect(grants.results).toEqual([{ principal: `u:${ayse.id}`, level: 'full' }, { principal: `u:${owner.id}`, level: 'edit' }].sort((x, y) => (x.principal < y.principal ? -1 : 1)));
    // No share statement ran: no `acl` change rows.
    expect(await count(`SELECT COUNT(*) AS n FROM changes WHERE kind = 'acl'`)).toBe(aclRows);
    // Ayşe sees it, the grantee finds it under Paylaşılanlar (view-only while the run is open), Bora gets 404.
    expect((await send('GET', `/api/pages/${root}`, ayse)).status).toBe(200);
    const tree = await json(await send('GET', '/api/tree', owner));
    expect(tree.shared).toContain(root);
    expect((await send('GET', `/api/pages/${child}`, owner)).status).toBe(200);
    expect((await send('GET', `/api/pages/${root}`, bora)).status).toBe(404);
    expect((await send('GET', `/api/pages/${child}`, bora)).status).toBe(404);
  });

  it('a relation value is stored on both sides as sent and not mirrored twice', async () => {
    const [x, y] = [uuid(), uuid()];
    const a = await batch([
      rowRec(x, GOREVLER, 'Üst görev', { alt: [y] }, { position: 'b51' }),
      rowRec(y, GOREVLER, 'Alt görev', { ust: [x] }, { position: 'b52' }),
    ]);
    expect(a.applied).toBe(2);
    expect(JSON.parse((await pageRow(x))!.props)).toEqual({ alt: [y] });
    expect(JSON.parse((await pageRow(y))!.props)).toEqual({ ust: [x] });
  });
});

describe('share deltas, favorites and bodies', () => {
  it('a share delta gives an inheriting root its own ACL through the share statements, and replaces the grants of a root that has one', async () => {
    const [root, child, own] = [uuid(), uuid(), uuid()];
    await batch([
      pageRec(root, { kind: 'teamspace', id: TS }, { title: 'Paylaşılacak' }),
      pageRec(child, { kind: 'page', id: root }, { title: 'Altı' }),
      pageRec(own, { kind: 'teamspace', id: TS }, { title: 'Kendi ACL’i', acl: { grants: [{ principal: `u:${ayse.id}`, level: 'edit' }] } }),
    ]);
    const top = await metaSeq();
    const a = await batch([
      { kind: 'share', page: root, grants: [{ principal: `u:${bora.id}`, level: 'comment' }, { principal: `t:${TS}`, level: 'view' }], hash: h() },
      { kind: 'share', page: own, grants: [{ principal: `u:${bora.id}`, level: 'view' }], hash: h() },
    ]);
    expect(a.results.map((r) => r.status), JSON.stringify(a.results)).toEqual(['applied', 'applied']);
    expect(await pageRow(root)).toMatchObject({ acl_id: `c:${root}`, perm_custom: 1 });
    expect(await pageRow(child)).toMatchObject({ acl_id: `c:${root}`, perm_custom: 0 });
    const grants = async (acl: string) =>
      Object.fromEntries((await e.DB.prepare('SELECT principal, level FROM acl_grants WHERE acl_id = ?').bind(acl).all<{ principal: string; level: string }>()).results.map((g) => [g.principal, g.level]));
    expect(await grants(`c:${root}`)).toEqual({ [`u:${bora.id}`]: 'comment', [`tm:${TS}`]: 'view', [`to:${TS}`]: 'full' });
    expect(await grants(`c:${own}`)).toEqual({ [`u:${bora.id}`]: 'view', [`to:${TS}`]: 'full' });
    expect(await count(`SELECT COUNT(*) AS n FROM changes WHERE kind = 'acl' AND page_id IN (?1, ?2)`, root, own)).toBeGreaterThanOrEqual(3);
    expect(await metaSeq()).toBeGreaterThan(top);
    // Bora reads both now (view-only while the run is open).
    expect((await send('GET', `/api/pages/${child}`, bora)).status).toBe(200);
    expect((await send('GET', `/api/pages/${own}`, bora)).status).toBe(200);
  });

  it('a favorite lands in the person’s sidebar', async () => {
    const page = uuid();
    await batch([pageRec(page, { kind: 'teamspace', id: TS }, { title: 'Sık kullanılan' })]);
    const a = await batch([{ kind: 'favorite', user: ayse.id, page, position: 'a5', hash: h() }]);
    expect(a.applied).toBe(1);
    expect(await e.DB.prepare('SELECT position FROM favorites WHERE user_id = ?1 AND page_id = ?2').bind(ayse.id, page).first()).toEqual({ position: 'a5' });
    const tree = await json(await send('GET', '/api/tree', ayse));
    expect(JSON.stringify(tree.favorites)).toContain(page);
  });

  it('a changed body of a page that exists goes through its room (Task 4: no import_step_pending)', async () => {
    const page = uuid();
    const rec = pageRec(page, { kind: 'teamspace', id: TS }, { title: 'Gövde' });
    await batch([rec]);
    const a = await batch([{ ...rec, title: 'Gövde 2', content: [paragraph('Yeni gövde')], hash: h() }]);
    expect(statusOf(a, page)).toMatchObject({ status: 'applied' });
    expect(a.subrequests).toBeGreaterThanOrEqual(4); // read, compare, write, the room, the item
    expect(await pageRow(page)).toMatchObject({ title: 'Gövde 2' });
    expect(JSON.parse((await pageRow(page))!.content_json)[0].content[0].text).toBe('Yeni gövde');
    // The same body with a changed title is an ordinary update.
    const b = await batch([{ ...rec, title: 'Gövde 3', hash: h() }]);
    expect(statusOf(b, page)?.status).toBe('applied');
    expect((await pageRow(page))?.title).toBe('Gövde 3');
  });

  it('a large body is stored whole through a statement of its own', async () => {
    const page = uuid();
    const text = 'Uzun bir paragraf, içinde Türkçe harfler: çğıöşü. '.repeat(5_000);
    const a = await batch([pageRec(page, { kind: 'teamspace', id: TS }, { title: 'Büyük', content: [paragraph(text)] }), pageRec(uuid(), { kind: 'teamspace', id: TS })]);
    expect(a.applied, JSON.stringify(a.results)).toBe(2);
    const row = await pageRow(page);
    expect(JSON.parse(row!.content_json)[0].content[0].text).toBe(text);
    expect(row!.content_text.length).toBeGreaterThanOrEqual(text.trim().length);
    expect(row!.search_body.length).toBe(100_000);
  });

  it('a body is stored with its page references by id only, new or changed (P5b-R45)', async () => {
    const [page, child, other] = [uuid(), uuid(), uuid()];
    const TITLE = 'Notion başlığı';
    const refs = (n: string) => [
      { id: uuid(), type: 'subpage', props: { pageId: child, label: `${TITLE} ${n}` }, children: [] },
      { id: uuid(), type: 'pageLink', props: { pageId: other, label: `${TITLE} ${n}` }, children: [] },
      { id: uuid(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Bak ', styles: {} }, { type: 'mention', props: { kind: 'page', id: other, date: '', label: `${TITLE} ${n}` } }], children: [] },
    ];
    const rec = pageRec(page, { kind: 'teamspace', id: TS }, { title: 'Başvurulu', content: refs('1') });
    expect(statusOf(await batch([rec, pageRec(child, { kind: 'page', id: page }), pageRec(other, { kind: 'teamspace', id: TS })]), page)?.status).toBe('applied');
    const stored = async () => {
      const row = (await pageRow(page))!;
      return `${row.content_json}\n${row.content_md}\n${row.content_text}`;
    };
    expect(await stored()).not.toContain(TITLE);
    expect(await stored()).toContain(child);
    // A changed body goes through the page's room: by id only there too, in the room's document as in D1.
    expect(statusOf(await batch([{ ...rec, content: refs('2'), hash: h() }]), page)?.status).toBe('applied');
    expect(await stored()).not.toContain(TITLE);
    const doc = await runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(page)), (inst: PageRoom) => JSON.stringify(inst.document.getXmlFragment(FRAGMENT).toJSON()));
    expect(doc).not.toContain(TITLE);
    expect(doc).toContain(other);
  });
});

describe('inline databases and linked views (F19)', () => {
  it('an inline database sets inline and its host block points at it', async () => {
    const [host, inline] = [uuid(), uuid()];
    const block = { id: uuid(), type: 'database', props: { databaseId: inline, linkId: '' }, children: [] };
    const a = await batch([
      pageRec(host, { kind: 'teamspace', id: TS }, { title: 'Ev sahibi', content: [paragraph('Üstte'), block] }),
      dbRec(inline, { kind: 'page', id: host }, 'Satır içi', [], { inline: true }),
    ]);
    expect(a.results.map((r) => r.status), JSON.stringify(a.results)).toEqual(['applied', 'applied']);
    expect((await e.DB.prepare('SELECT inline FROM databases WHERE page_id = ?').bind(inline).first<{ inline: number }>())?.inline).toBe(1);
    const body = JSON.parse((await pageRow(host))!.content_json);
    expect(body[1]).toMatchObject({ type: 'database', props: { databaseId: inline, linkId: '' } });
    expect(await pageRow(inline)).toMatchObject({ parent_id: host, parent_kind: 'page', acl_id: `t:${TS}` });
  });

  // Task 11b (Plan 7 Task 9c's databases.parent_block): the import places its databases as it writes
  // them, so none waits for the daily parent_block pass (each would cost that pass a block-index row).
  it('parent_block: a database inside a column or toggle takes that block, one at the top or outside a page takes \'\'', async () => {
    const [host, inCol, inToggle, top, outside] = [uuid(), uuid(), uuid(), uuid(), uuid()];
    const col = { id: uuid(), type: 'column', props: { width: 1 }, children: [paragraph('Sol')] };
    const col2 = { id: uuid(), type: 'column', props: { width: 1 }, children: [{ id: uuid(), type: 'database', props: { databaseId: inCol, linkId: '' }, children: [] }] };
    const toggle = { id: uuid(), type: 'toggleListItem', props: {}, content: [{ type: 'text', text: 'Aç', styles: {} }], children: [{ id: uuid(), type: 'subpage', props: { pageId: inToggle, label: '' }, children: [] }] };
    const content = [paragraph('Üstte'), { id: uuid(), type: 'columnList', props: {}, children: [col, col2] }, toggle, { id: uuid(), type: 'database', props: { databaseId: top, linkId: '' }, children: [] }];
    const a = await batch([
      pageRec(host, { kind: 'teamspace', id: TS }, { title: 'Ev sahibi', content }),
      dbRec(inCol, { kind: 'page', id: host }, 'Sütunda', [], { inline: true }),
      dbRec(inToggle, { kind: 'page', id: host }, 'Açılırda', []),
      dbRec(top, { kind: 'page', id: host }, 'Üstte', [], { inline: true }),
      dbRec(outside, { kind: 'teamspace', id: TS }, 'Dışarıda', []),
    ]);
    expect(a.results.map((r) => r.status), JSON.stringify(a.results)).toEqual(['applied', 'applied', 'applied', 'applied', 'applied']);
    const placed = async (id: string) => (await e.DB.prepare('SELECT parent_block FROM databases WHERE page_id = ?').bind(id).first<{ parent_block: string | null }>())!.parent_block;
    expect(await placed(inCol)).toBe(col2.id);
    expect(await placed(inToggle)).toBe(toggle.id);
    expect(await placed(top)).toBe('');
    expect(await placed(outside)).toBe('');
  });

  it('parent_block: a database sent in a later batch than its parent\'s body is placed from the stored body, with the block ids as remapped at import', async () => {
    const [host, nested] = [uuid(), uuid()];
    const X = uuid();
    // Another page owns X in the block index: the import gives the host's column a new id (P8-R93).
    const ordinary = (await json(await send('POST', '/api/pages', ayse, { parent: { kind: 'teamspace', id: TS }, title: 'Sahibi' }))).page.id as string;
    await e.DB.prepare('INSERT INTO block_index (block_id, page_id) VALUES (?1, ?2) ON CONFLICT (block_id) DO NOTHING').bind(X, ordinary).run();
    const content = [{ id: uuid(), type: 'columnList', props: {}, children: [
      { id: X, type: 'column', props: { width: 1 }, children: [{ id: uuid(), type: 'database', props: { databaseId: nested, linkId: '' }, children: [] }] },
      { id: uuid(), type: 'column', props: { width: 1 }, children: [paragraph('Sağ')] },
    ] }];
    expect((await batch([pageRec(host, { kind: 'teamspace', id: TS }, { title: 'Önce gelen', content })])).applied).toBe(1);
    expect((await batch([dbRec(nested, { kind: 'page', id: host }, 'Sonra gelen', [], { inline: true })])).applied).toBe(1);
    const stored = JSON.parse((await pageRow(host))!.content_json);
    const remapped = stored[0].children[0].id as string;
    expect(remapped).not.toBe(X);
    expect((await e.DB.prepare('SELECT parent_block FROM databases WHERE page_id = ?').bind(nested).first<{ parent_block: string | null }>())!.parent_block).toBe(remapped);
  });

  it('a linked_view record creates one linked_views row with the given id', async () => {
    const id = uuid();
    const a = await batch([{ kind: 'linked_view', id, host: HUB, block: 'blok-1', database: GOREVLER, views: [board()], hash: h() }]);
    expect(statusOf(a, id)?.status, JSON.stringify(a.results)).toBe('applied');
    const rows = await e.DB.prepare('SELECT id, host_id, block_id, database_id, views FROM linked_views WHERE host_id = ?').bind(HUB).all<Record<string, any>>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]).toMatchObject({ id, host_id: HUB, block_id: 'blok-1', database_id: GOREVLER });
    expect(JSON.parse(rows.results[0]!.views)[0]).toMatchObject({ type: 'board', group_by: { property: 'durum' } });
    // A link to a database the run did not make is refused.
    const ordinary = await json(await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: TS }, title: 'Sıradan tablo' }));
    const other = uuid();
    const b = await batch([{ kind: 'linked_view', id: other, host: HUB, block: 'blok-2', database: ordinary.page.id, views: [table()], hash: h() }]);
    expect(statusOf(b, other)).toMatchObject({ status: 'refused', code: 'import_parent_forbidden' });
  });

  it('a trash record stamps the import time, not Notion’s', async () => {
    const [p, r] = [uuid(), uuid()];
    await batch([pageRec(p, { kind: 'teamspace', id: TS }, { title: 'Çöpe gidecek' }), rowRec(r, NOTLAR, 'Çöpe gidecek satır')]);
    const t = Date.now();
    const a = await batch([{ kind: 'trash', id: p, hash: h() }, { kind: 'trash', id: r, hash: h() }]);
    expect(a.applied).toBe(2);
    for (const id of [p, r]) {
      const row = await pageRow(id);
      expect(row!.trashed_at).toBeGreaterThanOrEqual(t - 1000);
      expect(row!.trashed_at).toBeLessThanOrEqual(Date.now());
    }
    expect((await query(owner, NOTLAR, {})).rows.map((x: any) => x.id)).not.toContain(r);
  });
});

describe('limits (F18, F29, F35, F41)', () => {
  it('26 records → 413 import_batch_too_large; a bad line is refused and the others apply', async () => {
    const many = Array.from({ length: 26 }, () => ({ kind: 'trash', id: uuid(), hash: h() }));
    const res = await post(ndjson(many));
    expect(res.status).toBe(413);
    expect((await res.json()) as Rec).toMatchObject({ code: 'import_batch_too_large', params: { max: 25 } });
    const id = uuid();
    const mixed = `${JSON.stringify(pageRec(id, { kind: 'teamspace', id: TS }))}\n{"kind": "page", broken\n${JSON.stringify({ kind: 'page', id: 'BAD' })}\n`;
    const r2 = await post(mixed);
    expect(r2.status).toBe(200);
    const a = (await r2.json()) as Answer;
    expect(a.results.map((r) => [r.status, r.code])).toEqual([['applied', undefined], ['refused', 'invalid_import_record'], ['refused', 'invalid_import_record']]);
    expect(a.results[1]!.params).toMatchObject({ reason: 'json' });
    expect(await pageRow(id)).toMatchObject({ import_run: run });
    // Over the byte limit by its Content-Length, or not NDJSON: refused before the DO.
    expect((await post('x', { 'content-length': '2000001' })).status).toBe(413);
    expect((await post('{}', { 'content-type': 'application/json' })).status).toBe(415);
    // A chunked body (no Content-Length) over the limit: the DO stops reading and refuses it.
    const chunk = new TextEncoder().encode('x'.repeat(100_000));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (sent >= 21) ctl.close();
        else (sent++, ctl.enqueue(chunk));
      },
    });
    const chunked = await SELF.fetch(`${ORIGIN}/api/import/batch`, {
      method: 'POST', headers: { 'content-type': 'application/x-ndjson', authorization: `Bearer ${key}` }, body: stream, duplex: 'half',
    } as RequestInit);
    expect(chunked.status).toBe(413);
    expect((await chunked.json()) as Rec).toMatchObject({ code: 'import_batch_too_large', params: { max: 2_000_000 } });
    // Too many estimated statements (14 rows: 42 > 40).
    const rows = Array.from({ length: 14 }, () => rowRec(uuid(), NOTLAR, 'Satır'));
    const over = await post(ndjson(rows));
    expect(over.status).toBe(413);
    expect((await over.json()) as Rec).toMatchObject({ code: 'import_batch_too_large', params: { max: 40 } });
  });

  it('the DO stops taking new records after its byte cap and defers the rest (F29: records and bytes, not the clock)', async () => {
    // Date.now() does not move during the record loop on Workers: the cap counts the bytes taken.
    const before = await runInDurableObject(workspaceStub(), (w: Workspace) => {
      const was = (w as unknown as { importTakeBytes: number }).importTakeBytes;
      (w as unknown as { importTakeBytes: number }).importTakeBytes = 1;
      return was;
    });
    try {
      const ids = [uuid(), uuid(), uuid()];
      const a = await batch(ids.map((id) => pageRec(id, { kind: 'teamspace', id: TS })));
      expect(a.results.map((r) => r.status)).toEqual(['applied', 'deferred', 'deferred']);
      expect(a.deferred).toBe(2);
      expect(await pageRow(ids[1]!)).toBeNull();
    } finally {
      await runInDurableObject(workspaceStub(), (w: Workspace) => {
        (w as unknown as { importTakeBytes: number }).importTakeBytes = before;
      });
    }
  });

  it('the Worker passes the body stream through unread', async () => {
    // The route with the Workspace DO stubbed: what it hands over is the request's own stream, unread.
    let got: ReadableStream | null = null;
    const stub = { importBatch: async (_run: string, body: ReadableStream) => ((got = body), { ok: true, value: '{"applied":0}' }) };
    // D1 stubbed too (the key check's one batch answers the run): nothing else runs in the isolate meanwhile.
    const hash = await sha256Hex(key);
    const fakeDb = {
      prepare: () => ({ bind: () => ({}) }),
      batch: async () => [{ meta: {} }, { results: [{ key_hash: hash, run_id: run, owner: owner.id }] }],
    };
    const fakeEnv = { ...e, DB: fakeDb, WORKSPACE: { idFromName: () => 'w', get: () => stub } };
    const text = vi.spyOn(Request.prototype, 'text');
    const arrayBuffer = vi.spyOn(Request.prototype, 'arrayBuffer');
    const jsonRead = vi.spyOn(Request.prototype, 'json');
    const parse = vi.spyOn(JSON, 'parse');
    const big = ndjson(Array.from({ length: 20 }, () => pageRec(uuid(), { kind: 'teamspace', id: TS }, { content: [paragraph('x'.repeat(90_000))] })));
    const res = await app.request(`${ORIGIN}/api/import/batch`, {
      method: 'POST', headers: { 'content-type': 'application/x-ndjson', authorization: `Bearer ${key}`, 'content-length': String(new TextEncoder().encode(big).byteLength) }, body: big,
    }, fakeEnv);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.text()).toBe('{"applied":0}');
    expect([text.mock.calls.length, arrayBuffer.mock.calls.length, jsonRead.mock.calls.length, parse.mock.calls.length]).toEqual([0, 0, 0, 0]);
    expect(got).toBeInstanceOf(ReadableStream);
    expect(got!.locked).toBe(false);
  });

  it('a 25-record batch is one DO call and ≤ 40 subrequests', async () => {
    // 5 pages (15), 10 favorites (10) and 10 linked views (10): 25 records, 35 estimated statements.
    const pages = Array.from({ length: 5 }, (_, i) => pageRec(uuid(), { kind: 'teamspace', id: TS }, { title: `Ölçüm ${i}`, position: `b4${i}` }));
    const favs = Array.from({ length: 16 }, (_, i) => ({ kind: 'favorite', user: i % 2 ? owner.id : ayse.id, page: (pages[i % 5] as { id: string }).id, position: `a${i}`, hash: h() }));
    // Distinct (user, page) pairs only.
    const seen = new Set<string>();
    const uniqueFavs = favs.filter((f) => !seen.has(`${f.user}:${f.page}`) && seen.add(`${f.user}:${f.page}`)).slice(0, 10);
    const links = Array.from({ length: 10 }, (_, i) => ({ kind: 'linked_view', id: uuid(), host: (pages[i % 5] as { id: string }).id, block: `blok-${i}`, database: GOREVLER, views: [table()], hash: h() }));
    const records = [...pages, ...uniqueFavs, ...links];
    expect(records).toHaveLength(25);
    const n = { batches: 0, statements: 0, rooms: 0 };
    await runInDurableObject(workspaceStub(), (w: Workspace) => {
      const self = w as unknown as { env: Env };
      const real = self.env.DB;
      const counted = new Proxy(real, {
        get(t, k) {
          if (k === 'batch') return (stmts: D1PreparedStatement[]) => ((n.batches++, (n.statements += stmts.length)), t.batch(stmts));
          const v = Reflect.get(t, k);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      const rooms = new Proxy(self.env.PAGE_ROOM, { get: (t, k) => (k === 'get' ? (...a: unknown[]) => (n.rooms++, (t.get as (...x: unknown[]) => unknown)(...a)) : Reflect.get(t, k)) });
      self.env = { ...self.env, DB: counted, PAGE_ROOM: rooms as typeof self.env.PAGE_ROOM };
    });
    try {
      const a = await batch(records);
      expect(a.applied, JSON.stringify(a.results)).toBe(25);
      expect(a.subrequests).toBe(n.batches + n.rooms);
      expect(n.statements + n.rooms).toBeLessThanOrEqual(40);
      expect(n.batches).toBeLessThanOrEqual(3);
    } finally {
      await runInDurableObject(workspaceStub(), (w: Workspace) => {
        const self = w as unknown as { env: Env };
        self.env = { ...self.env, DB: e.DB, PAGE_ROOM: e.PAGE_ROOM };
      });
    }
  });

  it('no history rows, no workspace change row, one row change per database and seq moves only for new tree pages', async () => {
    expect(await count('SELECT COUNT(*) AS n FROM history')).toBe(0);
    expect(await count(`SELECT COUNT(*) AS n FROM changes WHERE kind = 'workspace'`)).toBe(0);
    // The fixture's tree pages each have one create row.
    for (const id of [HUB, GOREVLER, PROJELER, NOTLAR]) expect(await count(`SELECT COUNT(*) AS n FROM changes WHERE page_id = ?1 AND kind = 'create'`, id)).toBe(1);
    for (const id of ROWS) expect(await count(`SELECT COUNT(*) AS n FROM changes WHERE page_id = ?1`, id)).toBe(0);
    // A batch of rows: one `row` change per database, meta.seq stays.
    const top = await metaSeq();
    const before = await count(`SELECT COUNT(*) AS n FROM changes WHERE kind = 'row' AND page_id IN (?1, ?2)`, NOTLAR, PROJELER);
    const a = await batch([rowRec(uuid(), NOTLAR, 'Bir'), rowRec(uuid(), NOTLAR, 'İki'), rowRec(uuid(), PROJELER, 'Üç')]);
    expect(a.applied).toBe(3);
    expect(await count(`SELECT COUNT(*) AS n FROM changes WHERE kind = 'row' AND page_id IN (?1, ?2)`, NOTLAR, PROJELER)).toBe(before + 2);
    expect(await metaSeq()).toBe(top);
    // A batch with a new page moves it.
    await batch([pageRec(uuid(), { kind: 'teamspace', id: TS })]);
    expect(await metaSeq()).toBeGreaterThan(top);
    // Nothing scheduled a database version (F9).
    const due = await runInDurableObject(workspaceStub(), (w: Workspace) => {
      const sql = (w as unknown as { ctx: DurableObjectState }).ctx.storage.sql;
      return sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_due').one().n;
    });
    expect(due).toBe(0);
  });
});

describe('cost (spec §12)', () => {
  /** One batch with the Workspace DO's D1 counted (rows read and written, calls, statements). */
  async function measured(records: unknown[]) {
    const n = { calls: 0, statements: 0, read: 0, written: 0 };
    await runInDurableObject(workspaceStub(), (w: Workspace) => {
      const self = w as unknown as { env: Env };
      const real = self.env.DB;
      const count = (r: D1Result) => ((n.read += r.meta.rows_read ?? 0), (n.written += r.meta.rows_written ?? 0));
      const counted = new Proxy(real, {
        get(t, k) {
          if (k === 'batch') return async (stmts: D1PreparedStatement[]) => {
            n.calls++;
            n.statements += stmts.length;
            const res = await t.batch(stmts);
            res.forEach(count);
            return res;
          };
          if (k === 'prepare') return (q: string) => {
            const s = t.prepare(q);
            const wrap = (x: D1PreparedStatement): D1PreparedStatement => {
              const bind = x.bind.bind(x);
              const all = x.all.bind(x);
              return Object.assign(x, { bind: (...a: unknown[]) => wrap(bind(...a)), all: async () => { n.calls++; n.statements++; const r = await all(); count(r); return r; } });
            };
            return wrap(s);
          };
          const v = Reflect.get(t, k);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      self.env = { ...self.env, DB: counted };
    });
    try {
      const a = await batch(records);
      return { ...n, answer: a };
    } finally {
      await runInDurableObject(workspaceStub(), (w: Workspace) => {
        const self = w as unknown as { env: Env };
        self.env = { ...self.env, DB: e.DB };
      });
    }
  }

  it('a full batch of 13 rows, of 13 pages, and the same batch again (numbers in the Task 3 report)', async () => {
    const rows = Array.from({ length: 13 }, (_, i) =>
      rowRec(uuid(), GOREVLER, `Ölçüm ${i}`, { durum: ACIK, puan: i, kisi: [ayse.id], proje: [PROJE_ROW] }, { unique_num: 100 + i, position: `b6${'0123456789ABC'[i]}` }));
    const r = await measured(rows);
    expect(r.answer.applied, JSON.stringify(r.answer.results.slice(0, 2))).toBe(13);
    const again = await measured(rows);
    expect(again.answer).toMatchObject({ unchanged: 13, rows_written: 0 });
    const pages = Array.from({ length: 13 }, (_, i) =>
      pageRec(uuid(), { kind: 'teamspace', id: TS }, { title: `Ölçüm sayfası ${i}`, position: `b7${'0123456789ABC'[i]}`, content: Array.from({ length: 40 }, (_, k) => paragraph(`Paragraf ${k}: ${'içerik '.repeat(40)}`)) }));
    const p = await measured(pages);
    expect(p.answer.applied).toBe(13);
    console.log(JSON.stringify({
      rows13: { calls: r.calls, statements: r.statements, read: r.read, written: r.written, per_row: +(r.written / 13).toFixed(1) },
      rows13_again: { calls: again.calls, statements: again.statements, read: again.read, written: again.written },
      pages13: { calls: p.calls, statements: p.statements, read: p.read, written: p.written, per_page: +(p.written / 13).toFixed(1) },
    }));
    // Bounds (spec §12): one read and one write call; rows read grow with the batch, not the workspace.
    expect([r.calls, p.calls, again.calls]).toEqual([2, 2, 1]);
    expect(r.statements + p.statements).toBeLessThanOrEqual(2 * IMPORT_MAX_STATEMENTS);
    expect(again.written).toBe(0);
    // D1 counts json_each elements as rows read: about 2 rows per id named, in each read and write statement.
    // Migration 0042's triggers read the old and new values of each written row (456 measured).
    // 0042 + Plan 5b's 0036 triggers together (486 measured).
    expect(r.read).toBeLessThan(500);
    expect(again.read).toBeLessThan(250);
    // About 12–13 rows written a record: the page row, its index entries and FTS rows, its import_items row and index entry.
    // Migration 0042: each relation value of the batch is one relation_refs entry more (14.4 measured).
    expect(r.written / 13).toBeLessThan(15);
    // A page also writes Plan 7's `pages_recent` index entry (P7-R80, P7-R84: one more row per page write;
    // rows are not in it): about 15 a page since the Plan 7 merge.
    expect(p.written / 13).toBeLessThan(16);
  });
});

describe('the batch answer', () => {
  it('reports rows written, subrequests and wall time', async () => {
    const a = await batch([pageRec(uuid(), { kind: 'teamspace', id: TS })]);
    expect(a.rows_written).toBeGreaterThan(0);
    expect(a.subrequests).toBeGreaterThanOrEqual(2);
    expect(typeof a.wall_ms).toBe('number');
  });
});

describe('review round 1', () => {
  /** A person as the import maps them (Task 2: `users.source`), or a placeholder, a pending or a disabled account. */
  async function person(kind: 'mapped' | 'placeholder' | 'pending' | 'disabled' | 'ordinary'): Promise<string> {
    const id = uuid();
    const notion = uuid();
    const email = kind === 'placeholder' ? `notion-${notion}@placeholder.invalid` : `${kind}-${id.slice(0, 8)}@ernation.test`;
    await e.DB.prepare(
      `INSERT INTO users (id, email, name, role, created_at, status, disabled_at, placeholder, source) VALUES (?1, ?2, ?3, 'member', ?4, ?5, ?6, ?7, ?8)`,
    ).bind(id, email, `Kişi ${kind}`, Date.now(), kind === 'pending' ? 'pending' : 'active', kind === 'placeholder' || kind === 'disabled' ? Date.now() : null,
      kind === 'placeholder' ? 1 : 0, kind === 'ordinary' ? null : `notion:${notion}`).run();
    return id;
  }
  const grantsOf = async (acl: string) =>
    (await e.DB.prepare('SELECT principal, level FROM acl_grants WHERE acl_id = ? ORDER BY principal').bind(acl).all()).results;

  it('F1: a teamspace mapped as existing is never rewritten: a changed existing record leaves it, a switch to new is refused 409', async () => {
    const hq = await createTeamspace(owner, 'Yönetim', 'private');
    const source = uuid();
    const rec = { kind: 'teamspace', id: hq, source_id: source, mode: 'existing', name: 'Yönetim', icon: null, access: 'private', is_default: false, members: [], hash: h() };
    expect((await batch([rec])).applied).toBe(1);
    const row = await e.DB.prepare('SELECT * FROM teamspaces WHERE id = ?').bind(hq).first();
    const grants = await grantsOf(`t:${hq}`);
    const member = await person('mapped');
    const changed = await batch([{ ...rec, name: 'Başka ad', access: 'open', members: [{ user: member, role: 'owner' }], hash: h() }]);
    expect(changed.applied).toBe(1);
    expect(await e.DB.prepare('SELECT * FROM teamspaces WHERE id = ?').bind(hq).first()).toEqual(row);
    expect(await grantsOf(`t:${hq}`)).toEqual(grants);
    // Mapped members are added, as members (never owners of a teamspace the import did not make).
    expect(await e.DB.prepare('SELECT role FROM teamspace_members WHERE teamspace_id = ?1 AND user_id = ?2').bind(hq, member).first()).toEqual({ role: 'member' });
    const switched = await batch([{ ...rec, mode: 'new', name: 'x', access: 'open', hash: h() }]);
    expect(switched.results[0]).toMatchObject({ status: 'refused', code: 'import_target_exists' });
    // A second record mapping it as new is refused as well.
    const other = await batch([{ ...rec, source_id: uuid(), mode: 'new', name: 'x', access: 'open', hash: h() }]);
    expect(other.results[0]).toMatchObject({ status: 'refused', code: 'import_target_exists' });
    expect(await e.DB.prepare('SELECT * FROM teamspaces WHERE id = ?').bind(hq).first()).toEqual(row);
    expect(await grantsOf(`t:${hq}`)).toEqual(grants);
  });

  it('F2: an option given by name resolves to its id; an unknown name refuses the batch 400 naming the record and property, and never 500s', async () => {
    const [x, y] = [uuid(), uuid()];
    const ok = await batch([rowRec(x, GOREVLER, 'Adıyla', { durum: { name: 'Sürüyor' } }, { position: 'b81' })]);
    expect(ok.applied, JSON.stringify(ok.results)).toBe(1);
    expect(JSON.parse((await pageRow(x))!.props)).toEqual({ durum: SURUYOR });
    const res = await post(ndjson([rowRec(uuid(), GOREVLER, 'İyi', {}, { position: 'b82' }), rowRec(y, GOREVLER, 'Kötü', { durum: { name: 'Arşiv' } }, { position: 'b83' })]));
    expect(res.status).toBe(400);
    expect((await res.json()) as Rec).toMatchObject({ code: 'invalid_import_record', params: { record: y, property: 'Durum' } });
    expect(await pageRow(y)).toBeNull();
  });

  it('F3: a teamspace with 45 members fits one batch (members are chunked, the estimate counts statements)', async () => {
    const members = [];
    for (let i = 0; i < 45; i++) members.push({ user: await person('mapped'), role: 'member' });
    const id = uuid();
    const a = await batch([teamspaceRec(id, { name: 'Kalabalık', members })]);
    expect(a.results[0]?.status, JSON.stringify(a.results)).toBe('applied');
    expect(await count('SELECT COUNT(*) AS n FROM teamspace_members WHERE teamspace_id = ?', id)).toBe(45);
  });

  it('F4: a page or row under a trashed parent is inserted trashed with its parent', async () => {
    const [p, child, db, r] = [uuid(), uuid(), uuid(), uuid()];
    await batch([pageRec(p, { kind: 'teamspace', id: TS }, { title: 'Arşivlenen' }), dbRec(db, { kind: 'teamspace', id: TS }, 'Arşiv tablosu', [], { position: 'b90' })]);
    await batch([{ kind: 'trash', id: p, hash: h() }, { kind: 'trash', id: db, hash: h() }]);
    const at = (await pageRow(p))!.trashed_at;
    const a = await batch([pageRec(child, { kind: 'page', id: p }, { title: 'Arşivdeki çocuk' }), rowRec(r, db, 'Arşivdeki satır')]);
    expect(a.applied).toBe(2);
    expect((await pageRow(child))!.trashed_at).toBe(at);
    expect((await pageRow(r))!.trashed_at).toBe((await pageRow(db))!.trashed_at);
  });

  it('F5: a body’s markdown and search text are made once, before the Workspace lock (with the line)', async () => {
    const { parseLines } = await import('../src/import/apply');
    const line = new TextEncoder().encode(JSON.stringify(pageRec(uuid(), { kind: 'teamspace', id: TS }, { content: [paragraph('Önce kilit dışında')] })));
    const [parsed] = parseLines([line]);
    expect(parsed!.body).toMatchObject({ cm: expect.stringContaining('Önce kilit dışında'), sb: expect.stringContaining('once kilit disinda') });
  });

  it('F7: people values are mapped people or placeholders; grants never go to pending or disabled accounts; unique numbers are unique', async () => {
    const [placeholder, ordinary, pending, disabled] = [await person('placeholder'), await person('ordinary'), await person('pending'), await person('disabled')];
    const ids = [uuid(), uuid(), uuid()];
    const a = await batch([
      rowRec(ids[0]!, GOREVLER, 'Yer tutucu', { kisi: [placeholder] }, { position: 'b84' }),
      rowRec(ids[1]!, GOREVLER, 'Sıradan kişi', { kisi: [ordinary] }, { position: 'b85' }),
      rowRec(ids[2]!, GOREVLER, 'Bilinmeyen kişi', { kisi: [uuid()] }, { position: 'b86' }),
    ]);
    expect(a.results.map((r) => [r.status, r.code])).toEqual([['applied', undefined], ['refused', 'invalid_import_record'], ['refused', 'invalid_import_record']]);
    const grant = (principal: string) => pageRec(uuid(), { kind: 'teamspace', id: TS }, { acl: { grants: [{ principal: `u:${principal}`, level: 'view' }] } });
    const g = await batch([grant(placeholder), grant(pending), grant(disabled)]);
    expect(g.results.map((r) => r.status)).toEqual(['applied', 'refused', 'refused']);
    // GRV-5 exists; a second one is refused, in the same batch too; a database without unique ids takes no number.
    const dup = await batch([
      rowRec(uuid(), GOREVLER, 'İkinci GRV-5', {}, { unique_num: 5, position: 'b87' }),
      rowRec(uuid(), GOREVLER, 'GRV-50', {}, { unique_num: 50, position: 'b88' }),
      rowRec(uuid(), GOREVLER, 'Yine GRV-50', {}, { unique_num: 50, position: 'b89' }),
      rowRec(uuid(), NOTLAR, 'Numaralı not', {}, { unique_num: 1 }),
    ]);
    expect(dup.results.map((r) => r.status)).toEqual(['refused', 'applied', 'refused', 'refused']);
  });

  it('F8: a data_source_id equal to another item’s key is refused and that item keeps its target', async () => {
    const db = uuid();
    const a = await batch([dbRec(db, { kind: 'teamspace', id: TS }, 'Çakışan kaynak', [], { data_source_id: HUB, position: 'b91' })]);
    expect(a.results[0]).toMatchObject({ status: 'refused', code: 'invalid_import_record' });
    expect(await e.DB.prepare('SELECT kind, target_id FROM import_items WHERE source_id = ?').bind(HUB).first()).toEqual({ kind: 'page', target_id: HUB });
    expect(await pageRow(db)).toBeNull();
  });

  it('F9: a changed record whose target is no longer the run’s is refused and its database row is untouched', async () => {
    const db = uuid();
    const rec = dbRec(db, { kind: 'teamspace', id: TS }, 'Elden çıkan', [], { position: 'b92' });
    await batch([rec]);
    await e.DB.prepare('UPDATE pages SET import_run = NULL WHERE id = ?').bind(db).run();
    const before = await e.DB.prepare('SELECT * FROM databases WHERE page_id = ?').bind(db).first();
    const a = await batch([{ ...rec, title: 'Değişti', next_unique_id: 99, inline: true, hash: h() }]);
    expect(a.results[0]).toMatchObject({ status: 'refused', code: 'import_target_exists' });
    expect(await e.DB.prepare('SELECT * FROM databases WHERE page_id = ?').bind(db).first()).toEqual(before);
  });

  it('F10: a changed parent moves the page, its inheriting subtree following its ACL', async () => {
    const [from, to, p, child] = [uuid(), uuid(), uuid(), uuid()];
    await batch([
      pageRec(from, { kind: 'teamspace', id: TS }, { title: 'Eski yer' }),
      pageRec(to, { kind: 'teamspace', id: TS }, { title: 'Yeni yer', acl: { grants: [{ principal: `u:${ayse.id}`, level: 'edit' }] } }),
    ]);
    const rec = pageRec(p, { kind: 'page', id: from }, { title: 'Taşınan' });
    await batch([rec, pageRec(child, { kind: 'page', id: p }, { title: 'Taşınanın çocuğu' })]);
    const a = await batch([{ ...rec, parent: { kind: 'page', id: to }, position: 'a3', hash: h() }]);
    expect(a.results[0]?.status, JSON.stringify(a.results)).toBe('applied');
    expect(await pageRow(p)).toMatchObject({ parent_id: to, parent_kind: 'page', acl_id: `c:${to}`, position: 'a3' });
    expect(await pageRow(child)).toMatchObject({ parent_id: p, acl_id: `c:${to}` });
    expect(await count(`SELECT COUNT(*) AS n FROM changes WHERE page_id = ?1 AND kind = 'move'`, p)).toBe(1);
  });

  it('F11: a favorite of a page its person cannot see reports skipped and is not stored', async () => {
    const page = uuid();
    await batch([pageRec(page, { kind: 'private', owner: ayse.id }, { title: 'Ayşe’nin gizlisi' })]);
    const rec = { kind: 'favorite', user: bora.id, page, position: 'a1', hash: h() };
    const a = await batch([rec]);
    expect(a.results[0]?.status).toBe('skipped');
    expect(await count('SELECT COUNT(*) AS n FROM favorites WHERE user_id = ?1 AND page_id = ?2', bora.id, page)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM import_items WHERE source_id = ?', `favorite:${bora.id}:${page}`)).toBe(0);
  });
});

describe('review round 2 (P8-R85)', () => {
  /** Runs `fn` with the Workspace DO's D1 wrapped: every bound parameter's UTF-8 size and the rows read are recorded. */
  async function probed<T>(fn: () => Promise<T>) {
    const n = { maxParam: 0, read: 0 };
    await runInDurableObject(workspaceStub(), (w: Workspace) => {
      const self = w as unknown as { env: Env };
      const real = self.env.DB;
      const enc = new TextEncoder();
      const wrap = (st: D1PreparedStatement): D1PreparedStatement => {
        const bind = st.bind.bind(st);
        return Object.assign(st, {
          bind: (...a: unknown[]) => {
            for (const x of a) if (typeof x === 'string') n.maxParam = Math.max(n.maxParam, enc.encode(x).byteLength);
            return wrap(bind(...a));
          },
        });
      };
      self.env = {
        ...self.env,
        DB: new Proxy(real, {
          get(t, k) {
            if (k === 'prepare') return (q: string) => wrap(t.prepare(q));
            if (k === 'batch') return async (stmts: D1PreparedStatement[]) => {
              const res = await t.batch(stmts);
              for (const r of res) n.read += r.meta.rows_read ?? 0;
              return res;
            };
            const v = Reflect.get(t, k);
            return typeof v === 'function' ? v.bind(t) : v;
          },
        }),
      };
    });
    try {
      return { out: await fn(), ...n };
    } finally {
      await runInDurableObject(workspaceStub(), (w: Workspace) => {
        const self = w as unknown as { env: Env };
        self.env = { ...self.env, DB: e.DB };
      });
    }
  }
  /** Sets a Workspace DO field for the duration of `fn`. */
  async function withField<T>(field: string, value: unknown, fn: () => Promise<T>): Promise<T> {
    const before = await runInDurableObject(workspaceStub(), (w: Workspace) => {
      const self = w as unknown as Record<string, unknown>;
      const was = self[field];
      self[field] = value;
      return was;
    });
    try {
      return await fn();
    } finally {
      await runInDurableObject(workspaceStub(), (w: Workspace) => {
        (w as unknown as Record<string, unknown>)[field] = before;
      });
    }
  }
  const grantsCount = (acl: string) => count('SELECT COUNT(*) AS n FROM acl_grants WHERE acl_id = ?', acl);
  const ascii = (n: number) => 'abcdefghij '.repeat(Math.ceil(n / 11)).slice(0, n);

  it('N1: a page refused for its body leaves no c: grants, and a record failing inside (internal) leaves nothing', async () => {
    const id = uuid();
    const a = await batch([pageRec(id, { kind: 'teamspace', id: TS }, { acl: { grants: [{ principal: `u:${ayse.id}`, level: 'edit' }] }, content: [paragraph(ascii(650_000))] })]);
    expect(a.results[0]).toMatchObject({ status: 'refused', code: 'invalid_import_record', params: { reason: 'content_too_large' } });
    expect(await grantsCount(`c:${id}`)).toBe(0);
    // The `internal` catch: the record's whole plan is dropped, the next record applies.
    const [bad, good] = [uuid(), uuid()];
    const b = await withField('importFault', bad, () => batch([
      pageRec(bad, { kind: 'teamspace', id: TS }, { acl: { grants: [{ principal: `u:${ayse.id}`, level: 'edit' }] } }),
      pageRec(good, { kind: 'teamspace', id: TS }),
    ]));
    expect(b.results.map((r) => [r.status, r.params?.reason])).toEqual([['refused', 'internal'], ['applied', undefined]]);
    expect(await pageRow(bad)).toBeNull();
    expect(await grantsCount(`c:${bad}`)).toBe(0);
    expect(await count('SELECT COUNT(*) AS n FROM import_items WHERE source_id = ?', bad)).toBe(0);
    expect(await pageRow(good)).not.toBeNull();
  });

  it('N2: a move under its own descendant at any depth is refused 400 import_move_cycle, every time', async () => {
    const [a, b, c] = [uuid(), uuid(), uuid()];
    const recA = pageRec(a, { kind: 'teamspace', id: TS }, { title: 'Dede' });
    await batch([recA]);
    await batch([pageRec(b, { kind: 'page', id: a }, { title: 'Baba' })]);
    await batch([pageRec(c, { kind: 'page', id: b }, { title: 'Torun' })]);
    const moved = { ...recA, parent: { kind: 'page', id: c }, hash: h() };
    for (let i = 0; i < 2; i++) {
      const out = await batch([moved]);
      expect(out.results[0]).toMatchObject({ status: 'refused', code: 'import_move_cycle', params: { record: a } });
    }
    expect(await pageRow(a)).toMatchObject({ parent_id: TS, parent_kind: 'teamspace' });
  });

  it('N2: a page moved under a trashed parent goes to the trash with it', async () => {
    const [bin, p] = [uuid(), uuid()];
    const rec = pageRec(p, { kind: 'teamspace', id: TS }, { title: 'Çöpe taşınan' });
    await batch([pageRec(bin, { kind: 'teamspace', id: TS }, { title: 'Çöp kutusu' }), rec]);
    await batch([{ kind: 'trash', id: bin, hash: h() }]);
    const out = await batch([{ ...rec, parent: { kind: 'page', id: bin }, hash: h() }]);
    expect(out.results[0]?.status).toBe('applied');
    expect((await pageRow(p))!.trashed_at).toBe((await pageRow(bin))!.trashed_at);
  });

  it('N3: a changed record of a trashed row stays out of the table (the cache takes it as trashed)', async () => {
    const r = uuid();
    const rec = rowRec(r, NOTLAR, 'Çöpteki satır');
    await batch([rec]);
    await query(owner, NOTLAR, {});
    await batch([{ kind: 'trash', id: r, hash: h() }]);
    expect((await query(owner, NOTLAR, {})).rows.map((x: any) => x.id)).not.toContain(r);
    expect((await batch([{ ...rec, title: 'Çöpteki satır 2', hash: h() }])).results[0]?.status).toBe('applied');
    expect((await query(owner, NOTLAR, {})).rows.map((x: any) => x.id)).not.toContain(r);
  });

  it('N4: an existing page whose new body is too large is refused content_too_large, every time', async () => {
    const id = uuid();
    const rec = pageRec(id, { kind: 'teamspace', id: TS }, { title: 'Büyüyecek' });
    await batch([rec]);
    const grown = { ...rec, content: [paragraph(ascii(650_000))], hash: h() };
    for (let i = 0; i < 2; i++) expect((await batch([grown])).results[0]).toMatchObject({ status: 'refused', params: { reason: 'content_too_large' } });
  });

  it('N5: a maximum-size batch binds no parameter over 1 MB (inserts and the body compare)', async () => {
    await withField('importTakeBytes', 2_000_000, async () => {
      // Five medium pages (one shared insert parameter before the fix) and one page near the row limit.
      const medium = Array.from({ length: 5 }, () => pageRec(uuid(), { kind: 'teamspace', id: TS }, { content: [paragraph(ascii(80_000))] }));
      const large = pageRec(uuid(), { kind: 'teamspace', id: TS }, { content: [paragraph(ascii(520_000))] });
      const first = await probed(() => batch([...medium, large]));
      expect(first.out.applied, JSON.stringify(first.out.results.map((r) => r.params))).toBe(6);
      expect(first.maxParam).toBeLessThanOrEqual(1_000_000);
      // The same pages again with bodies near 2 MB in all: every changed body is compared with D1's.
      const grown = [...medium.slice(0, 3), large].map((r) => ({ ...r, content: [paragraph(ascii(440_000))], hash: h() }));
      expect(ndjson(grown).length).toBeGreaterThan(1_750_000);
      const second = await probed(() => post(ndjson(grown)));
      expect(second.out.status).toBe(200);
      expect(second.maxParam).toBeLessThanOrEqual(1_000_000);
      expect(((await second.out.json()) as Answer).results.every((r) => r.status === 'applied' || r.status === 'deferred')).toBe(true);
    });
  });

  it('R2-1: bytesOf is the exact UTF-8 size (ASCII, Turkish, CJK, emoji, lone surrogates)', async () => {
    const { bytesOf } = await import('../src/import/apply');
    for (const text of ['', 'abc', 'çğıöşü İ', '漢字かな', '😀👍🏽', 'a\ud800b', '\udc00', 'x😀漢ç'.repeat(1000)]) {
      expect(bytesOf(text), text.slice(0, 12)).toBe(new TextEncoder().encode(text).byteLength);
    }
  });

  for (const [script, char, length] of [['CJK (3 bytes)', '漢', 60_000], ['emoji (4 bytes)', '😀', 30_000]] as const) {
    it(`R2-1: pages of ${script} text are packed by UTF-8 bytes: no bound parameter over 900 KB`, async () => {
      await withField('importTakeBytes', 2_000_000, async () => {
        const pages = Array.from({ length: 3 }, () => pageRec(uuid(), { kind: 'teamspace', id: TS }, { content: [paragraph(char.repeat(length))] }));
        const p = await probed(() => batch(pages));
        expect(p.out.applied, JSON.stringify(p.out.results.map((r) => r.params))).toBe(3);
        expect(p.maxParam).toBeLessThanOrEqual(900_000);
        expect(JSON.parse((await pageRow((pages[2] as { id: string }).id))!.content_json)[0].content[0].text).toBe(char.repeat(length));
      });
    });
  }

  it('N6: a move counts its statements: a batch that cannot hold them defers the move', async () => {
    const p = uuid();
    const rec = pageRec(p, { kind: 'teamspace', id: TS }, { title: 'Sığmayan taşıma' });
    await batch([rec]);
    const target = uuid();
    await batch([pageRec(target, { kind: 'teamspace', id: TS }, { title: 'Hedef' })]);
    const rows = Array.from({ length: 12 }, () => rowRec(uuid(), NOTLAR, 'Dolgu'));
    const movedRec = { ...rec, parent: { kind: 'page', id: target }, hash: h() };
    const out = await batch([...rows, movedRec]);
    expect(out.results.at(-1)?.status).toBe('deferred');
    expect(out.applied).toBe(12);
    expect((await batch([movedRec])).results[0]?.status).toBe('applied');
    expect((await pageRow(p))!.parent_id).toBe(target);
  });

  it('N7: the F29 cap fires by default (records past 1 MB of a call are deferred)', async () => {
    const pages = Array.from({ length: 4 }, () => pageRec(uuid(), { kind: 'teamspace', id: TS }, { content: [paragraph(ascii(340_000))] }));
    const out = await batch(pages);
    expect(out.results.map((r) => r.status)).toEqual(['applied', 'applied', 'applied', 'deferred']);
  });

  it('F12: an unknown select or multi-select option name refuses the batch naming the property; a known name resolves', async () => {
    const db = uuid();
    const [kitap, mavi] = [opt(), opt()];
    await batch([dbRec(db, { kind: 'teamspace', id: TS }, 'Seçimler', [
      { id: 'tur', type: 'select', name: 'Tür', config: { options: [{ id: kitap, name: 'Kitap', color: 'default' }] } },
      { id: 'etiket', type: 'multi_select', name: 'Etiketler', config: { options: [{ id: mavi, name: 'Mavi', color: 'blue' }] } },
    ], { position: 'b93' })]);
    const ok = uuid();
    expect((await batch([rowRec(ok, db, 'Bilinen', { tur: { name: 'Kitap' }, etiket: [{ name: 'Mavi' }] })])).applied).toBe(1);
    expect(JSON.parse((await pageRow(ok))!.props)).toEqual({ tur: kitap, etiket: [mavi] });
    for (const [props, property] of [[{ tur: { name: 'Dergi' } }, 'Tür'], [{ etiket: [{ name: 'Mavi' }, { name: 'Yok' }] }, 'Etiketler']] as const) {
      const id = uuid();
      const res = await post(ndjson([rowRec(id, db, 'Bilinmeyen', props)]));
      expect(res.status).toBe(400);
      expect((await res.json()) as Rec).toMatchObject({ code: 'invalid_import_record', params: { record: id, property } });
      expect(await pageRow(id)).toBeNull();
    }
  });

  it('F12: a second move and a second own-ACL share in one batch come back deferred and apply when sent again', async () => {
    const [x, y, to, s1, s2] = [uuid(), uuid(), uuid(), uuid(), uuid()];
    const recs = [x, y].map((id) => pageRec(id, { kind: 'teamspace', id: TS }, { title: 'Taşınacak' }));
    await batch([...recs, pageRec(to, { kind: 'teamspace', id: TS }, { title: 'Yeni ev' }), pageRec(s1, { kind: 'teamspace', id: TS }), pageRec(s2, { kind: 'teamspace', id: TS })]);
    const moves = recs.map((r) => ({ ...r, parent: { kind: 'page', id: to }, hash: h() }));
    expect((await batch(moves)).results.map((r) => r.status)).toEqual(['applied', 'deferred']);
    expect((await batch([moves[1]])).results[0]?.status).toBe('applied');
    expect((await pageRow(y))!.parent_id).toBe(to);
    const shares = [s1, s2].map((page) => ({ kind: 'share', page, grants: [{ principal: `u:${bora.id}`, level: 'view' }], hash: h() }));
    expect((await batch(shares)).results.map((r) => r.status)).toEqual(['applied', 'deferred']);
    expect((await batch([shares[1]])).results[0]?.status).toBe('applied');
    expect((await pageRow(s2))!.acl_id).toBe(`c:${s2}`);
  });

  it('F12: GET /api/import/status counts mapped existing teamspaces with the teamspaces', async () => {
    const ops = await createTeamspace(owner, 'Operasyon', 'open');
    expect((await batch([{ kind: 'teamspace', id: ops, source_id: uuid(), mode: 'existing', name: 'Operasyon', icon: null, access: 'open', is_default: false, members: [], hash: h() }])).applied).toBe(1);
    const res = await SELF.fetch(`${ORIGIN}/api/import/status`, { headers: { authorization: `Bearer ${key}` } });
    expect(res.status).toBe(200);
    const want = await count(`SELECT COUNT(*) AS n FROM import_items WHERE run_id = ?1 AND kind IN ('teamspace', 'teamspace_existing')`, run);
    expect(await count(`SELECT COUNT(*) AS n FROM import_items WHERE run_id = ?1 AND kind = 'teamspace_existing'`, run)).toBeGreaterThan(0);
    expect(((await res.json()) as { counts: { teamspaces: number } }).counts.teamspaces).toBe(want);
  });

  it('F12 (quota): a batch reads only the items it names, not every item of the run (run-targets read keeps +run_id)', async () => {
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
       INSERT INTO import_items (source_id, kind, target_id, hash, run_id, at) SELECT 'yuk-' || i, 'row', 'yuk-' || i, 'h', ?1, 0 FROM n`,
    ).bind(run).run();
    const p = await probed(() => batch([pageRec(uuid(), { kind: 'teamspace', id: TS })]));
    expect(p.out.applied).toBe(1);
    expect(p.read).toBeLessThan(300);
  });
});

// Plan 7's template rule (P7-R68, P7-R88) is a token caller's: an access token's or an AI
// connection's (`callerOf` marks them `noTemplates`). The import key is neither: its routes take no
// AuthUser and `Workspace.importBatch` runs under the plain lock, so a run's content that reads as
// template content (here a database stamped under a template) still takes the import's own writes.
describe('the import key is no token caller (Plan 7 + Plan 8 merge)', () => {
  it('a batch and the values read reach a run database marked as template content', async () => {
    const mark = async (v: 0 | 1) => {
      await e.DB.prepare('UPDATE pages SET under_template = ? WHERE id = ?').bind(v, NOTLAR).run();
      await runInDurableObject(workspaceStub(), (w: Workspace) => {
        const d = w.cache.get(NOTLAR);
        if (d) d.page.under_template = v;
      });
    };
    await mark(1);
    try {
      const id = uuid();
      const a = await batch([rowRec(id, NOTLAR, 'Şablon altındaki not')]);
      expect(statusOf(a, id)?.status, JSON.stringify(a.results)).toBe('applied');
      expect((await pageRow(id))?.import_run).toBe(run);
      const values = await SELF.fetch(`${ORIGIN}/api/import/values/${NOTLAR}`, { headers: { authorization: `Bearer ${key}` } });
      expect(values.status, await values.clone().text()).toBe(200);
      expect(((await values.json()) as { rows: { id: string }[] }).rows.map((r) => r.id)).toContain(id);
    } finally {
      await mark(0);
    }
  });
});

// Task 3b (P8-R79): Plan 8 sits on Plans 6 and 7. The import writes what their page writers write:
// Plan 7's `databases.data_source_id` (the Notion data source id), Plan 6's `page_links` (the
// backlinks of the pages an imported body links to) and its search index (`search_acl` is the page's
// ACL, generated; the import writes the title, body and value text it indexes).
describe('Task 3b: Plan 6 and Plan 7 columns (P8-R79)', () => {
  const mention = (page: string) => ({ id: uuid(), type: 'paragraph', props: {}, content: [{ type: 'mention', props: { kind: 'page', id: page } }], children: [] });

  it('a database keeps Notion’s data source id in databases.data_source_id, and /v1 finds the database by it', async () => {
    const d = await e.DB.prepare('SELECT data_source_id FROM databases WHERE page_id = ?').bind(GOREVLER).first<{ data_source_id: string | null }>();
    expect(d?.data_source_id).toBe(fixture.gorevler.data_source_id);
    // A data source id equal to the database id is stored as NULL (Plan 7: NULL = the database's own id).
    const same = uuid();
    expect((await batch([dbRec(same, { kind: 'teamspace', id: TS }, 'Aynı kimlik', [], { data_source_id: same, position: 'bC0' })])).applied).toBe(1);
    expect(await e.DB.prepare('SELECT data_source_id FROM databases WHERE page_id = ?').bind(same).first('data_source_id')).toBeNull();
    const token = await mintToken(owner);
    const res = await SELF.fetch(`${ORIGIN}/v1/data_sources/${fixture.gorevler.data_source_id}`, { headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03' } });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as { id: string; parent: { database_id: string } }).parent.database_id).toBe(GOREVLER);
  });

  it('an imported body’s page mentions are its backlinks, a target loaded in a later batch included', async () => {
    const [target, early, row, later] = [uuid(), uuid(), uuid(), uuid()];
    await batch([pageRec(target, { kind: 'teamspace', id: TS }, { title: 'Hedef sayfa', position: 'bC1' })]);
    // A page and a row that link to the target, and a page linking to one that arrives later.
    const a = await batch([
      pageRec(early, { kind: 'teamspace', id: TS }, { title: 'Bağlayan', position: 'bC2', content: [mention(target)] }),
      rowRec(row, NOTLAR, 'Bağlayan satır', {}, { content: [mention(target)] }),
      pageRec(uuid(), { kind: 'teamspace', id: TS }, { title: 'İleri bağ', position: 'bC3', content: [mention(later)] }),
    ]);
    expect(a.applied, JSON.stringify(a.results)).toBe(3);
    const links = await e.DB.prepare('SELECT from_id FROM page_links WHERE to_id = ? ORDER BY from_id').bind(target).all<{ from_id: string }>();
    expect(links.results.map((l) => l.from_id)).toEqual([early, row].sort());
    const res = await send('GET', `/api/pages/${target}/backlinks`, owner);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(JSON.stringify(await json(res))).toContain(early);
    expect(((await json(await send('GET', `/api/pages/${target}`, owner))).page.backlinks as { mode: string; count: number })).toMatchObject({ mode: 'popover', count: 2 });
    // The page linked before it existed shows its backlink once it is loaded.
    await batch([pageRec(later, { kind: 'teamspace', id: TS }, { title: 'Sonra gelen', position: 'bC4' })]);
    expect(((await json(await send('GET', `/api/pages/${later}`, owner))).page.backlinks as { count: number }).count).toBe(1);
  });

  it('imported titles, bodies and row values are searchable by people who can see them, and only by them', async () => {
    const word = `kelime${hex(4)}`;
    const [pub, priv, row] = [uuid(), uuid(), uuid()];
    const a = await batch([
      pageRec(pub, { kind: 'teamspace', id: TS }, { title: `Açık ${word}`, position: 'bC5' }),
      pageRec(priv, { kind: 'private', owner: ayse.id }, { title: 'Ayşe’nin gizlisi', content: [paragraph(`gizli ${word}`)], position: 'bC6' }),
      rowRec(row, GOREVLER, 'Arama satırı', { puan: 7 }),
    ]);
    expect(a.applied, JSON.stringify(a.results)).toBe(3);
    const found = async (who: Who, q: string) => JSON.stringify(await json(await send('POST', '/api/search', who, { q })));
    expect(await found(owner, word)).toContain(pub);
    expect(await found(owner, word)).not.toContain(priv);
    expect(await found(ayse, word)).toContain(priv);
    expect(await found(bora, word)).not.toContain(priv);
    expect(await found(bora, 'Arama satırı')).toContain(row);
    expect(await e.DB.prepare('SELECT search_acl FROM pages WHERE id = ?').bind(priv).first('search_acl')).toBe(`p${ayse.id.replace(/-/g, '')}`);
  });
});

// Plan 7 Task 9b at the plan-07-api merge: Task 10's CLI sends a database's description and self
// two-way relations with distinct partner properties; the import key's own batch writes both.
describe('descriptions and self pairs from the import (Plan 7 Task 9b)', () => {
  const descOf = async (id: string) => e.DB.prepare('SELECT description FROM databases WHERE page_id = ?').bind(id).first<string | null>('description');
  it('a database record writes its description; a changed record replaces it; a malformed one is refused', async () => {
    const id = uuid();
    const desc = [{ type: 'text', text: 'Açıklamalı tablo', styles: {} }];
    const a = await batch([dbRec(id, { kind: 'teamspace', id: TS }, 'Açıklamalı', [], { position: 'b30', description: desc })]);
    expect(statusOf(a, id)?.status, JSON.stringify(a.results)).toBe('applied');
    expect(JSON.parse((await descOf(id))!)).toEqual(desc);
    const next = [{ type: 'text', text: 'Yeni açıklama', styles: {} }];
    const b = await batch([dbRec(id, { kind: 'teamspace', id: TS }, 'Açıklamalı', [], { position: 'b30', description: next })]);
    expect(statusOf(b, id)?.status, JSON.stringify(b.results)).toBe('applied');
    expect(JSON.parse((await descOf(id))!)).toEqual(next);
    const bad = uuid();
    const c = await batch([dbRec(bad, { kind: 'teamspace', id: TS }, 'Bozuk', [], { position: 'b31', description: 'düz metin' })]);
    expect(statusOf(c, bad)).toMatchObject({ status: 'refused', code: 'invalid_import_record' });
  });

  it('a schemas record with a self two-way relation and a distinct partner property applies', async () => {
    const id = uuid();
    expect((await batch([dbRec(id, { kind: 'teamspace', id: TS }, 'Bağımlılıklar', [], { position: 'b32' })])).applied).toBe(1);
    const out = await batch([{
      kind: 'schemas', id: `schemas:${id}`, hash: h(),
      schemas: [{ db: id, schema: { properties: [
        { id: 'title', type: 'title', name: 'Ad' },
        { id: 'once', type: 'relation', name: 'Bağımlı Olduğu', config: { target: id, partner: 'sonra' } },
        { id: 'sonra', type: 'relation', name: 'Bunu Bekleyen', config: { target: id, partner: 'once' } },
      ], sub_items: null }, views: [table()] }],
    }]);
    expect(out.results[0]?.status, JSON.stringify(out.results)).toBe('applied');
    const schema = JSON.parse((await e.DB.prepare('SELECT schema FROM databases WHERE page_id = ?').bind(id).first<string>('schema'))!);
    expect(schema.properties.filter((p: any) => p.type === 'relation').map((p: any) => [p.id, p.config.partner])).toEqual([['once', 'sonra'], ['sonra', 'once']]);
  });
});
