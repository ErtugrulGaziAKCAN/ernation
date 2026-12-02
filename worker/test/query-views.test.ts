import { encodeCursor } from '@ernation/shared';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import type { FullView, Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { dbHelpers, json, ops, pid, query as dbQuery, queryRaw, refusal, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { call } from './mcp-helpers';

// Queries with views (Plan 5 Task 2): in-view search, bottom and per-group calculations, the view's
// group settings, per-group paging (board columns), linked views' view sets, chart group caps,
// 500-row `ids` reads and the names of people the reader cannot list. Everything runs on the
// reader's masked rows (F5): a hidden row, a hidden related page and a restricted formula count
// nowhere and match nothing.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
/** A guest: may list only the people on the grants of pages they can see (dan is not one of them). */
let misafir: Who;
let dan: Who;
let ts = '';
const DAN_NAME = 'Dan Deniz';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@gorunum-sorgu.test');
  ali = await newUser(owner, 'ali@gorunum-sorgu.test', 'member');
  bea = await newUser(owner, 'bea@gorunum-sorgu.test', 'member');
  can = await newUser(owner, 'can@gorunum-sorgu.test', 'member');
  misafir = await newUser(owner, 'misafir@gorunum-sorgu.test', 'guest');
  dan = await newUser(owner, 'dan-eposta@gorunum-sorgu.test', 'member');
  // A name that does not hold the email (newUser names people after their email).
  await e.DB.prepare('UPDATE users SET name = ?1 WHERE id = ?2').bind(DAN_NAME, dan.id).run();
  ts = await createTeamspace(owner, 'Görünüm sorgu alanı', 'closed');
});

const { pageFor, newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

type Computed = { t: string; v?: unknown; code?: string };
type Answer = {
  version: number;
  total: number;
  rows: { id: string; title: string; values: Record<string, any>; group?: string; sub_group?: string }[];
  groups?: { key: string; count: number; calculations?: Record<string, Computed>; next_cursor?: string | null }[];
  groups_truncated?: true;
  calculations: Record<string, Computed>;
  people: Record<string, string>;
  next_cursor: string | null;
};
const query = (who: Who, db: string, body: Record<string, unknown> = {}) => dbQuery<Answer>(who, db, body);
const n = (v: number) => ({ t: 'number', v });

async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

/** `count` rows inserted straight into D1 (the DO catches up at its next read): `values(i)` is each row's props. */
async function bulkRows(db: string, count: number, values: (i: number) => Record<string, unknown> = () => ({})): Promise<void> {
  const list = Array.from({ length: count }, (_, i) => ({ id: crypto.randomUUID(), title: `Satır ${i}`, position: `a${String(i).padStart(4, '0')}`, props: JSON.stringify(values(i)) }));
  for (let i = 0; i < list.length; i += 200) {
    await e.DB.prepare(
      `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, position, created_by, created_at, edited_by, edited_at, props)
       SELECT j.value ->> '$.id', d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, j.value ->> '$.title', lower(j.value ->> '$.title'), '',
              j.value ->> '$.position', ?2, ?3, ?2, ?3, j.value ->> '$.props'
       FROM json_each(?4) j, pages d WHERE d.id = ?1`,
    ).bind(db, ali.id, Date.now(), JSON.stringify(list.slice(i, i + 200))).run();
  }
}

/** Adds a view to a database's set; the new view. */
async function addView(who: Who, db: string, view: Record<string, unknown>): Promise<FullView> {
  const res = await send('PATCH', `/api/databases/${db}/views`, who, { ops: [{ op: 'add', view: { type: 'table', name: 'Görünüm', ...view } }] });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await json(res)).views as FullView[]).at(-1)!;
}

