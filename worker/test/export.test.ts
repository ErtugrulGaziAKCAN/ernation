import { env, runInDurableObject } from 'cloudflare:test';
import { parseCsv, type Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { EXPORT_CHUNK_BYTES, pagesSql, planSql, rowsPlanSql, visibleSql } from '../src/export/export';
import { dbHelpers, json, ops, pid, refusal, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, send, type Who } from './helpers';

// Export (Plan 6 Task 9): the page plan, bodies in chunks, reference visibility and a database's
// CSV, all through the reader's visibility. A page the reader cannot see is never named: hidden
// and unknown ids answer the same (F1); a CSV is written from the query's masked rows (F9).

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let can: Who;
let misafir: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@export.test');
  ali = await newUser(owner, 'ali@export.test', 'member');
  bea = await newUser(owner, 'bea@export.test', 'member');
  can = await newUser(owner, 'can@export.test', 'member');
  misafir = await newUser(owner, 'misafir@export.test', 'guest');
  // Names without emails in them, so "never an email" is a plain text check.
  for (const [who, name] of [[ali, 'Ali'], [bea, 'Bea'], [can, 'Can'], [misafir, 'Misafir']] as const) {
    await e.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(name, who.id).run();
  }
  ts = await createTeamspace(owner, 'Dışa aktarma', 'closed');
});

