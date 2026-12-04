import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { WORKSPACE_PLAN_PAGES, workspacePlanSql } from '../src/export/workspace';
import { apiCapabilityRow } from '../src/v1/api-capability';
import { dbHelpers, json, refusal, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, send, type Who } from './helpers';

// The whole-workspace export's plan (Plan 9 Task 7, P9-R76/F21): POST /api/export/workspace/plan,
// the owner's web session only. Its scope is Plan 6's export rule run over the whole workspace
// (`exportRankSql`, `myAclsSql`), templates and the pages under them left out (`notTemplateSql`):
// a page the owner cannot open is never named, as in the app (hidden == missing). Bodies, CSVs and
// files then come through Plan 6's routes unchanged.

const e = env as unknown as Env;
let owner: Who;
let admin: Who;
let ali: Who;
let bea: Who;
let misafir: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@workspace-export.test');
  admin = await newUser(owner, 'yonetici@workspace-export.test', 'membership_admin');
  ali = await newUser(owner, 'ali@workspace-export.test', 'member');
  bea = await newUser(owner, 'bea@workspace-export.test', 'member');
  misafir = await newUser(owner, 'misafir@workspace-export.test', 'guest');
  ts = await createTeamspace(owner, 'Ortak', 'open');
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));

type PlanPage = { id: string; parent_id: string | null; kind: string; title: string; icon: string | null; space_id: string | null; bytes: number };
type Space = { id: string; kind: 'teamspace' | 'private'; name: string; archived: boolean };
type Plan = { spaces?: Space[]; pages: PlanPage[]; next: string | null };

const planCall = (who: Who | null, body: Record<string, unknown> = {}, headers: Record<string, string> = {}) => send('POST', '/api/export/workspace/plan', who, body, headers);

/** Every plan call until `next` is null: the pages, the calls' texts and their count. */
async function wholePlan(who: Who) {
  const pages: PlanPage[] = [];
  const texts: string[] = [];
  let spaces: Space[] | undefined;
  let cursor: string | null = null;
  let calls = 0;
  do {
    const res = await planCall(who, cursor ? { cursor } : {});
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const plan = JSON.parse(text) as Plan;
    if (calls === 0) spaces = plan.spaces;
    else expect(plan.spaces).toBeUndefined();
    expect(plan.pages.length).toBeLessThanOrEqual(WORKSPACE_PLAN_PAGES);
    pages.push(...plan.pages);
    texts.push(text);
    cursor = plan.next;
    calls++;
  } while (cursor);
  return { pages, text: texts.join('\n'), spaces: spaces ?? [], calls };
}

async function ownAcl(id: string, grants: [Who, string][]): Promise<void> {
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
}

const uuidSql = `lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;
/** Top-level pages of the shared teamspace until the owner's export holds `total` pages. */
async function fillTo(total: number): Promise<void> {
  const have = (await wholePlan(owner)).pages.length;
  expect(have).toBeLessThanOrEqual(total);
  if (have === total) return;
  await e.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
     INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, created_by, created_at, edited_by, edited_at)
     SELECT ${uuidSql}, ?1, 'teamspace', 'teamspace', ?1, 't:' || ?1, 'Dolgu ' || i, '', '', ?3, 1, ?3, 1 FROM n`,
  ).bind(ts, total - have, owner.id).run();
}