/** A request through the real Worker with its D1 calls and DO calls counted. */
async function measured(path: string, who: Who, body: unknown) {
  const counting = countingDb(e.DB);
  let doCalls = 0;
  const ns = new Proxy(e.WORKSPACE, {
    get(target, prop) {
      if (prop === 'get') {
        return (id: DurableObjectId) => new Proxy(target.get(id), {
          get(stub, m) {
            const v = Reflect.get(stub, m);
            return typeof v === 'function' ? (...args: unknown[]) => (doCalls++, Reflect.apply(v as (...a: unknown[]) => unknown, stub, args)) : v;
          },
        });
      }
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(ORIGIN + path, { method: 'POST', headers: { cookie: who.cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    { ...env, DB: counting.db, WORKSPACE: ns } as never,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { res, calls: counting.calls(), doCalls };
}

describe('calculations, search and group settings', () => {
  it("a query with view_id applies the view's calculations over all 250 rows, not the first page", async () => {
    const { id: db, schema } = await newDb(ali, 'Hesaplar', [{ name: 'Sayı', type: 'number' }]);
    const sayi = pid(schema, 'Sayı');
    await bulkRows(db, 250, (i) => ({ [sayi]: i }));
    const view = await addView(ali, db, { calculations: { [sayi]: 'sum', title: 'count' } });
    const got = await query(ali, db, { view_id: view.id, page_size: 100 });
    expect(got.rows).toHaveLength(100);
    expect(got.total).toBe(250);
    expect(got.calculations).toEqual({ [sayi]: n(31125), title: n(250) });
    // The input's calculations replace the view's; none at all is an empty object.
    expect((await query(ali, db, { view_id: view.id, calculations: { [sayi]: 'max' } })).calculations).toEqual({ [sayi]: n(249) });
    expect((await query(ali, db, { page_size: 1 })).calculations).toEqual({});
    // A filter narrows them; a function that does not fit the property is refused.
    expect((await query(ali, db, { view_id: view.id, filter: { property: sayi, condition: 'less_than', value: 10 } })).calculations).toEqual({ [sayi]: n(45), title: n(10) });
    expect(await refusal(await queryRaw(ali, db, { calculations: { [sayi]: 'checked' } }))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await queryRaw(ali, db, { calculations: { yok: 'count' } }))).toEqual({ status: 400, code: 'invalid_request' });
  });

  it('calculations, search and group counts ignore a hidden row, a hidden related page and a restricted formula', async () => {
    const { id: projeler } = await newDb(ali, 'Projeler (gizli)', [], [[bea, 'view']]);
    const [acik, gizli] = await rows(ali, projeler, [{ title: 'Açık Proje' }, { title: 'Gizli Proje' }]);
    await ownAcl(gizli!.id, [[ali, 'full']]);
    const { id: db } = await newDb(ali, 'Görevler (gizli)', [{ name: 'Puan', type: 'number' }], [[bea, 'view']]);
    const s1 = await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]);
    const proje = pid(s1, 'Proje');
    const s2 = await ops(ali, db, [{ op: 'add', property: { name: 'Birleşik', type: 'formula', config: { expression: 'prop("Proje").map(current.format()).join("|")' } } }]);
    const birlesik = pid(s2, 'Birleşik');
    const puan = pid(s2, 'Puan');
    const made = await rows(ali, db, [
      { title: 'Görev 1', values: { [puan]: 1, [proje]: [acik!.id] } },
      { title: 'Görev 2', values: { [puan]: 2, [proje]: [acik!.id, gizli!.id] } },
      { title: 'Görev 3', values: { [puan]: 3, [proje]: [gizli!.id] } },
      { title: 'Gizli görev', values: { [puan]: 100, [proje]: [acik!.id] } },
    ]);
    await ownAcl(made[3]!.id, [[ali, 'full']]);
    const body = {
      calculations: { [puan]: 'sum', [proje]: 'unique', [birlesik]: 'empty' },
      group_by: { property: proje },
    };

    // The owner of both: every row, both projects, no restricted value.
    const mine = await query(ali, db, body);
    expect(mine.calculations).toEqual({ [puan]: n(106), [proje]: n(2), [birlesik]: n(0) });
    expect(mine.groups!.map((g) => [g.key, g.count, g.calculations![puan]])).toEqual([[acik!.id, 3, n(103)], [gizli!.id, 2, n(5)]]);
    expect((await query(ali, db, { search: 'gizli' })).total).toBe(3);

    // A member: no hidden row, no hidden project, the formulas that read it restricted (empty).
    const res = await queryRaw(bea, db, body);
    const text = await res.text();
    for (const secret of [gizli!.id, 'Gizli Proje', made[3]!.id, 'Gizli görev']) expect(text).not.toContain(secret);
    const hers = JSON.parse(text) as Answer;
    expect(hers.total).toBe(3);
    expect(hers.calculations).toEqual({ [puan]: n(6), [proje]: n(1), [birlesik]: n(2) });
    // Görev 3's only project is hidden from her: it is in the empty group.
    expect(hers.groups!.map((g) => [g.key, g.count, g.calculations])).toEqual([
      [acik!.id, 2, { [puan]: n(3), [proje]: n(1), [birlesik]: n(1) }],
      ['', 1, { [puan]: n(3), [proje]: n(0), [birlesik]: n(1) }],
    ]);
    // The search finds neither the hidden project's title (relation or formula text) nor the hidden row.
    const searched = await queryRaw(bea, db, { search: 'gizli', calculations: { [puan]: 'sum' }, group_by: { property: proje } });
    const searchedText = await searched.text();
    expect(JSON.parse(searchedText)).toMatchObject({ total: 0, rows: [], calculations: { [puan]: n(0) }, groups: [] });
    expect(searchedText).not.toContain(gizli!.id);
    expect((await query(bea, db, { search: 'açık' })).rows.map((r) => r.title)).toEqual(['Görev 1', 'Görev 2']);
  });

  it('a stored filter or group key naming a hidden page answers exactly as one naming no page (P5-R12)', async () => {
    const { id: projeler } = await newDb(ali, 'Projeler (R12)', [], [[bea, 'view']]);
    const [acik, gizli] = await rows(ali, projeler, [{ title: 'Açık' }, { title: 'Kapalı' }]);
    await ownAcl(gizli!.id, [[ali, 'full']]);
    const { id: db } = await newDb(ali, 'Görevler (R12)', [{ name: 'Puan', type: 'number' }], [[bea, 'view']]);
    const s = await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]);
    const [proje, puan] = [pid(s, 'Proje'), pid(s, 'Puan')];
    await rows(ali, db, [
      { title: 'Bir', values: { [puan]: 1, [proje]: [acik!.id] } },
      { title: 'İki', values: { [puan]: 2, [proje]: [acik!.id, gizli!.id] } },
      { title: 'Üç', values: { [puan]: 3, [proje]: [gizli!.id] } },
      { title: 'Dört', values: { [puan]: 4 } },
    ]);
    const missing = crypto.randomUUID();
    const viewOf = (id: string) => ({
      filter: { or: [{ property: proje, condition: 'contains', value: id }, { property: puan, condition: 'greater_than', value: 1 }] },
      sorts: [{ property: puan, direction: 'descending' }],
      group_by: { property: proje },
      group_settings: { hidden: [id], hide_empty: false, sort: 'manual', manual: [id, acik!.id], colored: true },
      calculations: { [puan]: 'sum', [proje]: 'count_values' },
    });
    const stored = await addView(ali, db, viewOf(gizli!.id));
    const none = await addView(ali, db, viewOf(missing));
    const notContains = await addView(ali, db, { filter: { property: proje, condition: 'does_not_contain', value: gizli!.id } });
    const notContainsNone = await addView(ali, db, { filter: { property: proje, condition: 'does_not_contain', value: missing } });
    // What the member gets from the hidden id is what any id of nothing gives: counts, order, rows, groups, calculations.
    const strip = (a: Answer) => ({ ...a, version: 0 });
    for (const [a, b] of [[stored, none], [notContains, notContainsNone]] as const) {
      const [x, y] = [await queryRaw(bea, db, { view_id: a.id }), await queryRaw(bea, db, { view_id: b.id })];
      const xt = await x.text();
      expect(xt).not.toContain(gizli!.id);
      expect(strip(JSON.parse(xt))).toEqual(strip(JSON.parse(await y.text())));
    }
    // The owner's run of the same view does see the page: hidden by the view's settings, its rows still count.
    expect((await query(ali, db, { view_id: stored.id })).groups!.map((g) => g.key)).toEqual([acik!.id, '']);
    // Üç is only in the hidden page's group: it leaves with it.
    expect((await query(ali, db, { view_id: stored.id })).rows.map((r) => r.title)).toEqual(['İki', 'Dört']);
  });

  it('groups_truncated counts visible groups only', async () => {
    const { id: projeler } = await newDb(ali, 'Projeler (sınır)', [], [[bea, 'view']]);
    const made = await rows(ali, projeler, ['P1', 'P2', 'P3', 'G1', 'G2'].map((title) => ({ title })));
    for (const p of made.slice(3)) await ownAcl(p.id, [[ali, 'full']]);
    const { id: db } = await newDb(ali, 'Görevler (sınır)', [], [[bea, 'view']]);
    const proje = pid(await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]), 'Proje');
    // Every row has a visible project: no empty group for anyone.
    await rows(ali, db, made.map((p, i) => ({ title: `G${i}`, values: { [proje]: [made[i % 3]!.id, p.id] } })));
    const body = { group_by: { property: proje }, max_groups: 3 };
    const hers = await query(bea, db, body);
    expect(hers.groups).toHaveLength(3);
    expect(hers.groups_truncated).toBeUndefined();
    const mine = await query(ali, db, body);
    expect(mine.groups).toHaveLength(3);
    expect(mine.groups_truncated).toBe(true);
    expect(await refusal(await queryRaw(ali, db, { ...body, max_groups: 201 }))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await queryRaw(ali, db, { ...body, max_sub_groups: 51 }))).toEqual({ status: 400, code: 'invalid_request' });
  });

  it("the view's group settings apply: hidden groups and their rows are gone", async () => {
    const { id: db, schema } = await newDb(ali, 'Pano ayarı', [{ name: 'Durum', type: 'status' }]);
    const durum = schema.properties.find((p) => p.name === 'Durum') as { id: string; config: { options: { id: string }[] } };
    const [basla, surer, bitti] = durum.config.options.map((o) => o.id) as [string, string, string];
    await rows(ali, db, [{ title: 'a', values: { [durum.id]: basla } }, { title: 'b', values: { [durum.id]: bitti } }]);
    const view = await addView(ali, db, { type: 'board', group_by: { property: durum.id }, group_settings: { hidden: [basla], hide_empty: true, sort: 'manual', manual: [], colored: true } });
    const got = await query(ali, db, { view_id: view.id });
    expect(got.groups!.map((g) => [g.key, g.count])).toEqual([[bitti, 1]]);
    expect(got.rows.map((r) => r.title)).toEqual(['b']);
    expect(got.total).toBe(1);
    expect(surer).toBeTruthy();
  });

  it('a search over 201 characters → invalid_search', async () => {
    const { id: db } = await newDb(ali, 'Arama sınırı');
    await rows(ali, db, [{ title: 'x'.repeat(200) }]);
    expect((await query(ali, db, { search: 'x'.repeat(200) })).total).toBe(1);
    // Trimmed first: 200 characters with spaces around pass.
    expect((await query(ali, db, { search: `  ${'x'.repeat(200)}  ` })).total).toBe(1);
    expect(await refusal(await queryRaw(ali, db, { search: 'x'.repeat(201) }))).toEqual({ status: 400, code: 'invalid_search' });
    expect(await refusal(await queryRaw(ali, db, { search: 5 }))).toEqual({ status: 400, code: 'invalid_request' });
  });
});