const { pageFor, newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

async function ownAcl(id: string, grants: [Who, Level][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

type PlanPage = { id: string; parent_id: string | null; kind: string; title: string; icon: string | null };
const plan = (who: Who, root: string, subpages = true) => send('POST', '/api/export/plan', who, { root, subpages });
const pagesOf = (who: Who, ids: string[]) => send('POST', '/api/export/pages', who, { ids });
const visibleOf = (who: Who, ids: string[]) => send('POST', '/api/export/visible', who, { ids });
const exportDb = (who: Who, db: string, body: Record<string, unknown> = {}) => send('POST', `/api/databases/${db}/export`, who, { tz: 'Europe/Istanbul', locale: 'tr', ...body });
type CsvAnswer = { header: string[] | null; csv: string; rows: { id: string; title: string; has_body: boolean; has_pages: boolean }[]; next_cursor: string | null; restarted?: true };
const csvOf = async (who: Who, db: string, body: Record<string, unknown> = {}) => {
  const res = await exportDb(who, db, body);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return { text, answer: JSON.parse(text) as CsvAnswer };
};
/** Header and cells of a single-call export. */
const table = (a: CsvAnswer) => {
  const parsed = parseCsv(`${a.header!.map((h) => `"${h}"`).join(',')}\r\n${a.csv}`);
  return [parsed.header, ...parsed.rows];
};
const FILE_PAGE = '7a1e0000-0000-4000-8000-000000000001';
const FILE_ID = '7a1e0000-0000-4000-8000-000000000002';
const uuidSql = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;
/** `n` child pages of `parent`, inserted in one statement. */
const children = (parent: string, n: number, title = 'Alt') =>
  e.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
     INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
     SELECT ${uuidSql}, p.id, 'page', p.space_kind, p.space_id, p.acl_id, ?3 || ' ' || i, '', '', p.created_by, 1, p.created_by, 1 FROM n, pages p WHERE p.id = ?1`,
  ).bind(parent, n, title);

describe('export plan', () => {
  let root = '';
  let a = '';
  let a1 = '';
  let gizli = '';
  let torun = '';
  let db = '';
  let rowSub = '';
  let row1 = '';
  beforeAll(async () => {
    root = await pageFor([[ali, 'full'], [bea, 'view']], 'Kök');
    a = await insertPage({ title: 'A', createdBy: ali.id, parent: root });
    a1 = await insertPage({ title: 'A1', createdBy: ali.id, parent: a });
    gizli = await insertPage({ title: 'Gizli alt', createdBy: ali.id, parent: root });
    await ownAcl(gizli, [[ali, 'full']]);
    torun = await insertPage({ title: 'Gizli torun', createdBy: ali.id, parent: gizli });
    const trashed = await insertPage({ title: 'Çöpteki', createdBy: ali.id, parent: root });
    await e.DB.prepare('UPDATE pages SET trashed_at = 1 WHERE id = ?').bind(trashed).run();
    db = (await newDb(ali, 'Görevler', [], [], { parent: root, subpageBlock: false })).id;
    const [row] = await rows(ali, db, [{ title: 'Satır 1' }, { title: 'Satır 2' }]);
    row1 = row.id;
    rowSub = await insertPage({ title: 'Satır notu', createdBy: ali.id, parent: row.id });
  });

  it('plan lists visible descendants and leaves out the hidden sub-page and its subtree', async () => {
    const res = await plan(bea, root);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const pages = (JSON.parse(text) as { pages: PlanPage[] }).pages;
    // Breadth-first: the root (its parent never named), then each level. A database is listed, not
    // walked into: its rows come through the CSV and the pages under them from those rows (review I2).
    expect(pages[0]).toEqual({ id: root, parent_id: null, kind: 'page', title: 'Kök', icon: null });
    expect(new Set(pages.slice(1, 3).map((p) => p.id))).toEqual(new Set([a, db]));
    expect(pages.slice(3).map((p) => p.id)).toEqual([a1]);
    expect(pages.find((p) => p.id === db)!.kind).toBe('database');
    for (const secret of [gizli, torun, 'Gizli', 'Çöpteki', 'Satır', rowSub]) expect(text).not.toContain(secret);
    // From the rows: the pages under them, the row as their parent.
    const under = await send('POST', '/api/export/plan', bea, { roots: [row1, crypto.randomUUID(), gizli] });
    expect(((await json(under)) as { pages: PlanPage[] }).pages).toEqual([{ id: rowSub, parent_id: row1, kind: 'page', title: 'Satır notu', icon: null }]);
    expect(await refusal(await send('POST', '/api/export/plan', bea, { roots: Array.from({ length: 1001 }, () => row1) }))).toEqual({ status: 400, code: 'invalid_request' });
    // The owner of the hidden page gets it and what is under it.
    const hers = ((await json(await plan(ali, root))) as { pages: PlanPage[] }).pages.map((p) => p.id);
    expect(hers).toEqual(expect.arrayContaining([gizli, torun]));
    expect(hers).toHaveLength(6);
    // Without sub-pages: the root alone; a page the reader cannot see is not found.
    expect(((await json(await plan(bea, root, false))) as { pages: PlanPage[] }).pages.map((p) => p.id)).toEqual([root]);
    expect(await refusal(await plan(bea, gizli))).toEqual({ status: 404, code: 'page_not_found' });
    expect(await refusal(await plan(bea, crypto.randomUUID()))).toEqual({ status: 404, code: 'page_not_found' });
  });

  it('a guest with view → export_not_allowed; with full → ok', async () => {
    const page = await pageFor([[ali, 'full'], [misafir, 'view']], 'Misafir sayfası');
    const { id: gdb } = await newDb(ali, 'Misafir veritabanı', [], [], { parent: page, subpageBlock: false });
    expect(await refusal(await plan(misafir, page))).toEqual({ status: 403, code: 'export_not_allowed' });
    expect(await refusal(await exportDb(misafir, gdb))).toEqual({ status: 403, code: 'export_not_allowed' });
    await e.DB.prepare(`UPDATE acl_grants SET level = 'full' WHERE acl_id = ? AND principal = ?`).bind(`c:${page}`, `u:${misafir.id}`).run();
    expect((await plan(misafir, page)).status).toBe(200);
    expect((await exportDb(misafir, gdb)).status).toBe(200);
    // A database lower down that the guest may only view is not in their plan (its CSV would be refused; review M6).
    const viewOnly = await insertPage({ title: 'Yalnız görüntüleme', createdBy: ali.id, parent: page });
    await ownAcl(viewOnly, [[ali, 'full'], [misafir, 'view']]);
    const theirs = ((await json(await plan(misafir, page))) as { pages: PlanPage[] }).pages.map((p) => p.id);
    expect(theirs).toEqual([page, gdb]);
    expect(((await json(await plan(ali, page))) as { pages: PlanPage[] }).pages.map((p) => p.id)).toContain(viewOnly);
    // A member needs only `view`.
    expect((await plan(bea, root)).status).toBe(200);
  });

  it('a token caller → account_session_required', async () => {
    const token = await mintToken(ali);
    const auth = { authorization: `Bearer ${token}` };
    for (const [path, body] of [
      ['/api/export/plan', { root, subpages: true }],
      ['/api/export/pages', { ids: [root] }],
      ['/api/export/visible', { ids: [root] }],
      [`/api/databases/${db}/export`, { tz: 'Europe/Istanbul', locale: 'tr' }],
    ] as const) {
      expect(await refusal(await send('POST', path, null, body, auth)), path).toEqual({ status: 403, code: 'account_session_required' });
    }
  });

  it('5,001 pages → export_too_large', async () => {
    const big = await pageFor([[ali, 'full']], 'Büyük');
    await children(big, 5000).run();
    expect(await refusal(await plan(ali, big))).toEqual({ status: 413, code: 'export_too_large', params: { max: 5000 } });
    // 5,000 fit.
    await e.DB.prepare(`UPDATE pages SET trashed_at = 1 WHERE id = (SELECT id FROM pages WHERE parent_id = ? LIMIT 1)`).bind(big).run();
    const ok = await plan(ali, big);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { pages: unknown[] }).pages).toHaveLength(5000);
  });

  it('rows read per call (recorded in spec §12)', async () => {
    const run = async (sql: string, ...args: unknown[]) => {
      const counted = countingDb(e.DB);
      await counted.db.prepare(sql).bind(...args).first();
      return counted.rowsRead();
    };
    // The 6-page plan above (the database's rows are not walked): measured, see spec §12.
    const planRows = await run(planSql(true, 'member'), root, ali.id, 5001);
    const pageRows = await run(pagesSql('member'), JSON.stringify([root, a, a1]), bea.id, EXPORT_CHUNK_BYTES, null);
    const visibleRows = await run(visibleSql('member'), JSON.stringify([root, a, gizli, crypto.randomUUID()]), bea.id, null);
    console.log(`export rows read: plan(6 pages) ${planRows}, pages(3) ${pageRows}, visible(4) ${visibleRows}`);
    expect(planRows).toBeLessThanOrEqual(3 * 6 + 40);
    expect(pageRows).toBeLessThanOrEqual(3 * 3 + 40);
    expect(visibleRows).toBeLessThanOrEqual(4 * 3 + 40);
  });
});

describe('export pages and visible', () => {
  let ids: string[] = [];
  let big = '';
  let hidden = '';
  beforeAll(async () => {
    const page = await pageFor([[ali, 'full'], [bea, 'view']], 'Gövdeler');
    const body = (chars: number) => JSON.stringify([{ id: 'b', type: 'paragraph', props: {}, content: [{ type: 'text', text: 'x'.repeat(chars), styles: {} }], children: [] }]);
    ids = [];
    for (let i = 0; i < 4; i++) {
      const id = await insertPage({ title: `Gövde ${i}`, createdBy: ali.id, parent: page });
      await e.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind(body(600_000), id).run();
      ids.push(id);
    }
    big = await insertPage({ title: 'Büyük gövde', createdBy: ali.id, parent: page });
    await e.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind(body(1_700_000), big).run();
    ids.push(big);
    hidden = await insertPage({ title: 'Gizli gövde', createdBy: ali.id, parent: page });
    await ownAcl(hidden, [[ali, 'full']]);
  });

  it('pages answers in chunks under 1.5 MB with next; a 1.7 MB page comes alone', async () => {
    let left = [...ids, hidden].sort();
    const seen: string[] = [];
    let calls = 0;
    while (left.length) {
      const res = await pagesOf(bea, left);
      expect(res.status).toBe(200);
      const answer = (await res.json()) as { pages: { id: string; title: string; content: unknown[] | null }[]; next: string | null };
      calls++;
      const size = answer.pages.reduce((n, p) => n + new TextEncoder().encode(JSON.stringify(p.content)).length, 0);
      if (answer.pages.some((p) => p.id === big)) expect(answer.pages).toHaveLength(1);
      else expect(size).toBeLessThanOrEqual(1_500_000);
      // In id order.
      expect(answer.pages.map((p) => p.id)).toEqual([...answer.pages.map((p) => p.id)].sort());
      seen.push(...answer.pages.map((p) => p.id));
      left = answer.next === null ? [] : left.filter((id) => id >= answer.next!);
    }
    expect(seen.sort()).toEqual([...ids].sort());
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it('a quote-dense body of about 1.8 MB comes alone, as blocks, under D1\'s 2,000,000-byte value limit (review I1)', async () => {
    const page = await pageFor([[ali, 'full']], 'Tırnaklı');
    // 880,000 quotes: 1.76 MB as stored JSON; escaped again as a string it would be 3.5 MB.
    const blocks = [{ id: 'q', type: 'paragraph', props: {}, content: [{ type: 'text', text: '"'.repeat(880_000) + 'şğü', styles: {} }], children: [] }];
    const stored = JSON.stringify(blocks);
    expect(new TextEncoder().encode(stored).length).toBeGreaterThan(1_750_000);
    const id = await insertPage({ title: 'Tırnak', createdBy: ali.id, parent: page });
    const small = await insertPage({ title: 'Küçük', createdBy: ali.id, parent: page });
    await e.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind(stored, id).run();
    await e.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind(JSON.stringify([{ id: 's', type: 'paragraph', props: {}, content: [], children: [] }]), small).run();
    const ordered = [id, small].sort();
    const res = await pagesOf(ali, ordered);
    const text = await res.text();
    expect(res.status, text.slice(0, 200)).toBe(200);
    expect(new TextEncoder().encode(text).length).toBeLessThan(2_000_000);
    const answer = JSON.parse(text) as { pages: { id: string; content: unknown[] }[]; next: string | null };
    const quoted = answer.pages.find((p) => p.id === id) ?? (await json(await pagesOf(ali, [id]))).pages[0];
    expect(quoted.content).toEqual(blocks);
    // Budgeted by bytes: it never shares a call with another page.
    expect(answer.pages).toHaveLength(1);
  });

  it('an invisible id is dropped and not named', async () => {
    const text = await (await pagesOf(bea, [ids[0]!, hidden])).text();
    expect(JSON.parse(text).pages.map((p: { id: string }) => p.id)).toEqual([ids[0]]);
    expect(text).not.toContain(hidden);
    expect(text).not.toContain('Gizli');
    expect(await refusal(await pagesOf(bea, Array.from({ length: 51 }, () => crypto.randomUUID())))).toEqual({ status: 400, code: 'invalid_request' });
  });

  it('visible answers only the ids the caller can see; a hidden id and an unknown id look the same', async () => {
    const unknown = crypto.randomUUID();
    const withHidden = await (await visibleOf(bea, [ids[0]!, hidden])).text();
    const withUnknown = await (await visibleOf(bea, [ids[0]!, unknown])).text();
    // With the visible pages' titles (P5b-R45: a body names pages by id only).
    expect(JSON.parse(withHidden)).toEqual({ visible: [ids[0]], titles: { [ids[0]!]: 'Gövde 0' } });
    expect(withHidden).toBe(withUnknown);
    expect(((await json(await visibleOf(ali, [ids[0]!, hidden, unknown]))) as { visible: string[] }).visible.sort()).toEqual([ids[0]!, hidden].sort());
    expect(await refusal(await visibleOf(bea, Array.from({ length: 1001 }, () => unknown)))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await visibleOf(bea, [1 as unknown as string]))).toEqual({ status: 400, code: 'invalid_request' });
  });
});

describe('export pages and visible: the guest rule and templates (P6-R78)', () => {
  const pagesWith = (who: Who, body: Record<string, unknown>) => send('POST', '/api/export/pages', who, body);
  const visibleWith = (who: Who, body: Record<string, unknown>) => send('POST', '/api/export/visible', who, body);
  const pageIds = async (res: Response) => ((await json(res)) as { pages: { id: string }[] }).pages.map((p) => p.id).sort();
  const visibleIds = async (res: Response) => ((await json(res)) as { visible: string[] }).visible.sort();

  it('a guest gets bodies and visibility only of pages they have full access to, as /plan requires', async () => {
    const viewOnly = await pageFor([[ali, 'full'], [misafir, 'view']], 'Misafir görür');
    const full = await pageFor([[ali, 'full'], [misafir, 'full']], 'Misafirin tam erişimi');
    const ids = [viewOnly, full];
    expect(await pageIds(await pagesWith(misafir, { ids }))).toEqual([full]);
    expect(await visibleIds(await visibleWith(misafir, { ids }))).toEqual([full]);
    // The same answer as for an id they cannot see at all: nothing names the view-only page.
    expect(await (await pagesWith(misafir, { ids: [viewOnly] })).text()).not.toContain('Misafir görür');
    // A member needs only `view`.
    await ownAcl(viewOnly, [[bea, 'view']]);
    expect(await pageIds(await pagesWith(bea, { ids }))).toEqual([viewOnly]);
  });

  it('template content is left out, unless the export starts inside it (`root`)', async () => {
    const page = await pageFor([[ali, 'full'], [bea, 'view']], 'Şablonlu sayfa');
    const normal = await insertPage({ title: 'Düz alt', createdBy: ali.id, parent: page });
    const tpl = await insertPage({ title: 'Şablon sayfası', createdBy: ali.id, parent: page });
    const under = await insertPage({ title: 'Şablonun altı', createdBy: ali.id, parent: tpl });
    await e.DB.batch([
      e.DB.prepare('UPDATE pages SET template = 1 WHERE id = ?').bind(tpl),
      e.DB.prepare('UPDATE pages SET under_template = 1 WHERE id = ?').bind(under),
    ]);
    const ids = [normal, tpl, under];
    expect(await pageIds(await pagesWith(bea, { ids }))).toEqual([normal]);
    expect(await visibleIds(await visibleWith(bea, { ids }))).toEqual([normal]);
    expect(await pageIds(await pagesWith(bea, { ids, root: page }))).toEqual([normal]);
    // Exported from the template itself (as /plan allows): its content comes.
    expect(await pageIds(await pagesWith(bea, { ids, root: tpl }))).toEqual(ids.sort());
    expect(await visibleIds(await visibleWith(bea, { ids, root: under }))).toEqual(ids.sort());
    // A root the reader cannot see opens nothing; a root that is not an id is refused.
    const hiddenTpl = await pageFor([[ali, 'full']], 'Gizli şablon');
    await e.DB.prepare('UPDATE pages SET template = 1 WHERE id = ?').bind(hiddenTpl).run();
    expect(await pageIds(await pagesWith(bea, { ids, root: hiddenTpl }))).toEqual([normal]);
    expect(await refusal(await pagesWith(bea, { ids, root: 7 }))).toEqual({ status: 400, code: 'invalid_request' });
    expect(await refusal(await visibleWith(bea, { ids, root: 'bozuk' }))).toEqual({ status: 400, code: 'invalid_request' });
  });
});

describe('database export', () => {
  let gorevler = '';
  let acikProje = '';
  let gizliProje = '';
  let gizliGorev = '';
  let props: Record<string, string> = {};
  beforeAll(async () => {
    const { id: projeler } = await newDb(ali, 'Projeler', [], [[bea, 'view'], [misafir, 'view']]);
    const [acik, gizli] = await rows(ali, projeler, [{ title: 'Açık Proje' }, { title: 'Gizli Proje' }]);
    acikProje = acik.id;
    gizliProje = gizli.id;
    await ownAcl(gizliProje, [[ali, 'full']]);
    const made = await newDb(ali, 'Görevler', [{ name: 'Puan', type: 'number' }], [[bea, 'view'], [misafir, 'full']]);
    gorevler = made.id;
    const s1 = await ops(ali, gorevler, [
      { op: 'add', property: { name: 'Proje', type: 'relation', config: { target: projeler } } },
      { op: 'add', property: { name: 'Kişi', type: 'people' } },
      { op: 'add', property: { name: 'Dosya', type: 'files' } },
    ]);
    const s = await ops(ali, gorevler, [{ op: 'add', property: { name: 'E', type: 'formula', config: { expression: 'prop("Kişi").map(current.email()).join(",")' } } }]);
    props = { ad: pid(s, 'Ad'), puan: pid(s, 'Puan'), proje: pid(s1, 'Proje'), kisi: pid(s1, 'Kişi'), dosya: pid(s1, 'Dosya'), e: pid(s, 'E') };
    const out = await rows(ali, gorevler, [
      { title: 'Görev 1', values: { [props.puan!]: 1, [props.proje!]: [acikProje], [props.kisi!]: [can.id], [props.dosya!]: [{ name: 'plan.pdf', url: `/api/files/${FILE_PAGE}/${FILE_ID}` }] } },
      { title: 'Görev 2', values: { [props.puan!]: 2, [props.proje!]: [acikProje, gizliProje], [props.kisi!]: [ali.id] } },
      { title: '=Görev 3', values: { [props.puan!]: 3, [props.proje!]: [gizliProje] } },
      { title: 'Gizli görev', values: { [props.puan!]: 100, [props.proje!]: [acikProje] } },
    ]);
    gizliGorev = out[3].id;
    await ownAcl(gizliGorev, [[ali, 'full']]);
  });

  it('database export follows the view: its filter, order and visible properties; relations as titles of visible rows only', async () => {
    const res = await send('PATCH', `/api/databases/${gorevler}/views`, ali, {
      ops: [{ op: 'add', view: {
        type: 'table', name: 'Yüksek',
        filter: { property: props.puan, condition: 'greater_than', value: 1 },
        sorts: [{ property: props.puan, direction: 'descending' }],
        order: [props.puan, props.ad, props.proje], hidden: [props.kisi, props.e, props.dosya],
      } }],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const view = ((await res.json()) as { views: { id: string }[] }).views.at(-1)!.id;
    const { text, answer } = await csvOf(bea, gorevler, { view });
    expect(table(answer)).toEqual([
      ['Puan', 'Ad', 'Proje'],
      ['3', "'=Görev 3", ''],
      ['2', 'Görev 2', 'Açık Proje'],
    ]);
    expect(answer.rows.map((r) => r.title)).toEqual(['=Görev 3', 'Görev 2']);
    expect(answer.next_cursor).toBeNull();
    for (const secret of ['Gizli', gizliProje, gizliGorev]) expect(text).not.toContain(secret);
    // Without a view: every row the reader sees, schema order, every property.
    const all = table((await csvOf(bea, gorevler)).answer);
    expect(all[0]).toEqual(['Ad', 'Puan', 'Proje', 'Kişi', 'Dosya', 'E']);
    expect(all.slice(1).map((r) => r[0])).toEqual(['Görev 1', 'Görev 2', "'=Görev 3"]);
    expect(all[1]![4]).toBe(`plan.pdf (https://ernation.test/api/files/${FILE_PAGE}/${FILE_ID})`);
  });

  it('a hidden row is not exported', async () => {
    const mine = (await csvOf(ali, gorevler)).answer;
    expect(mine.rows.map((r) => r.id)).toContain(gizliGorev);
    const { text, answer } = await csvOf(bea, gorevler);
    expect(answer.rows.map((r) => r.id)).not.toContain(gizliGorev);
    expect(text).not.toContain('Gizli görev');
  });

  it('a hidden related page’s title is not exported', async () => {
    expect(table((await csvOf(ali, gorevler)).answer)[2]![2]).toBe('Açık Proje, Gizli Proje');
    const { text, answer } = await csvOf(bea, gorevler);
    // Blank, not counted: Görev 3's only project is hidden from her.
    expect(table(answer).slice(1).map((r) => r[2])).toEqual(['Açık Proje', 'Açık Proje', '']);
    expect(text).not.toContain('Gizli Proje');
  });

  it('a restricted email formula exports empty', async () => {
    // The guest may list Ali (on the page's grants), not Can.
    const cells = table((await csvOf(misafir, gorevler)).answer);
    expect(cells[1]![5]).toBe('');
    expect(cells[2]![5]).toBe('ali@export.test');
    expect(JSON.stringify(cells)).not.toContain('can@export.test');
  });

  it('people export as names, never emails', async () => {
    const cells = table((await csvOf(bea, gorevler)).answer);
    expect(cells.slice(1).map((r) => r[3])).toEqual(['Can', 'Ali', '']);
    const nameless = await newUser(owner, 'adsiz@export.test', 'member');
    await e.DB.prepare(`UPDATE users SET name = '' WHERE id = ?`).bind(nameless.id).run();
    const { id: db } = await newDb(ali, 'Kişiler', [{ name: 'Kim', type: 'people' }], [[bea, 'view']]);
    const kim = pid((await json(await send('GET', `/api/databases/${db}`, ali))).database.schema, 'Kim');
    await rows(ali, db, [{ title: 'Satır', values: { [kim]: [nameless.id, ali.id] } }]);
    const { text } = await csvOf(bea, db);
    expect(text).not.toContain('@export.test');
    expect(text).toContain('Ali');
  });

  it('a view filter with a {"$hidden": n} placeholder matches nothing', async () => {
    const add = async (id: string) => {
      const res = await send('PATCH', `/api/databases/${gorevler}/views`, ali, {
        ops: [{ op: 'add', view: { type: 'table', name: 'Proje filtresi', filter: { property: props.proje, condition: 'contains', value: id } } }],
      });
      expect(res.status, await res.clone().text()).toBe(200);
      return ((await res.json()) as { views: { id: string }[] }).views.at(-1)!.id;
    };
    const stored = await add(gizliProje);
    const none = await add(crypto.randomUUID());
    // The member's view set names the hidden project only as a placeholder.
    const viewText = await (await send('GET', `/api/databases/${gorevler}`, bea)).text();
    expect(viewText).not.toContain(gizliProje);
    expect(viewText).toContain('"$hidden"');
    const hers = await csvOf(bea, gorevler, { view: stored });
    expect(hers.answer.rows).toEqual([]);
    expect(hers.text).toBe((await csvOf(bea, gorevler, { view: none })).text);
    // The owner's export of the same view has the project's rows.
    expect((await csvOf(ali, gorevler, { view: stored })).answer.rows.map((r) => r.title)).toEqual(['Görev 2', '=Görev 3']);
  });

  it('a template is not exported (F10)', async () => {
    const res = await send('POST', `/api/databases/${gorevler}/templates`, ali, { title: 'Toplantı şablonu' });
    expect(res.status, await res.clone().text()).toBe(201);
    const tpl = ((await res.json()) as { template: { id: string } }).template.id;
    const sub = await insertPage({ title: 'Şablonun alt sayfası', createdBy: ali.id, parent: tpl });
    await e.DB.prepare('UPDATE pages SET under_template = 1 WHERE id = ?').bind(sub).run();
    const { text, answer } = await csvOf(ali, gorevler);
    expect(text).not.toContain('Toplantı şablonu');
    expect(answer.rows.map((r) => r.id)).not.toContain(tpl);
    // Nor its pages, planned from rows.
    expect(((await json(await send('POST', '/api/export/plan', ali, { roots: [tpl] }))) as { pages: unknown[] }).pages).toEqual([]);
    // Exporting the template page itself (its editor) keeps what is under it.
    const own = ((await json(await plan(ali, tpl))) as { pages: PlanPage[] }).pages.map((p) => p.id);
    expect(own).toEqual([tpl, sub]);
  });

  it('2,500 rows come in 3 calls with no repeats', async () => {
    const page = await pageFor([[ali, 'full']], 'Çok satır');
    const { id: db } = await newDb(ali, 'Binler', [], [], { parent: page, subpageBlock: false });
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, position)
       SELECT ${uuidSql}, d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Satır ' || i, '', '', d.created_by, 1, d.created_by, 1, printf('a%05d', i) FROM n, pages d WHERE d.id = ?1`,
    ).bind(db).run();
    await e.DB.prepare(`UPDATE pages SET content_text = 'gövde' WHERE parent_id = ? AND title = 'Satır 7'`).bind(db).run();
    const measured = async (cursor: string | null) =>
      runInDurableObject(e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace')), async (inst: Workspace) => {
        const holder = inst as unknown as { env: Env };
        const real = holder.env;
        const counted = countingDb(real.DB);
        holder.env = { ...real, DB: counted.db };
        try {
          const r = await inst.exportCsv({ id: ali.id, role: ali.role }, db, { cursor, tz: 'Europe/Istanbul', locale: 'tr', origin: '' }, { level: 'full' });
          if (!r.ok) throw new Error(r.code);
          return { answer: JSON.parse(r.value) as CsvAnswer, read: counted.rowsRead(), calls: counted.calls() };
        } finally {
          holder.env = real;
        }
      });
    const seen: string[] = [];
    const reads: number[] = [];
    let cursor: string | null = null;
    let calls = 0;
    do {
      const { answer, read } = await measured(cursor);
      if (calls === 0) expect(answer.header).toEqual(['Ad']);
      else expect(answer.header).toBeNull();
      expect(answer.csv.split('\r\n').length - 1).toBe(answer.rows.length);
      seen.push(...answer.rows.map((r) => r.id));
      reads.push(read);
      cursor = answer.next_cursor;
      calls++;
    } while (cursor);
    expect(calls).toBe(3);
    expect(seen).toHaveLength(2500);
    expect(new Set(seen).size).toBe(2500);
    console.log(`export CSV rows read per call (2,500 rows, cold first): ${reads.join(', ')}`);
    // A cold first call reads the database (2,500 rows); every call then reads its 1,000 rows' body flags.
    expect(reads[0]).toBeLessThanOrEqual(2500 + 2 * 1000 + 100);
    expect(reads[1]).toBeLessThanOrEqual(2 * 1000 + 100);
    // has_body: only the row with a body.
    const firstRows = (await measured(null)).answer.rows;
    expect(firstRows.filter((r) => r.has_body).map((r) => r.title)).toEqual(['Satır 7']);
  });

  it('rows changed between calls start the database again (restarted), unless stale_ok (review M7)', async () => {
    const { id: db } = await newDb(ali, 'Değişen', [], [[bea, 'view']]);
    await rows(ali, db, [{ title: 'Bir' }]);
    expect((await csvOf(ali, db)).answer.rows).toHaveLength(1);
    const stale = staleCursor(db);
    await rows(ali, db, [{ title: 'İki' }]);
    const again = (await csvOf(ali, db, { cursor: stale })).answer;
    expect(again.restarted).toBe(true);
    expect(again.header).toEqual(['Ad']);
    expect(again.rows.map((r) => r.title).sort()).toEqual(['Bir', 'İki']);
    const kept = (await csvOf(ali, db, { cursor: stale, stale_ok: true })).answer;
    expect(kept.restarted).toBeUndefined();
    expect(kept.rows.map((r) => r.title).sort()).toEqual(['Bir', 'İki']);
  });

  it('has_body sees a body with only an image or a bookmark; an empty paragraph is none (review M8)', async () => {
    const { id: db } = await newDb(ali, 'Gövdeler', [], [[bea, 'view']]);
    const made = await rows(ali, db, [{ title: 'Görsel' }, { title: 'Yer imi' }, { title: 'Boş' }, { title: 'Hiç' }]);
    const set = (i: number, blocks: unknown[]) => e.DB.prepare(`UPDATE pages SET content_json = ?, content_text = '' WHERE id = ?`).bind(JSON.stringify(blocks), made[i].id).run();
    await set(0, [{ id: 'i', type: 'image', props: { url: 'https://example.test/a.png' }, children: [] }]);
    await set(1, [{ id: 'p', type: 'paragraph', props: {}, content: [], children: [] }, { id: 'b', type: 'bookmark', props: { url: 'https://example.test' }, children: [] }]);
    await set(2, [{ id: 'e', type: 'paragraph', props: {}, content: [], children: [] }]);
    const flags = (await csvOf(bea, db)).answer.rows.map((r) => [r.title, r.has_body]);
    expect(flags).toEqual([['Görsel', true], ['Yer imi', true], ['Boş', false], ['Hiç', false]]);
  });

  it('a rich text cell mentioning a page the reader cannot see says "Erişilemeyen sayfa" (review M9)', async () => {
    const { id: db, schema } = await newDb(ali, 'Notlar', [{ name: 'Not', type: 'rich_text' }], [[bea, 'view']]);
    const not = pid(schema, 'Not');
    const secret = await pageFor([[ali, 'full']], 'Gizli plan');
    const open = await pageFor([[ali, 'full'], [bea, 'view']], 'Açık plan');
    const mention = (id: string, label: string) => ({ type: 'mention', props: { kind: 'page', id, date: '', label } });
    await rows(ali, db, [{ title: 'Satır', values: { [not]: [{ type: 'text', text: 'Bkz. ', styles: {} }, mention(secret, 'Gizli plan'), { type: 'text', text: ' ve ', styles: {} }, mention(open, 'Açık plan')] } }]);
    const { text } = await csvOf(bea, db);
    expect(text).toContain('Bkz. Erişilemeyen sayfa ve Açık plan');
    expect(text).not.toContain('Gizli');
    expect((await csvOf(ali, db)).text).toContain('Bkz. Gizli plan ve Açık plan');
    expect((await csvOf(bea, db, { locale: 'en' })).text).toContain('Bkz. Inaccessible page ve Açık plan');
  });
});