describe('workspace export plan: scope', () => {
  const ids: Record<string, string> = {};
  beforeAll(async () => {
    // A page of the shared teamspace with a child and a body and a file (its bytes).
    ids.open = await insertPage({ title: 'Ortak sayfa', createdBy: owner.id, teamspace: ts });
    ids.child = await insertPage({ title: 'Ortak alt', createdBy: owner.id, parent: ids.open });
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET content_md = ?2 WHERE id = ?1`).bind(ids.open, 'Çalışma ğüş'),
      e.DB.prepare(`INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at) VALUES (?1, ?2, 'a.png', 'image/png', 1000, 1, ?3, 1)`).bind(crypto.randomUUID(), ids.open, owner.id),
      e.DB.prepare(`INSERT INTO files (id, page_id, name, mime, size, chunks, created_by, created_at) VALUES (?1, ?2, 'b.pdf', 'application/pdf', 234, 1, ?3, 1)`).bind(crypto.randomUUID(), ids.open, owner.id),
    ]);
    // A private teamspace the owner is not in.
    const closed = await createTeamspace(ali, 'Ali’nin gizli alanı', 'private');
    ids.privateTs = await insertPage({ title: 'Gizli alan sayfası', createdBy: ali.id, teamspace: closed });
    // A custom ACL without the owner, and a page under it.
    ids.custom = await insertPage({ title: 'Özel izinli', createdBy: ali.id, teamspace: ts });
    await ownAcl(ids.custom, [[ali, 'full']]);
    ids.customChild = await insertPage({ title: 'Özel izinli alt', createdBy: ali.id, parent: ids.custom });
    // Under the hidden page, a page shared with the owner: in the export, its parent never named.
    ids.sharedUnderHidden = await insertPage({ title: 'Paylaşılan torun', createdBy: ali.id, parent: ids.custom });
    await ownAcl(ids.sharedUnderHidden, [[ali, 'full'], [owner, 'view']]);
    // Ali's private page shared with the owner, and Bea's private page shared with nobody.
    ids.aliShared = await insertPage({ title: 'Ali paylaştı', createdBy: ali.id, privateOf: ali.id });
    await ownAcl(ids.aliShared, [[ali, 'full'], [owner, 'view']]);
    ids.aliSharedChild = await insertPage({ title: 'Ali paylaştı alt', createdBy: ali.id, parent: ids.aliShared });
    ids.beaPrivate = await insertPage({ title: 'Bea’nın notu', createdBy: bea.id, privateOf: bea.id });
    // The owner's own private pages.
    ids.ownPrivate = await insertPage({ title: 'Sahibin özel notu', createdBy: owner.id, privateOf: owner.id });
    ids.ownPrivateChild = await insertPage({ title: 'Sahibin özel alt', createdBy: owner.id, parent: ids.ownPrivate });
    // A database with rows, one row the owner cannot open, a template and a page under it.
    const db = await newDb(owner, 'Görevler', [], [[ali, 'full']]);
    ids.db = db.id;
    ids.dbParent = db.parent;
    const made = await rows(owner, db.id, [{ title: 'Açık görev' }, { title: 'Gizli görev' }]);
    ids.row = made[0].id;
    ids.hiddenRow = made[1].id;
    await ownAcl(made[1].id, [[ali, 'full']]);
    const res = await send('POST', `/api/databases/${db.id}/templates`, owner, { title: 'Toplantı şablonu' });
    expect(res.status, await res.clone().text()).toBe(201);
    ids.template = ((await res.json()) as { template: { id: string } }).template.id;
    ids.underTemplate = await insertPage({ title: 'Şablonun alt sayfası', createdBy: owner.id, parent: ids.template });
    await e.DB.prepare('UPDATE pages SET under_template = 1 WHERE id = ?').bind(ids.underTemplate).run();
    // A trashed page.
    ids.trashed = await insertPage({ title: 'Çöpteki', createdBy: owner.id, teamspace: ts });
    await e.DB.prepare('UPDATE pages SET trashed_at = 1 WHERE id = ?').bind(ids.trashed).run();
  });

  const titleIn = (text: string, title: string) => text.includes(JSON.stringify(title));

  it('a page of a private teamspace the owner is not in is not in the export', async () => {
    const { pages, text, spaces } = await wholePlan(owner);
    expect(pages.map((p) => p.id)).not.toContain(ids.privateTs);
    expect(text).not.toContain(ids.privateTs);
    expect(titleIn(text, 'Gizli alan sayfası')).toBe(false);
    expect(spaces.map((s) => s.name)).not.toContain('Ali’nin gizli alanı');
    expect(spaces).toContainEqual({ id: ts, kind: 'teamspace', name: 'Ortak', archived: false });
    expect(spaces).toContainEqual({ id: owner.id, kind: 'private', name: '', archived: false });
  });

  it('a page whose custom ACL excludes the owner is not in the export', async () => {
    const { pages, text } = await wholePlan(owner);
    for (const id of [ids.custom, ids.customChild]) {
      expect(pages.map((p) => p.id)).not.toContain(id);
      expect(text).not.toContain(id);
    }
    expect(titleIn(text, 'Özel izinli')).toBe(false);
    // A page shared with the owner under it is in, its hidden parent not named (hidden == missing).
    const shared = pages.find((p) => p.id === ids.sharedUnderHidden)!;
    expect(shared).toMatchObject({ parent_id: null, space_id: ts, title: 'Paylaşılan torun' });
  });

  it('a member’s private page shared with the owner is in the export', async () => {
    const { pages, text } = await wholePlan(owner);
    const shared = pages.find((p) => p.id === ids.aliShared)!;
    // Ali's private section is not the owner's to know: neither the parent nor the space is named.
    expect(shared).toMatchObject({ parent_id: null, space_id: null, kind: 'page', title: 'Ali paylaştı' });
    expect(pages.find((p) => p.id === ids.aliSharedChild)).toMatchObject({ parent_id: ids.aliShared, space_id: null });
    expect(text).not.toContain(ali.id);
  });

  it('another member’s unshared private page is not in the export', async () => {
    const { pages, text } = await wholePlan(owner);
    expect(pages.map((p) => p.id)).not.toContain(ids.beaPrivate);
    expect(text).not.toContain(ids.beaPrivate);
    expect(text).not.toContain(bea.id);
    expect(titleIn(text, 'Bea’nın notu')).toBe(false);
  });

  it('the owner’s own private pages are in it', async () => {
    const { pages } = await wholePlan(owner);
    expect(pages.find((p) => p.id === ids.ownPrivate)).toMatchObject({ parent_id: null, space_id: owner.id, kind: 'page' });
    expect(pages.find((p) => p.id === ids.ownPrivateChild)).toMatchObject({ parent_id: ids.ownPrivate, space_id: owner.id });
  });

  it('a template and the pages under it are not in the export', async () => {
    const { pages, text } = await wholePlan(owner);
    for (const id of [ids.template, ids.underTemplate]) expect(text).not.toContain(id);
    // The database, its parent and the rows the owner can open are; the hidden row and the trashed page are not.
    expect(pages.find((p) => p.id === ids.db)).toMatchObject({ kind: 'database', parent_id: ids.dbParent, title: 'Görevler' });
    expect(pages.find((p) => p.id === ids.row)).toMatchObject({ kind: 'row', parent_id: ids.db });
    expect(text).not.toContain(ids.hiddenRow);
    expect(text).not.toContain(ids.trashed);
  });

  it('the plan lists parents, spaces and bytes (the body as Markdown bytes plus the page’s files)', async () => {
    const { pages } = await wholePlan(owner);
    expect(pages.find((p) => p.id === ids.open)).toEqual({ id: ids.open, parent_id: null, kind: 'page', title: 'Ortak sayfa', icon: null, space_id: ts, bytes: new TextEncoder().encode('Çalışma ğüş').length + 1234 });
    expect(pages.find((p) => p.id === ids.child)).toMatchObject({ parent_id: ids.open, space_id: ts, bytes: 0 });
    // Keyset order: by id.
    const order = pages.map((p) => p.id);
    expect(order).toEqual([...order].sort());
  });

  it('a membership_admin → 403 export_owner_only; an agent token → 403 account_session_required', async () => {
    for (const who of [admin, ali, misafir]) expect(await refusal(await planCall(who))).toEqual({ status: 403, code: 'export_owner_only' });
    const token = await mintToken(owner);
    expect(await refusal(await planCall(null, {}, { authorization: `Bearer ${token}` }))).toEqual({ status: 403, code: 'account_session_required' });
    expect((await planCall(null)).status).toBe(401);
    // A cursor is a string.
    expect(await refusal(await planCall(owner, { cursor: 5 }))).toEqual({ status: 400, code: 'invalid_request' });
  });

  it('the database CSV with db_scope all and row bodies leaves out rows the owner cannot open, as Plan 6’s exportCsv does', async () => {
    // db_scope 'all' is the CSV without a view: every row the reader can open, every property.
    const res = await send('POST', `/api/databases/${ids.db}/export`, owner, { tz: 'Europe/Istanbul', locale: 'tr' });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const answer = JSON.parse(text) as { rows: { id: string; title: string }[] };
    expect(answer.rows.map((r) => r.id)).toEqual([ids.row]);
    expect(text).not.toContain('Gizli görev');
    // Ali, who can open both rows, gets both.
    expect(((await json(await send('POST', `/api/databases/${ids.db}/export`, ali, { tz: 'Europe/Istanbul', locale: 'tr' }))) as { rows: unknown[] }).rows).toHaveLength(2);
  });

  it('the backup routes have capability rows and census entries (the plan route: a read sent as POST)', () => {
    expect(apiCapabilityRow('POST', '/api/export/workspace/plan')).toEqual({ route: '/api/export/workspace/plan', caps: ['read_content'] });
  });
});

describe('workspace export plan: paging and the cap', () => {
  it('2,500 pages come in 2 plan calls with no repeats', async () => {
    await fillTo(2500);
    const { pages, calls } = await wholePlan(owner);
    expect(calls).toBe(2);
    expect(pages).toHaveLength(2500);
    expect(new Set(pages.map((p) => p.id)).size).toBe(2500);
  });

  it('6,000 pages export in 3 plan calls', async () => {
    await fillTo(6000);
    const { pages, calls } = await wholePlan(owner);
    expect(calls).toBe(3);
    expect(new Set(pages.map((p) => p.id)).size).toBe(6000);
  });

  it('rows read per plan call (recorded in spec §12)', async () => {
    const reads: number[] = [];
    let cursor: string | null = null;
    do {
      const counted = countingDb(e.DB);
      const stmts = workspacePlanSql(counted.db, owner.id, owner.role, cursor);
      const results = await counted.db.batch(stmts);
      const j = (results[results.length - 1]!.results[0] as { j: string }).j;
      cursor = (JSON.parse(j) as Plan).next;
      reads.push(counted.rowsRead());
    } while (cursor);
    console.log(`workspace export plan rows read per call (6,000 pages, first with the count): ${reads.join(', ')}`);
    expect(reads).toHaveLength(3);
    // About one read per page listed (measured 8,124, 2,058, 2,056); the first call also counts the
    // scope (one read per page in it, up to the 50,001st).
    expect(reads[0]!).toBeLessThanOrEqual(6000 + 2000 * 1.25);
    for (const r of reads.slice(1)) expect(r).toBeLessThanOrEqual(2000 * 1.25);
  });

  it('50,001 pages → export_too_large', async () => {
    await fillTo(50_000);
    // 50,000 fit.
    expect((await planCall(owner)).status).toBe(200);
    await insertPage({ title: 'Bir fazla', createdBy: owner.id, teamspace: ts });
    expect(await refusal(await planCall(owner))).toEqual({ status: 413, code: 'export_too_large', params: { max: 50000 } });
  }, 120_000);
});