describe('per-group paging', () => {
  async function board() {
    const { id: db, schema } = await newDb(ali, 'Pano sayfa', [{ name: 'Durum', type: 'status' }]);
    const durum = schema.properties.find((p) => p.name === 'Durum') as { id: string; config: { options: { id: string }[] } };
    const options = durum.config.options.map((o) => o.id);
    await bulkRows(db, 30, (i) => ({ [durum.id]: options[i % 3] }));
    return { db, durum: durum.id, options };
  }

  it('a group cursor walks one board column', async () => {
    const { db, durum, options } = await board();
    const body = { group_by: { property: durum } };
    const first = await query(ali, db, { ...body, per_group: 4 });
    expect(first.rows).toHaveLength(12);
    expect(first.groups!.map((g) => [g.key, g.count])).toEqual(options.map((o) => [o, 10]));
    expect(first.next_cursor).toBeNull();
    const column = options[1]!;
    const all = (await query(ali, db, body)).rows.filter((r) => r.group === column).map((r) => r.id);
    const seen = first.rows.filter((r) => r.group === column).map((r) => r.id);
    let cursor = first.groups!.find((g) => g.key === column)!.next_cursor ?? null;
    expect(cursor).not.toBeNull();
    while (cursor !== null) {
      const page = await query(ali, db, { ...body, group: column, cursor, page_size: 4 });
      expect(page.rows.every((r) => r.group === column)).toBe(true);
      seen.push(...page.rows.map((r) => r.id));
      cursor = page.next_cursor;
    }
    expect(seen).toEqual(all);
    // A group's first page needs no cursor.
    expect((await query(ali, db, { ...body, group: column, page_size: 3 })).rows.map((r) => r.id)).toEqual(all.slice(0, 3));
    expect(await refusal(await queryRaw(ali, db, { ...body, per_group: 101 }))).toEqual({ status: 400, code: 'invalid_request' });
  });

  it('a group cursor replayed on another group → invalid_cursor', async () => {
    const { db, durum, options } = await board();
    const body = { group_by: { property: durum } };
    const first = await query(ali, db, { ...body, per_group: 4 });
    const cursorA = first.groups!.find((g) => g.key === options[0])!.next_cursor!;
    expect(await refusal(await queryRaw(ali, db, { ...body, group: options[1], cursor: cursorA }))).toEqual({ status: 400, code: 'invalid_cursor' });
    // A group cursor without its group, and a plain cursor for a group, are refused alike.
    expect(await refusal(await queryRaw(ali, db, { ...body, cursor: cursorA }))).toEqual({ status: 400, code: 'invalid_cursor' });
    const plain = (await query(ali, db, { ...body, page_size: 5 })).next_cursor!;
    expect(await refusal(await queryRaw(ali, db, { ...body, group: options[0], cursor: plain }))).toEqual({ status: 400, code: 'invalid_cursor' });
  });
});