/** A cursor of `db` at offset 0 made at a version the database no longer has. */
function staleCursor(db: string): string {
  return btoa(JSON.stringify({ d: db, o: 0, v: -1 })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('a large database in an export (review I2)', () => {
  it('a 10,000-row database with a few row sub-pages: the plan does not read its rows; the pages come from the rows the CSV flags', async () => {
    const page = await pageFor([[ali, 'full'], [bea, 'view']], 'Büyük veritabanı sayfası');
    const { id: db } = await newDb(ali, 'On bin', [], [], { parent: page, subpageBlock: false });
    await e.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
       INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at, position)
       SELECT ${uuidSql}, d.id, 'database', 'row', d.space_kind, d.space_id, d.acl_id, 'Satır ' || i, '', '', d.created_by, 1, d.created_by, 1, printf('a%05d', i) FROM n, pages d WHERE d.id = ?1`,
    ).bind(db).run();
    const withPages = (await e.DB.prepare(`SELECT id FROM pages WHERE parent_id = ? ORDER BY position LIMIT 3`).bind(db).all<{ id: string }>()).results.map((r) => r.id);
    const subs: string[] = [];
    for (const r of withPages) subs.push(await insertPage({ title: 'Satır notu', createdBy: ali.id, parent: r }));
    // A row page the member cannot see under one of them: not flagged, not planned.
    const hiddenSub = await insertPage({ title: 'Gizli satır notu', createdBy: ali.id, parent: withPages[0]! });
    await ownAcl(hiddenSub, [[ali, 'full']]);

    const counted = countingDb(e.DB);
    const planned = await counted.db.prepare(planSql(true, 'member')).bind(page, bea.id, 5001).first<{ n: number; j: string }>();
    expect(JSON.parse(planned!.j).map((p: PlanPage) => p.id)).toEqual([page, db]);
    console.log(`plan of a page holding a 10,000-row database: ${counted.rowsRead()} rows read`);
    expect(counted.rowsRead()).toBeLessThanOrEqual(100);

    // The CSV calls flag the rows with pages under them; the plan from those rows reads only them.
    const flagged: string[] = [];
    let cursor: string | undefined;
    let calls = 0;
    do {
      const { answer } = await csvOf(bea, db, cursor ? { cursor } : {});
      flagged.push(...answer.rows.filter((r) => r.has_pages).map((r) => r.id));
      cursor = answer.next_cursor ?? undefined;
      calls++;
    } while (cursor);
    expect(calls).toBe(10);
    expect(flagged.sort()).toEqual([...withPages].sort());
    const rowsCounted = countingDb(e.DB);
    const under = await rowsCounted.db.prepare(rowsPlanSql('member')).bind(JSON.stringify(flagged), bea.id, 5001).first<{ n: number; j: string }>();
    expect(JSON.parse(under!.j).map((p: PlanPage) => p.id).sort()).toEqual([...subs].sort());
    // Measured 88: the 3 rows, their 4 children, and the reader's ACLs (myAclsSql: this file grants Bea many pages).
    console.log(`plan from 3 flagged rows: ${rowsCounted.rowsRead()} rows read`);
    expect(rowsCounted.rowsRead()).toBeLessThanOrEqual(150);
  }, 60_000);

  it('a database inside a row\'s sub-page is planned from the row and its CSV holds its rows (review N1)', async () => {
    const page = await pageFor([[ali, 'full'], [bea, 'view']], 'İç içe veritabanı');
    const { id: db } = await newDb(ali, 'Dış', [], [], { parent: page, subpageBlock: false });
    const [row] = await rows(ali, db, [{ title: 'Satır' }]);
    const note = await insertPage({ title: 'Satır notu', createdBy: ali.id, parent: row.id });
    const { id: inner } = await newDb(ali, 'İç', [], [], { parent: note, subpageBlock: false });
    await rows(ali, inner, [{ title: 'İç 1' }, { title: 'İç 2' }]);
    expect((await csvOf(bea, db)).answer.rows.map((r) => r.has_pages)).toEqual([true]);
    const planned = ((await json(await send('POST', '/api/export/plan', bea, { roots: [row.id] }))) as { pages: PlanPage[] }).pages;
    expect(planned.map((p) => [p.id, p.kind])).toEqual([[note, 'page'], [inner, 'database']]);
    expect(table((await csvOf(bea, inner)).answer)).toEqual([['Ad'], ['İç 1'], ['İç 2']]);
  });

  it('more than 5,000 pages under rows → export_too_large', async () => {
    const page = await pageFor([[ali, 'full']], 'Çok alt sayfa');
    const { id: db } = await newDb(ali, 'Kalabalık', [], [], { parent: page, subpageBlock: false });
    const [row] = await rows(ali, db, [{ title: 'Dolu satır' }]);
    await children(row.id, 5001).run();
    expect(await refusal(await send('POST', '/api/export/plan', ali, { roots: [row.id] }))).toEqual({ status: 413, code: 'export_too_large', params: { max: 5000 } });
  });
});