describe('per-group caps on large databases (P5-R84)', () => {
  // One 10k-row database grouped three ways that each make many groups: a relation to a 300-row
  // database, a date by day (700 days) and the exact title (10k titles). Every per_group read
  // answers at most MAX_PER_GROUP_ROWS (500) rows and at most MAX_GROUPS (200) groups, and says how
  // many groups there were; each column still pages on by its own cursor.
  let db = '';
  let projeler = '';
  let proje = '';
  let tarih = '';
  let hiddenRow = '';
  beforeAll(async () => {
    projeler = (await newDb(ali, 'Büyük projeler', [], [[bea, 'view']])).id;
    await bulkRows(projeler, 300);
    const targets = (await e.DB.prepare('SELECT id FROM pages WHERE parent_id = ? ORDER BY position').bind(projeler).all<{ id: string }>()).results.map((r) => r.id);
    const made = await newDb(ali, 'On bin satır', [{ name: 'Tarih', type: 'date' }], [[bea, 'view']]);
    db = made.id;
    tarih = pid(made.schema, 'Tarih');
    proje = pid(await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]), 'Proje');
    const day = (i: number) => new Date(Date.UTC(2025, 0, 1) + (i % 700) * 86_400_000).toISOString().slice(0, 10);
    await bulkRows(db, 10_000, (i) => ({ [proje]: [targets[i % 300]], [tarih]: { start: day(i), end: null, tz: null } }));
    // One row only ali sees: bea's answers are those of a database without it.
    hiddenRow = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? AND title = 'Satır 0'`).bind(db).first<{ id: string }>())!.id;
    await ownAcl(hiddenRow, [[ali, 'full']]);
  }, 120_000);

  type Capped = Answer & { groups_total?: number };
  const cases: [string, () => Record<string, unknown>, number][] = [
    ['a relation to a 300-row database', () => ({ group_by: { property: proje } }), 300],
    ['a date by day', () => ({ group_by: { property: tarih, by: 'day' } }), 700],
    ['the exact title', () => ({ group_by: { property: 'title', by: 'exact' } }), 10_000],
  ];
  for (const [name, by, groups] of cases) {
    it(`grouped by ${name}: ≤ 500 rows and 200 groups a call, groups_truncated with the total, columns page on`, async () => {
      const first = await dbQuery<Capped>(ali, db, { ...by(), per_group: 100 });
      expect(first.rows.length).toBeLessThanOrEqual(500);
      expect(first.groups).toHaveLength(200);
      expect(first.groups_truncated).toBe(true);
      expect(first.groups_total).toBe(groups);
      const keys = new Set(first.groups!.map((g) => g.key));
      expect(first.rows.every((r) => keys.has(r.group!))).toBe(true);
      // A column with more rows than its share pages on by its own cursor, as many as asked.
      const column = first.groups!.find((g) => g.next_cursor);
      if (groups < 10_000) {
        expect(column).toBeDefined();
        const held = first.rows.filter((r) => r.group === column!.key).length;
        const next = await dbQuery<Capped>(ali, db, { ...by(), group: column!.key, cursor: column!.next_cursor, page_size: 100 });
        expect(next.rows.length).toBe(Math.min(100, column!.count - held));
        expect(next.rows.every((r) => r.group === column!.key)).toBe(true);
      }
      // A smaller max_groups is kept; the cap is never over 200.
      const few = await dbQuery<Capped>(ali, db, { ...by(), per_group: 100, max_groups: 3 });
      expect(few.groups).toHaveLength(3);
      expect(few.rows.length).toBeLessThanOrEqual(300);
      expect(few.groups_total).toBe(groups);
      expect(await refusal(await queryRaw(ali, db, { ...by(), per_group: 100, max_groups: 201 }))).toEqual({ status: 400, code: 'invalid_request' });
    }, 60_000);
  }

  it('a grouped read without per_group answers at most 1000 groups with the total; rows stay paged (P5-R85)', async () => {
    const title = { group_by: { property: 'title', by: 'exact' } };
    const table = await dbQuery<Capped>(ali, db, { ...title, page_size: 100 });
    expect(table.groups).toHaveLength(1000);
    expect(table.groups_truncated).toBe(true);
    expect(table.groups_total).toBe(10_000);
    // `total` counts every match, as the MCP guide says (re-review server N1); the rows page over the groups listed.
    expect(table.total).toBe(10_000);
    expect((table as { entries_listed?: number }).entries_listed).toBe(1000);
    expect(table.rows).toHaveLength(100);
    expect(table.next_cursor).not.toBeNull();
    const cursorAt = (o: number) => encodeCursor(db, o, (table as { version: number }).version);
    const last = await dbQuery<Capped>(ali, db, { ...title, page_size: 100, cursor: cursorAt(900) });
    expect(last.rows).toHaveLength(100);
    expect(last.next_cursor).toBeNull();
    expect(last.total).toBe(10_000);
    const keys = new Set(table.groups!.map((g) => g.key));
    expect(table.rows.every((r) => keys.has(r.group!))).toBe(true);
    // A cap that cuts nothing: no flag (300 relation groups).
    const few = await dbQuery<Capped>(ali, db, { group_by: { property: proje }, page_size: 10 });
    expect(few.groups).toHaveLength(300);
    expect(few.groups_truncated).toBeUndefined();
    expect(few.groups_total).toBeUndefined();
    expect((few as { entries_listed?: number }).entries_listed).toBeUndefined();
    // bea, who cannot see one row, reads one group fewer in the total, and one match fewer, as if it did not exist.
    const beas = await dbQuery<Capped>(bea, db, { ...title, page_size: 10 });
    expect(beas.groups_total).toBe(9_999);
    expect(beas.total).toBe(9_999);
  }, 60_000);

  it('board swimlanes (sub-groups) stop at 50 with the total; the per_group rows stay ≤ 500 (P5-R85)', async () => {
    const lanes = { group_by: { property: proje }, sub_group_by: { property: 'title', by: 'exact' }, per_group: 100 };
    const board = await dbQuery<Capped & { sub_groups?: { key: string }[]; sub_groups_truncated?: true; sub_groups_total?: number }>(ali, db, lanes);
    expect(board.sub_groups).toHaveLength(50);
    expect(board.sub_groups_truncated).toBe(true);
    expect(board.sub_groups_total).toBe(10_000);
    expect(board.rows.length).toBeLessThanOrEqual(500);
    const shown = new Set(board.sub_groups!.map((g) => g.key));
    expect(board.rows.every((r) => shown.has(r.sub_group!))).toBe(true);
    // A table with a sub-group is capped alike.
    const table = await dbQuery<Capped & { sub_groups?: unknown[]; sub_groups_total?: number }>(ali, db, { ...lanes, per_group: undefined, page_size: 10 });
    expect(table.sub_groups).toHaveLength(50);
    expect(table.sub_groups_total).toBe(10_000);
  }, 60_000);

  it('MCP query tells an agent that groups were cut (P5-R85)', async () => {
    const token = await mintToken(ali);
    const r = await call(token, 'query', { database: db, group_by: { property: 'Ad', by: 'exact' }, page_size: 5 });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.groups).toHaveLength(1000);
    expect(r.data.groups_truncated).toBe(true);
    expect(r.data.groups_total).toBe(10_000);
    expect(r.data.note).toContain('first 1000 of 10000 groups');
  }, 60_000);

  it('a hidden row counts in no group total: bea reads what a database without it gives', async () => {
    const title = { group_by: { property: 'title', by: 'exact' }, per_group: 100 };
    const asAli = await dbQuery<Capped>(ali, db, title);
    const asBea = await dbQuery<Capped>(bea, db, title);
    expect(asAli.groups_total).toBe(10_000);
    expect(asBea.groups_total).toBe(9_999);
    expect(asBea.groups!.some((g) => g.key === 'Satır 0')).toBe(false);
    expect(asBea.rows.length).toBeLessThanOrEqual(500);
  }, 60_000);
});

describe('ids, people', () => {
  it('an ids query answers 500 rows in one call; page_size 101 → invalid_request', async () => {
    const { id: db } = await newDb(ali, 'Beş yüz');
    await bulkRows(db, 520);
    const ids = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? ORDER BY position LIMIT 500`).bind(db).all<{ id: string }>()).results.map((r) => r.id);
    const got = await query(ali, db, { ids });
    expect(got.rows).toHaveLength(500);
    expect(got.total).toBe(500);
    expect(got.next_cursor).toBeNull();
    expect(await refusal(await queryRaw(ali, db, { ids: [...ids, crypto.randomUUID()] }))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await queryRaw(ali, db, { page_size: 101 }))).toEqual({ status: 400, code: 'invalid_request' });
    expect((await query(ali, db, { page_size: 100 })).rows).toHaveLength(100);
  });

  it("people names a person outside the reader's listable set by name, with no email", async () => {
    const { id: db, schema } = await newDb(ali, 'Sorumlular', [{ name: 'Sorumlu', type: 'people' }], [[misafir, 'view'], [bea, 'view']]);
    const sorumlu = pid(schema, 'Sorumlu');
    await rows(ali, db, [{ title: 'Dan’ın işi', values: { [sorumlu]: [dan.id] } }, { title: 'Ali’nin işi', values: { [sorumlu]: [ali.id] } }]);
    const res = await queryRaw(misafir, db, { group_by: { property: sorumlu } });
    const text = await res.text();
    expect(text).not.toContain('dan-eposta');
    const guest = JSON.parse(text) as Answer;
    expect(guest.groups!.map((g) => g.key).sort()).toEqual([ali.id, dan.id].sort());
    // dan is no one the guest may list: named; ali shares the page's grants with the guest, so the web knows them.
    expect(guest.people).toEqual({ [dan.id]: DAN_NAME });
    // A member may list both.
    expect((await query(bea, db, { group_by: { property: sorumlu } })).people).toEqual({});
    // Values on the page name them too, without a group.
    expect((await query(misafir, db)).people).toEqual({ [dan.id]: DAN_NAME });
  });
});

describe('chart cells and group titles (Plan 5 Task 7)', () => {
  it("cells split each group by sub-group over the reader's masked rows; titles name the page group keys", async () => {
    const { id: projeler } = await newDb(ali, 'Projeler (grafik)', [], [[bea, 'view']]);
    const [acik, gizli] = await rows(ali, projeler, [{ title: 'Açık grafik projesi' }, { title: 'Gizli grafik projesi' }]);
    await ownAcl(gizli!.id, [[ali, 'full']]);
    const { id: db, schema } = await newDb(ali, 'Görevler (grafik)', [{ name: 'Puan', type: 'number' }, { name: 'Onay', type: 'checkbox' }], [[bea, 'view']]);
    const proje = pid(await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]), 'Proje');
    const [puan, onay] = [pid(schema, 'Puan'), pid(schema, 'Onay')];
    const made = await rows(ali, db, [
      { title: 'a', values: { [puan]: 1, [onay]: true, [proje]: [acik!.id] } },
      { title: 'b', values: { [puan]: 2, [onay]: false, [proje]: [acik!.id, gizli!.id] } },
      { title: 'c', values: { [puan]: 4, [onay]: true, [proje]: [gizli!.id] } },
      { title: 'gizli satır', values: { [puan]: 100, [onay]: true, [proje]: [acik!.id] } },
    ]);
    await ownAcl(made[3]!.id, [[ali, 'full']]);
    const body = { group_by: { property: proje }, sub_group_by: { property: onay }, calculations: { [puan]: 'sum' }, cells: true, page_size: 1, properties: [] };
    const cells = (a: Answer) => a.groups!.map((g) => [g.key, (g as { cells?: { key: string; count: number; calculations?: Record<string, Computed> }[] }).cells!.map((c) => [c.key, c.count, c.calculations![puan]])]);

    const mine = await query(ali, db, body);
    expect(cells(mine)).toEqual([
      [acik!.id, [['false', 1, n(2)], ['true', 2, n(101)]]],
      [gizli!.id, [['false', 1, n(2)], ['true', 1, n(4)]]],
    ]);
    // The titles of the page group keys come with the answer, though the page holds one row.
    expect((mine as Answer & { titles: Record<string, string> }).titles).toEqual({ [acik!.id]: 'Açık grafik projesi', [gizli!.id]: 'Gizli grafik projesi' });

    const res = await queryRaw(bea, db, body);
    const text = await res.text();
    for (const secret of [gizli!.id, 'Gizli grafik projesi', made[3]!.id]) expect(text).not.toContain(secret);
    const hers = JSON.parse(text) as Answer & { titles: Record<string, string> };
    // c's only project is hidden from her: it is in the empty group; the hidden row counts nowhere.
    expect(cells(hers)).toEqual([
      [acik!.id, [['false', 1, n(2)], ['true', 1, n(1)]]],
      ['', [['true', 1, n(4)]]],
    ]);
    expect(hers.titles).toEqual({ [acik!.id]: 'Açık grafik projesi' });

    // No sub-group: no cells; a cells flag that is no boolean is refused.
    expect((await query(ali, db, { ...body, sub_group_by: null })).groups!.every((g) => !('cells' in g))).toBe(true);
    expect(await refusal(await queryRaw(ali, db, { ...body, cells: 'yes' }))).toEqual({ status: 400, code: 'invalid_request' });
  });

  it('a number rollup takes a sum per group and in the cells (Task 7 review M9)', async () => {
    const { id: projeler } = await newDb(ali, 'Projeler (toplam)');
    const [p1, p2] = await rows(ali, projeler, [{ title: 'P1' }, { title: 'P2' }]);
    const { id: db, schema } = await newDb(ali, 'Görevler (toplam)', [{ name: 'Onay', type: 'checkbox' }]);
    const proje = pid(await ops(ali, db, [{ op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } }]), 'Proje');
    const kac = pid(await ops(ali, db, [{ op: 'add', property: { name: 'Kaç', type: 'rollup', config: { relation: proje, target: 'title', function: 'count' } } }]), 'Kaç');
    const onay = pid(schema, 'Onay');
    await rows(ali, db, [
      { title: 'a', values: { [onay]: true, [proje]: [p1!.id, p2!.id] } },
      { title: 'b', values: { [onay]: true, [proje]: [p1!.id] } },
      { title: 'c', values: { [onay]: false } },
    ]);
    const got = await query(ali, db, { group_by: { property: onay }, sub_group_by: { property: onay }, calculations: { [kac]: 'sum' }, cells: true, page_size: 1 });
    expect(got.calculations).toEqual({ [kac]: n(3) });
    expect(got.groups!.map((g) => [g.key, g.calculations![kac]])).toEqual([['false', n(0)], ['true', n(3)]]);
  });
});

describe('linked views', () => {
  async function linked() {
    const { id: db, schema } = await newDb(ali, 'Bağlı kaynak', [{ name: 'Sayı', type: 'number' }, { name: 'Not', type: 'number' }], [[bea, 'view'], [can, 'view']]);
    const sayi = pid(schema, 'Sayı');
    await rows(ali, db, [1, 2, 3, 4, 5].map((i) => ({ title: `R${i}`, values: { [sayi]: i } })));
    const host = await pageFor([[ali, 'full'], [bea, 'view']], 'Ev sahibi');
    const res = await send('POST', '/api/linked-views', ali, { host, block: crypto.randomUUID(), database: db });
    expect(res.status).toBe(201);
    const link = (await json(res)).link as { id: string; views: FullView[] };
    return { db, schema, sayi, host, link };
  }

  it("a link + view_id query uses the linked view's filter, not the database's", async () => {
    const { db, sayi, link } = await linked();
    const dbView = await addView(ali, db, { filter: { property: sayi, condition: 'less_than', value: 3 } });
    const linkView = link.views[0]!.id;
    const patched = await send('PATCH', `/api/linked-views/${link.id}`, ali, { ops: [{ op: 'update', id: linkView, patch: { filter: { property: sayi, condition: 'greater_than', value: 3 }, calculations: { [sayi]: 'sum' } } }] });
    expect(patched.status).toBe(200);
    const got = await query(bea, db, { link: link.id, view_id: linkView });
    expect(got.rows.map((r) => r.title)).toEqual(['R4', 'R5']);
    expect(got.calculations).toEqual({ [sayi]: n(9) });
    expect((await query(bea, db, { view_id: dbView.id })).rows.map((r) => r.title)).toEqual(['R1', 'R2']);
    // A view of the other set is not this set's.
    expect(await refusal(await queryRaw(bea, db, { link: link.id, view_id: dbView.id }))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await queryRaw(bea, db, { view_id: linkView }))).toEqual({ status: 400, code: 'invalid_request' });
  });

  it('a linked view naming a deleted property is normalized on read (schema ops never prune link sets)', async () => {
    const { db, schema, link } = await linked();
    const not = pid(schema, 'Not');
    const view = link.views[0]!.id;
    expect((await send('PATCH', `/api/linked-views/${link.id}`, ali, { ops: [{ op: 'update', id: view, patch: { filter: { property: not, condition: 'is_empty' }, calculations: { [not]: 'sum' } } }] })).status).toBe(200);
    await ops(ali, db, [{ op: 'delete', id: not }]);
    const got = await query(bea, db, { link: link.id, view_id: view });
    expect(got.total).toBe(5);
    expect(got.calculations).toEqual({});
  });

  it('a link query needs view on the host (404 otherwise)', async () => {
    const { db, link } = await linked();
    // can sees the database, not the host.
    expect(await refusal(await queryRaw(can, db, { link: link.id }))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await queryRaw(can, db, { link: link.id, view_id: link.views[0]!.id }))).toEqual({ status: 404, code: 'page_not_found' });
    expect((await query(bea, db, { link: link.id })).total).toBe(5);
    expect(await refusal(await queryRaw(bea, db, { link: 'yok' }))).toEqual({ status: 404, code: 'page_not_found' });
  });

  it('a link of another database → 404 page_not_found, one D1 call in the Worker', async () => {
    const { db, link } = await linked();
    const { id: other } = await newDb(ali, 'Başka', [], [[bea, 'view']]);
    const r = await measured(`/api/databases/${other}/query`, bea, { link: link.id });
    expect(await refusal(r.res)).toEqual({ status: 404, code: 'page_not_found' });
    // Session (1) + the access batch with the link (1); the DO is not called.
    expect({ calls: r.calls, doCalls: r.doCalls }).toEqual({ calls: 2, doCalls: 0 });
    // Its own database: the same two calls, then the DO.
    const ok = await measured(`/api/databases/${db}/query`, bea, { link: link.id });
    expect(ok.res.status).toBe(200);
    expect({ calls: ok.calls, doCalls: ok.doCalls }).toEqual({ calls: 2, doCalls: 1 });
  });
});
