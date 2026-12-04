import { createScheduledController, env, runDurableObjectAlarm, runInDurableObject, SELF } from 'cloudflare:test';
import worker from '../src/index';
import { blocksToText, normalizeForSearch, type Block, type InlineContent, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { BACKFILL_AT_KEY, BACKFILL_KICK, BACKFILL_KICK_KEY, BLOCK_INDEX_DAY_CONTAINERS, BLOCK_INDEX_DAY_KEY, BLOCK_INDEX_PAGES } from '../src/databases/backfill';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { dbHelpers, pid, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, ORIGIN, send, type Who } from './helpers';

// The search backfill (Plan 6 Task 1, F17, F18): one resumable Workspace DO job that brings pages
// written before migration 0022 to what the write paths now keep: content_text and search_body
// without page-reference labels (F1), rows' search_props. It runs in steps of ≤ 4 MB of bodies from
// the DO's single alarm, and ends with meta.backfill = 'done'.

const e = env as unknown as Env;
let owner: Who;
let genel = '';

beforeAll(async () => {
  owner = await bootstrapOwner('owner@backfill.test');
  genel = await createTeamspace(owner, 'Genel', 'open');
  // The search pass's tests run it alone: the block_index pass (Plan 7 Task 5) has its own describe below.
  await e.DB.prepare(`UPDATE meta SET value = 'done' WHERE key = 'block_index_backfill'`).run();
});

const { newDb } = dbHelpers(() => ({ owner, teamspace: genel }));
const ws = () => e.WORKSPACE.get(e.WORKSPACE.idFromName('workspace'));
const progress = () => e.DB.prepare(`SELECT value FROM meta WHERE key = 'backfill'`).first<string>('value');
const setProgress = (v: string) => e.DB.prepare(`UPDATE meta SET value = ? WHERE key = 'backfill'`).bind(v).run();
const ridOf = async (id: string) => (await e.DB.prepare('SELECT rid FROM pages WHERE id = ?').bind(id).first<number>('rid'))!;
/** Steps until done (the alarm may run some of them too). */
async function runAll(stub = ws()) {
  for (let i = 0; i < 50; i++) {
    const { done } = await runInDurableObject(stub, (inst: Workspace) => inst.backfill());
    if (done) return;
  }
  throw new Error('the backfill did not end');
}
/** One step on the workspace DO, its next step pushed an hour away (no alarm runs one meanwhile). */
const step = () =>
  runInDurableObject(ws(), (inst: Workspace) => {
    inst.backfillStepMs = 3_600_000;
    return inst.backfill();
  });

const t = (text: string): InlineContent => ({ type: 'text', text, styles: {} });
const para = (...content: InlineContent[]): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content, children: [] });

/** A page body as an old room copy wrote it: blocksToText, labels and all. */
async function oldBody(id: string, blocks: Block[]) {
  const text = blocksToText(blocks);
  await e.DB.prepare('UPDATE pages SET content_json = ?2, content_text = ?3, search_body = ?4, content_edited_at = 5 WHERE id = ?1')
    .bind(id, JSON.stringify(blocks), text, normalizeForSearch(text)).run();
}

describe('the search backfill', () => {
  it('the backfill fills search_props of rows in a database nobody opened and ends with meta.backfill = \'done\'', async () => {
    const schema: Schema = {
      properties: [
        { id: 'title', name: 'Ad', type: 'title', config: {} },
        { id: 'not', name: 'Not', type: 'rich_text', config: {} },
        { id: 'yer', name: 'Yer', type: 'place', config: {} },
      ],
      sub_items: null,
    };
    const db = await insertPage({ title: 'Eski tablo', createdBy: owner.id, teamspace: genel });
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET kind = 'database' WHERE id = ?`).bind(db),
      e.DB.prepare(`INSERT INTO databases (page_id, schema) VALUES (?, ?)`).bind(db, JSON.stringify(schema)),
    ]);
    // Rows as Plan 4 wrote them: values, no search_props.
    const row = (title: string, props: Record<string, unknown>) =>
      e.DB.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, kind, space_kind, space_id, acl_id, title, search_title, search_body, props, created_by, created_at, edited_by, edited_at)
         VALUES (?1, ?2, 'database', 'row', 'teamspace', ?3, ?4, ?5, ?6, '', ?7, ?8, 1, ?8, 1) RETURNING id`,
      ).bind(crypto.randomUUID(), db, genel, `t:${genel}`, title, normalizeForSearch(title), JSON.stringify(props), owner.id).first<string>('id');
    const a = (await row('Bir', { not: [t('Arşivdeki Not')] }))!;
    const b = (await row('İki', { yer: { name: 'Eski Liman', address: 'Rıhtım', lat: null, lng: null } }))!;
    const c = (await row('Üç', {}))!;
    await setProgress('0');
    await runAll();
    expect(await progress()).toBe('done');
    const sp = async (id: string) => e.DB.prepare('SELECT search_props FROM pages WHERE id = ?').bind(id).first<string | null>('search_props');
    expect(await sp(a)).toBe('arsivdeki not');
    expect(await sp(b)).toBe('eski liman rihtim');
    expect(await sp(c)).toBeNull();
    // Nothing read the database into the DO's cache, and search finds the values.
    expect(await runInDurableObject(ws(), (inst: Workspace) => inst.cache.get(db))).toBeUndefined();
    const hits = (await e.DB.prepare(`SELECT p.id FROM pages_fts f JOIN pages p ON p.rid = f.rowid WHERE pages_fts MATCH '{search_props} : "liman"*'`).all<{ id: string }>()).results;
    expect(hits.map((h) => h.id)).toEqual([b]);
    // Done stays done: another step reads and writes nothing more.
    expect(await runInDurableObject(ws(), (inst: Workspace) => inst.backfill())).toEqual({ done: true });
  });

  it('it rewrites content_text and search_body without hidden reference labels', async () => {
    const parent = await insertPage({ title: 'Açık sayfa', createdBy: owner.id, teamspace: genel });
    const child = await insertPage({ title: 'Gizli bordro', createdBy: owner.id, parent });
    const blocks: Block[] = [
      para(t('Görünen metin '), { type: 'mention', props: { kind: 'page', id: child, date: '', label: 'Gizli bordro' }, content: undefined }),
      { id: crypto.randomUUID(), type: 'subpage', props: { pageId: child, label: 'Gizli bordro' }, children: [] },
      { id: crypto.randomUUID(), type: 'pageLink', props: { pageId: child, label: 'Gizli bordro' }, children: [] },
      para({ type: 'mention', props: { kind: 'user', id: owner.id, date: '', label: 'Sahip Kişi' }, content: undefined }),
    ];
    await oldBody(parent, blocks);
    expect(await e.DB.prepare('SELECT content_text FROM pages WHERE id = ?').bind(parent).first<string>('content_text')).toContain('Gizli bordro');
    await setProgress(String((await ridOf(parent)) - 1));
    await runAll();
    const after = (await e.DB.prepare('SELECT content_text, search_body FROM pages WHERE id = ?').bind(parent).first<{ content_text: string; search_body: string }>())!;
    expect(after).toEqual({ content_text: 'Görünen metin \nSahip Kişi', search_body: 'gorunen metin \nsahip kisi' });
    expect(await progress()).toBe('done');
  });

  it('joins the daily index budget: a page costs one unit and one per 3 links; past the budget the pass waits for the next daily cron (P7-R113)', async () => {
    const target = await insertPage({ title: 'Hedef', createdBy: owner.id, teamspace: genel });
    const mention = { type: 'mention', props: { kind: 'page', id: target, date: '', label: 'Hedef etiketi' }, content: undefined } as InlineContent;
    const ids: string[] = [];
    for (const n of [1, 2, 3]) {
      const id = await insertPage({ title: `Bütçe ${n}`, createdBy: owner.id, teamspace: genel });
      await oldBody(id, [para(t(`Bütçe gövdesi ${n} `), mention)]);
      ids.push(id);
    }
    const text = (id: string) => e.DB.prepare('SELECT content_text FROM pages WHERE id = ?').bind(id).first<string>('content_text');
    const links = async () => Number(await e.DB.prepare('SELECT COUNT(*) AS n FROM page_links WHERE to_id = ?').bind(target).first('n'));
    await setProgress(String((await ridOf(ids[0]!)) - 1));
    // Four units left today: each page costs 2 (itself, and its one link).
    const today = new Date().toISOString().slice(0, 10);
    await e.DB.prepare(`INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(BLOCK_INDEX_DAY_KEY, `${today} ${BLOCK_INDEX_DAY_CONTAINERS - 4} x`).run();
    const budgetStep = () => runInDurableObject(ws(), async (inst: Workspace, state: DurableObjectState) => {
      inst.backfillStepMs = 3_600_000;
      const r = await inst.backfill();
      return { ...r, at: await state.storage.get<number>(BACKFILL_AT_KEY), progress: await progress() };
    });
    expect(await budgetStep()).toEqual({ done: false, at: undefined, progress: String(await ridOf(ids[1]!)) });
    expect(await text(ids[0]!)).not.toContain('Hedef etiketi');
    expect(await text(ids[1]!)).not.toContain('Hedef etiketi');
    expect(await text(ids[2]!)).toContain('Hedef etiketi');
    expect(await links()).toBe(2);
    expect(await e.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(BLOCK_INDEX_DAY_KEY).first<string>('value')).toMatch(new RegExp(`^${today} ${BLOCK_INDEX_DAY_CONTAINERS}(\\.0)? `));
    // Spent: another step writes nothing and still waits.
    expect(await budgetStep()).toEqual({ done: false, at: undefined, progress: String(await ridOf(ids[1]!)) });
    expect(await text(ids[2]!)).toContain('Hedef etiketi');
    // The next day the rest.
    await e.DB.prepare(`UPDATE meta SET value = '2000-01-01 0 x' WHERE key = ?`).bind(BLOCK_INDEX_DAY_KEY).run();
    await runAll();
    expect(await progress()).toBe('done');
    expect(await text(ids[2]!)).not.toContain('Hedef etiketi');
    expect(await links()).toBe(3);
  });

  it('a batch stops once the bodies pass 4 MB; a single 1.7 MB page comes alone', async () => {
    // 1.7 MB of block JSON whose text is one word (a D1 row holds json, markdown and text together
    // in 1.8 MB, so a body this large is mostly structure: here image URLs).
    const image = (i: number): Block => ({ id: crypto.randomUUID(), type: 'image', props: { url: `https://ornek.test/${i}/${'a'.repeat(960)}` }, children: [] });
    const per = JSON.stringify(image(0)).length + 1;
    const big = (word: string) => [para(t(word)), ...Array.from({ length: Math.floor(1_690_000 / per) }, (_, i) => image(i))];
    const size = JSON.stringify(big('birinci')).length;
    expect(size).toBeGreaterThan(1_650_000);
    expect(size).toBeLessThan(1_700_000);
    const ids: string[] = [];
    for (const word of ['birinci', 'ikinci', 'ucuncu']) {
      const id = await insertPage({ title: `Büyük ${word}`, createdBy: owner.id, teamspace: genel });
      await e.DB.prepare('UPDATE pages SET content_json = ?2 WHERE id = ?1').bind(id, JSON.stringify(big(word))).run();
      ids.push(id);
    }
    const rids = await Promise.all(ids.map(ridOf));
    const from = String(rids[0]! - 1);
    await setProgress(from);
    // 1.7 + 1.7 MB fit in 4 MB; the third would pass it.
    await step();
    expect(await progress()).toBe(String(rids[1]));
    const body = async (id: string) => e.DB.prepare('SELECT substr(search_body, 1, 8) AS s FROM pages WHERE id = ?').bind(id).first<string>('s');
    expect([await body(ids[0]!), await body(ids[1]!), await body(ids[2]!)]).toEqual(['birinci', 'ikinci', '']);
    expect(await step()).toEqual({ done: true });
    expect(await body(ids[2]!)).toBe('ucuncu');
    // With batches of 1 MB, the first 1.7 MB page comes alone.
    await setProgress(from);
    await runInDurableObject(ws(), (inst: Workspace) => {
      inst.backfillBatchBytes = 1_000_000;
    });
    try {
      await step();
      expect(await progress()).toBe(String(rids[0]));
      await step();
      expect(await progress()).toBe(String(rids[1]));
    } finally {
      await runInDurableObject(ws(), (inst: Workspace) => {
        inst.backfillBatchBytes = 4_000_000;
      });
    }
    await runAll();
  });

  it('pages without a body (most rows) cost no write: only the progress is written', async () => {
    const first = await insertPage({ title: 'Gövdesiz 0', createdBy: owner.id, teamspace: genel });
    for (let i = 1; i < 40; i++) await insertPage({ title: `Gövdesiz ${i}`, createdBy: owner.id, teamspace: genel });
    await setProgress(String((await ridOf(first)) - 1));
    const out = await runInDurableObject(ws(), async (inst: Workspace) => {
      inst.backfillStepMs = 3_600_000;
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const c = countingDb(real.DB);
      holder.env = { ...real, DB: c.db };
      try {
        return { step: await inst.backfill(), written: c.rowsWritten() };
      } finally {
        holder.env = real;
      }
    });
    expect(out.step).toEqual({ done: true });
    // meta.backfill only (its row); no page row and no FTS row.
    expect(out.written).toBe(1);
    expect(await e.DB.prepare('SELECT search_body FROM pages WHERE id = ?').bind(first).first('search_body')).toBe('');
  });

  it('a pending recompute and a backfill step both run', async () => {
    const { id: db, schema } = await newDb(owner, 'Hesaplı', [{ name: 'Sayı', type: 'number' }]);
    await rows(owner, db, [{ title: 'S', values: { [pid(schema, 'Sayı')]: 1 } }]);
    const page = await insertPage({ title: 'Alarmda', createdBy: owner.id, teamspace: genel });
    await oldBody(page, [para(t('alarm metni'))]);
    await e.DB.prepare(`UPDATE pages SET content_text = 'eski' WHERE id = ?`).bind(page).run();
    await setProgress(String((await ridOf(page)) - 1));
    const past = Date.now() - 1000;
    // Both due when the alarm comes.
    await runInDurableObject(ws(), async (inst: Workspace, state: DurableObjectState) => {
      await state.storage.put({ pending_recompute: [db], pending_recompute_tries: 0, pending_recompute_at: past, [BACKFILL_AT_KEY]: past });
      await inst.alarm();
    });
    const left = await runInDurableObject(ws(), async (_inst: Workspace, state: DurableObjectState) => ({
      pending: await state.storage.get('pending_recompute'),
      backfillAt: await state.storage.get(BACKFILL_AT_KEY),
    }));
    expect(left).toEqual({ pending: undefined, backfillAt: undefined });
    expect(await progress()).toBe('done');
    expect(await e.DB.prepare('SELECT content_text FROM pages WHERE id = ?').bind(page).first<string>('content_text')).toBe('alarm metni');
  });

  it('a cold ensure writes nothing', async () => {
    const { id: db, schema } = await newDb(owner, 'Soğuk', [{ name: 'Not', type: 'rich_text' }]);
    await rows(owner, db, [{ title: 'S1', values: { [pid(schema, 'Not')]: [t('metin')] } }]);
    // A row as Plan 4 left it: no search_props.
    await e.DB.prepare(`UPDATE pages SET search_props = NULL WHERE parent_id = ?`).bind(db).run();
    const out = await runInDurableObject(ws(), async (inst: Workspace) => {
      inst.cache.evict(db);
      const holder = inst as unknown as { env: Env };
      const real = holder.env;
      const c = countingDb(real.DB);
      holder.env = { ...real, DB: c.db };
      try {
        await inst.ensure([db]);
        return { written: c.rowsWritten(), read: c.rowsRead(), cached: inst.cache.get(db) !== undefined };
      } finally {
        holder.env = real;
      }
    });
    expect(out.cached).toBe(true);
    expect(out.read).toBeGreaterThan(0);
    expect(out.written).toBe(0);
    expect(await e.DB.prepare('SELECT search_props FROM pages WHERE parent_id = ?').bind(db).first('search_props')).toBeNull();
  });

  it('the cron starts the backfill and resumes it from meta.backfill, also after it gave up', async () => {
    const before = await insertPage({ title: 'Önceki', createdBy: owner.id, teamspace: genel });
    const mark = await insertPage({ title: 'İşaret', createdBy: owner.id, teamspace: genel });
    const after = await insertPage({ title: 'Sonraki', createdBy: owner.id, teamspace: genel });
    for (const id of [before, mark, after]) {
      await oldBody(id, [para(t('gövde'))]);
      await e.DB.prepare(`UPDATE pages SET content_text = 'bayat' WHERE id = ?`).bind(id).run();
    }
    await setProgress(String(await ridOf(mark)));
    // As if the job had failed RETRY_MAX_TRIES times: no step due, no alarm.
    await runInDurableObject(ws(), async (inst: Workspace, state: DurableObjectState) => {
      inst.backfillStepMs = 3_600_000;
      await state.storage.delete(BACKFILL_AT_KEY);
      await state.storage.put('backfill_tries', 8);
      await state.storage.deleteAlarm();
      state.storage.sql.exec('DELETE FROM snapshot_due');
    });
    // Nothing else starts it: a call on the DO leaves it stopped.
    await runInDurableObject(ws(), (inst: Workspace) => inst.ensure([]));
    expect(await runInDurableObject(ws(), (_i: Workspace, state: DurableObjectState) => state.storage.get(BACKFILL_AT_KEY))).toBeUndefined();
    // The daily cron makes a step due now.
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), env as never);
    // Its step is due now: the alarm runs it (if it has not run already, runDurableObjectAlarm does),
    // from the page after meta.backfill on; its failed tries start from zero.
    await runDurableObjectAlarm(ws());
    expect(await runInDurableObject(ws(), (_i: Workspace, state: DurableObjectState) => state.storage.get('backfill_tries'))).toBeUndefined();
    const text = async (id: string) => e.DB.prepare('SELECT content_text FROM pages WHERE id = ?').bind(id).first<string>('content_text');
    expect([await text(before), await text(mark), await text(after)]).toEqual(['bayat', 'bayat', 'gövde']);
    expect(await progress()).toBe('done');
    // Once done, the cron starts nothing.
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: '17 3 * * *' }), env as never);
    expect(await runInDurableObject(ws(), (_i: Workspace, state: DurableObjectState) => state.storage.get(BACKFILL_AT_KEY))).toBeUndefined();
  });

  it('until a page is backfilled only its title is searched, never its body; afterwards its body is, without labels', async () => {
    // Migration 0022 clears every page's search_body that has a body (its labels, F1, are never matched).
    const migration = (e as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] }).TEST_MIGRATIONS.find((m) => m.name.startsWith('0022'))!;
    expect(migration.queries.map((x) => x.trim())).toContain('UPDATE pages SET search_body = NULL WHERE content_json IS NOT NULL');
    const child = await insertPage({ title: 'Saklı ikramiye', createdBy: owner.id, teamspace: genel });
    const page = await insertPage({ title: 'Eski sayfa mercan', createdBy: owner.id, teamspace: genel });
    // A body as the room copied it before 0022 (labels in its text), then 0022's clearing.
    await oldBody(page, [para(t('Yıllık kumbara raporu ')), { id: crypto.randomUUID(), type: 'subpage', props: { pageId: child, label: 'Saklı ikramiye' }, children: [] }]);
    await e.DB.prepare('UPDATE pages SET search_body = NULL WHERE id = ?').bind(page).run();
    await e.DB.prepare(`UPDATE pages SET title = 'Saklı', search_title = 'sakli' WHERE id = ?`).bind(child).run();
    const find = async (q: string) => {
      const res = await send('POST', '/api/search', owner, { q });
      expect(res.status).toBe(200);
      return (await res.json()) as { results: { id: string; hit: string; snippet: string | null }[] };
    };
    expect((await find('mercan')).results.map((r) => [r.id, r.hit])).toEqual([[page, 'title']]);
    expect((await find('kumbara')).results).toEqual([]);
    expect((await find('ikramiye')).results).toEqual([]);
    await setProgress(String((await ridOf(page)) - 1));
    await runAll();
    const found = await find('kumbara');
    expect(found.results.map((r) => [r.id, r.hit])).toEqual([[page, 'body']]);
    expect(found.results[0]!.snippet).toContain('kumbara');
    expect(found.results[0]!.snippet).not.toContain('ikramiye');
    expect((await find('ikramiye')).results).toEqual([]);
  });
});

describe('the backfill after a deploy (Task 6 review m7)', () => {
  it('the first wake after the migration that reset it starts the job once; later wakes read only DO storage', async () => {
    await setProgress('0');
    try {
      const first = await runInDurableObject(ws(), async (inst: Workspace, state) => {
        await state.storage.delete(BACKFILL_KICK_KEY);
        await state.storage.delete(BACKFILL_AT_KEY);
        const out = await inst.kickBackfill();
        return { out, at: await state.storage.get(BACKFILL_AT_KEY), kick: await state.storage.get(BACKFILL_KICK_KEY) };
      });
      expect(first.out).toEqual({ started: true });
      expect(first.at).toEqual(expect.any(Number));
      expect(first.kick).toBe(BACKFILL_KICK);
      const counted = await runInDurableObject(ws(), async (inst: Workspace) => {
        const holder = inst as unknown as { env: Env };
        const real = holder.env;
        const c = countingDb(real.DB);
        holder.env = { ...real, DB: c.db };
        try {
          return { out: await inst.kickBackfill(), calls: c.calls() };
        } finally {
          holder.env = real;
        }
      });
      expect(counted).toEqual({ out: null, calls: 0 });
    } finally {
      await setProgress('done');
      await runInDurableObject(ws(), (_inst: Workspace, state) => state.storage.delete(BACKFILL_AT_KEY));
    }
  });
});

describe('the block_index pass (Plan 7 Task 5, P7-R25/F18)', () => {
  const blockProgress = () => e.DB.prepare(`SELECT value FROM meta WHERE key = 'block_index_backfill'`).first<string>('value');
  const toggle = (text: string, kids: Block[]): Block => ({ id: crypto.randomUUID(), type: 'toggleListItem', props: {}, content: [t(text)], children: kids });

  it("indexes the containers of a page nobody opened, 200 pages a step through schedule(), and ends with meta.block_index_backfill = 'done'", async () => {
    // 1,000 pages written before migration 0030 (no room ever opened them): a toggle each; every
    // tenth also a column list (3 containers) and a nested toggle; every fifth no container at all.
    const n = 1000;
    const bodies: { id: string; blocks: Block[]; containers: string[] }[] = [];
    for (let i = 0; i < n; i++) {
      const inner = toggle('iç', [para(t('derin'))]);
      const outer = toggle(`Sayfa ${i}`, [para(t('içerik')), ...(i % 10 === 0 ? [inner] : [])]);
      const cols: Block = {
        id: crypto.randomUUID(), type: 'columnList', props: {}, children: [
          { id: crypto.randomUUID(), type: 'column', props: { width: 1 }, children: [para(t('sol'))] },
          { id: crypto.randomUUID(), type: 'column', props: { width: 1 }, children: [para(t('sağ'))] },
        ],
      };
      const blocks = i % 5 === 1 ? [para(t('düz'))] : [para(t('giriş')), outer, ...(i % 10 === 0 ? [cols] : [])];
      const containers = i % 5 === 1 ? [] : [outer.id, ...(i % 10 === 0 ? [inner.id, cols.id, ...cols.children.map((c) => c.id)] : [])];
      bodies.push({ id: crypto.randomUUID(), blocks, containers });
    }
    for (let i = 0; i < n; i += 100) {
      await e.DB.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_json, content_edited_at, created_by, created_at, edited_by, edited_at)
         SELECT j.value ->> '$.id', ?1, 'teamspace', 'teamspace', ?1, ?2, 'Eski', 'eski', '', j.value ->> '$.json', 5, ?3, 1, ?3, 1 FROM json_each(?4) j`,
      ).bind(genel, `t:${genel}`, owner.id, JSON.stringify(bodies.slice(i, i + 100).map((b) => ({ id: b.id, json: JSON.stringify(b.blocks) })))).run();
    }
    const first = await ridOf(bodies[0]!.id);
    await e.DB.prepare(`UPDATE meta SET value = ? WHERE key = 'block_index_backfill'`).bind(String(first - 1)).run();
    await setProgress('done');
    // A page whose room already wrote its rows keeps them (nothing written twice).
    await e.DB.prepare('INSERT INTO block_index (block_id, page_id) VALUES (?, ?)').bind(bodies[2]!.containers[0], bodies[2]!.id).run();

    // Each step as the alarm runs it (backfill(): the step, then schedule() sets the DO's one alarm to
    // the next one, BACKFILL_STEP_MS on; an hour here, so no alarm runs one behind the test's back).
    const steps: { progress: string | null; alarm: number | null; at: number | undefined }[] = [];
    const counting = { written: 0, read: 0 };
    for (let i = 0; i < 10 && (await blockProgress()) !== 'done'; i++) {
      steps.push(await runInDurableObject(ws(), async (inst: Workspace, state: DurableObjectState) => {
        inst.backfillStepMs = 3_600_000;
        const holder = inst as unknown as { env: Env };
        const real = holder.env;
        const c = countingDb(real.DB);
        holder.env = { ...real, DB: c.db };
        try {
          await inst.backfill();
        } finally {
          holder.env = real;
        }
        counting.written += c.rowsWritten();
        counting.read += c.rowsRead();
        return { progress: await blockProgress(), alarm: await state.storage.getAlarm(), at: await state.storage.get<number>(BACKFILL_AT_KEY) };
      }));
    }
    // 200 pages a step (the last rid of each 200 is the watermark), the next step due through the alarm.
    const rid = async (k: number) => String(await ridOf(bodies[k]!.id));
    expect(steps.map((s) => s.progress)).toEqual([await rid(199), await rid(399), await rid(599), await rid(799), 'done']);
    expect(BLOCK_INDEX_PAGES).toBe(200);
    for (const s of steps.slice(0, -1)) {
      expect(s.at).toBeGreaterThan(Date.now() + 3_000_000);
      expect(s.alarm).toBe(s.at);
    }
    expect(steps.at(-1)).toMatchObject({ at: undefined });
    // Every container indexed to its page, nothing else.
    const rows = (await e.DB.prepare(`SELECT block_id, page_id FROM block_index WHERE page_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(bodies.map((b) => b.id))).all<{ block_id: string; page_id: string }>()).results;
    const expected = bodies.flatMap((b) => b.containers.map((c) => ({ block_id: c, page_id: b.id })));
    const key = (r: { block_id: string }) => r.block_id;
    expect(rows.sort((a, b) => key(a).localeCompare(key(b)))).toEqual(expected.sort((a, b) => key(a).localeCompare(key(b))));
    console.log(`BLOCK_INDEX_BACKFILL 1000 pages, ${expected.length} containers: ${counting.written} rows written, ${counting.read} read, ${steps.length} steps`);
    // Spec §12: ~3 rows written a container (the row and its two indexes) plus, a step, the progress row and the day's budget row (P7-R98 F7).
    expect(counting.written).toBeLessThanOrEqual(expected.length * 3 + 2 * steps.length);
    // Done stays done; the cron starts nothing more.
    expect(await runInDurableObject(ws(), (inst: Workspace) => inst.startBackfill())).toEqual({ started: false });
  });

  it('past its daily budget of container rows the pass waits for the next daily cron, then goes on', async () => {
    const ids: { id: string; toggle: string }[] = [];
    const bodies = Array.from({ length: 300 }, () => {
      const tg = toggle('T', [para(t('iç'))]);
      const id = crypto.randomUUID();
      ids.push({ id, toggle: tg.id });
      return { id, json: JSON.stringify([tg]) };
    });
    for (let i = 0; i < bodies.length; i += 100) {
      await e.DB.prepare(
        `INSERT INTO pages (id, parent_id, parent_kind, space_kind, space_id, acl_id, title, search_title, search_body, content_json, created_by, created_at, edited_by, edited_at)
         SELECT j.value ->> '$.id', ?1, 'teamspace', 'teamspace', ?1, ?2, 'Bütçe', 'butce', '', j.value ->> '$.json', ?3, 1, ?3, 1 FROM json_each(?4) j`,
      ).bind(genel, `t:${genel}`, owner.id, JSON.stringify(bodies.slice(i, i + 100))).run();
    }
    await e.DB.prepare(`UPDATE meta SET value = ? WHERE key = 'block_index_backfill'`).bind(String((await ridOf(ids[0]!.id)) - 1)).run();
    await setProgress('done');
    // Nothing spent today yet.
    await e.DB.prepare(`DELETE FROM meta WHERE key = ?`).bind(BLOCK_INDEX_DAY_KEY).run();
    const step = () => runInDurableObject(ws(), async (inst: Workspace, state: DurableObjectState) => {
      inst.backfillStepMs = 3_600_000;
      inst.blockIndexDayContainers = 150;
      const r = await inst.backfill();
      return { ...r, at: await state.storage.get<number>(BACKFILL_AT_KEY), progress: await blockProgress() };
    });
    const count = async () => Number(await e.DB.prepare('SELECT COUNT(*) AS n FROM block_index WHERE block_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids.map((x) => x.toggle))).first('n'));
    // A hard cap (P7-R98 F7): the step stops after the last whole page that fits the day's 150, the
    // watermark there; the next step waits for the next daily cron.
    expect(await step()).toEqual({ done: false, at: undefined, progress: String(await ridOf(ids[149]!.id)) });
    expect(await count()).toBe(150);
    expect(await step()).toEqual({ done: false, at: undefined, progress: String(await ridOf(ids[149]!.id)) });
    // A page room's baseline counts against the same cap: past it, a walk's first read writes nothing.
    const fresh = await insertPage({ title: 'Taze', createdBy: owner.id, teamspace: genel });
    const tg = toggle('Taze aç', [para(t('iç'))]);
    await e.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind(JSON.stringify([tg]), fresh).run();
    const room = e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(fresh));
    const view = { pageId: fresh, uid: owner.id, agent: false, origin: 'https://ernation.test', lang: 'tr' as const, tz: 'UTC', times: { created_at: 1, edited_at: 1, created_by: owner.id, edited_by: owner.id } };
    await e.DB.prepare(`UPDATE meta SET value = ? WHERE key = ?`).bind(`${new Date().toISOString().slice(0, 10)} ${BLOCK_INDEX_DAY_CONTAINERS} x`, BLOCK_INDEX_DAY_KEY).run();
    expect((await room.blockChildren(null, null, 100, view)).ok).toBe(true);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM block_index WHERE page_id = ?').bind(fresh).first('n')).toBe(0);
    // The next day (the cron starts it again): the rest, and the room's next read indexes its page.
    await e.DB.prepare(`UPDATE meta SET value = '2000-01-01 0 x' WHERE key = ?`).bind(BLOCK_INDEX_DAY_KEY).run();
    expect(await step()).toMatchObject({ done: false, progress: String(await ridOf(ids[299]!.id)) });
    expect(await count()).toBe(300);
    expect((await room.blockChildren(null, null, 100, view)).ok).toBe(true);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM block_index WHERE page_id = ?').bind(fresh).first('n')).toBe(1);
  });

  it('an unreadable body is skipped, logged, and the pass goes on to the end (P7-R98 F6)', async () => {
    const good = [toggle('bir', [para(t('a'))]), toggle('iki', [para(t('b'))])];
    const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    // The middle page: a block without children (the room's reader takes it, containerIds did not), and one that is not JSON.
    const bodies = [JSON.stringify([good[0]]), JSON.stringify([{ id: crypto.randomUUID(), type: 'toggleListItem', props: {}, content: [] }, { id: 'x', type: 'paragraph', children: null }]), JSON.stringify([good[1]])];
    for (const [i, id] of ids.entries()) await insertPage({ title: `Okunmaz ${i}`, createdBy: owner.id, teamspace: genel }).then((pid) => e.DB.prepare('UPDATE pages SET id = ?2, content_json = ?3 WHERE id = ?1').bind(pid, id, bodies[i]).run());
    const broken = await insertPage({ title: 'Bozuk', createdBy: owner.id, teamspace: genel });
    await e.DB.prepare('UPDATE pages SET content_json = ? WHERE id = ?').bind('{"children":[{', broken).run();
    await e.DB.prepare(`UPDATE meta SET value = ? WHERE key = 'block_index_backfill'`).bind(String((await ridOf(ids[0]!)) - 1)).run();
    await e.DB.prepare(`DELETE FROM meta WHERE key = ?`).bind(BLOCK_INDEX_DAY_KEY).run();
    await setProgress('done');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const r = await runInDurableObject(ws(), (inst: Workspace) => {
        inst.backfillStepMs = 3_600_000;
        return inst.backfill();
      });
      expect(r).toEqual({ done: true });
      expect(warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('BLOCK_INDEX_BODY_SKIPPED'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
    expect(await blockProgress()).toBe('done');
    const rows = (await e.DB.prepare('SELECT block_id, page_id FROM block_index WHERE page_id IN (SELECT value FROM json_each(?)) ORDER BY block_id').bind(JSON.stringify(ids)).all()).results;
    expect(rows).toEqual([{ block_id: good[0]!.id, page_id: ids[0] }, { block_id: good[1]!.id, page_id: ids[2] }].sort((a, b) => a.block_id.localeCompare(b.block_id)));
  });

  it('a body written meanwhile is not indexed from the old read; a page without a body costs nothing', async () => {
    const old = toggle('eski', [para(t('iç'))]);
    const page = await insertPage({ title: 'Yarış', createdBy: owner.id, teamspace: genel });
    const empty = await insertPage({ title: 'Boş', createdBy: owner.id, teamspace: genel });
    await e.DB.prepare('UPDATE pages SET content_json = ?, content_edited_at = 5 WHERE id = ?').bind(JSON.stringify([old]), page).run();
    await e.DB.prepare(`UPDATE meta SET value = ? WHERE key = 'block_index_backfill'`).bind(String((await ridOf(page)) - 1)).run();
    await setProgress('done');
    // The room copies a new body between the step's read and its write: the write sees another content_edited_at.
    const { blockIndexStep } = await import('../src/databases/backfill');
    let n = 0;
    const racing = new Proxy(e.DB, {
      get(target, key) {
        if (key === 'batch') {
          return async (s: D1PreparedStatement[]) => {
            if (n++ === 1) await target.prepare('UPDATE pages SET content_edited_at = 6 WHERE id = ?').bind(page).run();
            return target.batch(s);
          };
        }
        const v = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const r = await blockIndexStep(racing as D1Database);
    expect(r.done).toBe(true);
    expect(await e.DB.prepare('SELECT COUNT(*) AS n FROM block_index WHERE page_id IN (?, ?)').bind(page, empty).first('n')).toBe(0);
    expect(await blockProgress()).toBe('done');
  });
});

describe('the parent_block pass (Plan 7 Task 9c, P7-R111; review round 2)', () => {
  const blk = (type: string, props: Record<string, unknown>, children: Block[] = [], id: string = crypto.randomUUID()): Block =>
    ({ id, type, props, ...(type === 'paragraph' || type === 'toggleListItem' ? { content: [t('x')] } : {}), children }) as unknown as Block;
  const placed = async (id: string) => (await e.DB.prepare('SELECT parent_block FROM databases WHERE page_id = ?').bind(id).first<{ parent_block: string | null }>())!.parent_block;
  const spentToday = async () => {
    const v = await e.DB.prepare('SELECT value FROM meta WHERE key = ?').bind(BLOCK_INDEX_DAY_KEY).first<string>('value');
    return v ? Number(v.split(' ')[1]) : 0;
  };
  /** Every database without a known place but `keep` is given one (other tests' leftovers out of the way). */
  const settleOthers = (keep: string[]) => e.DB.prepare(`UPDATE databases SET parent_block = '' WHERE parent_block IS NULL AND page_id NOT IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(keep)).run();
  const stepAll = async () => {
    for (let i = 0; i < 10; i++) {
      const r = await runInDurableObject(ws(), (inst: Workspace) => {
        inst.backfillStepMs = 3_600_000;
        return inst.backfill();
      });
      if (r.done) return;
    }
    throw new Error('the backfill did not end');
  };

  it('0038 leaves the block_index pass alone; every database with no known place gets one from its parent\'s D1 body, charged only for the rows it writes; the cron starts it while one is left', async () => {
    const migration = (e as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] }).TEST_MIGRATIONS.find((m) => m.name.startsWith('0038'))!;
    expect(migration.queries.join('\n')).not.toContain('block_index_backfill');
    expect(BACKFILL_KICK).toBe('0038');

    const holder = await insertPage({ title: 'Eski tutucu', createdBy: owner.id, teamspace: genel });
    const inline = (await newDb(owner, 'Eski satır içi', [], [], { parent: holder, subpageBlock: false })).id;
    const full = (await newDb(owner, 'Eski tam sayfa', [], [], { parent: holder, subpageBlock: false })).id;
    const top = (await newDb(owner, 'Eski üstte', [], [], { parent: holder, subpageBlock: false })).id;
    const loose = (await newDb(owner, 'Gövdesiz', [], [], { parent: holder, subpageBlock: false })).id;
    const tsTop = (await (await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: genel }, title: 'Teamspace tablosu', properties: [] })).json() as { page: { id: string } }).page.id;
    const c1 = crypto.randomUUID();
    const c2 = crypto.randomUUID();
    const body = [
      blk('database', { databaseId: top, linkId: '' }),
      blk('columnList', {}, [blk('column', {}, [blk('database', { databaseId: inline, linkId: '' })], c1), blk('column', {}, [blk('subpage', { pageId: full, label: 'Eski tam sayfa' })], c2)]),
    ];
    // A body written before 0038 (no room opened since), its containers indexed (the block_index pass did that long ago).
    await e.DB.prepare('UPDATE pages SET content_json = ?2, content_edited_at = 5 WHERE id = ?1').bind(holder, JSON.stringify(body)).run();
    await e.DB.prepare('INSERT INTO block_index (block_id, page_id) VALUES (?1, ?3), (?2, ?3)').bind(c1, c2, holder).run();
    // Another page naming `top` in a column is not its parent.
    const stray = await insertPage({ title: 'Başka sayfa', createdBy: owner.id, teamspace: genel });
    await e.DB.prepare('UPDATE pages SET content_json = ?2, content_edited_at = 5 WHERE id = ?1')
      .bind(stray, JSON.stringify([blk('columnList', {}, [blk('column', {}, [blk('subpage', { pageId: top, label: 'x' })]), blk('column', {}, [blk('paragraph', {})])])])).run();
    const mine = [inline, full, top, loose, tsTop];
    await e.DB.prepare('UPDATE databases SET parent_block = NULL WHERE page_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(mine)).run();
    // One already known: no write, no budget.
    const known = (await newDb(owner, 'Bilinen', [], [], { parent: holder, subpageBlock: false })).id;
    await e.DB.prepare(`UPDATE databases SET parent_block = '' WHERE page_id = ?`).bind(known).run();
    await settleOthers(mine);
    await e.DB.prepare(`UPDATE meta SET value = 'done' WHERE key IN ('backfill', 'block_index_backfill')`).run();
    await e.DB.prepare(`DELETE FROM meta WHERE key = ?`).bind(BLOCK_INDEX_DAY_KEY).run();
    // Both other passes done: the daily cron still starts the job, since databases wait for a place.
    // Writes are counted from the start: the alarm startBackfill sets may run the first step before
    // the direct call does (under load), and either one's writes count.
    const counted = await runInDurableObject(ws(), async (inst: Workspace) => {
      inst.backfillStepMs = 3_600_000;
      const holderEnv = inst as unknown as { env: Env };
      const real = holderEnv.env;
      const c = countingDb(real.DB);
      holderEnv.env = { ...real, DB: c.db };
      try {
        expect(await inst.startBackfill()).toEqual({ started: true });
        await inst.backfill();
      } finally {
        holderEnv.env = real;
      }
      return { written: c.rowsWritten() };
    });
    await stepAll();
    expect([await placed(inline), await placed(full), await placed(top), await placed(loose), await placed(tsTop), await placed(known)]).toEqual([c1, c2, '', '', '', '']);
    // The day's budget: the five rows written, not the containers (already indexed) nor the known one.
    expect(await spentToday()).toBe(5);
    expect(counted.written).toBeGreaterThan(0);
    // Nothing left: the cron starts nothing.
    expect(await runInDurableObject(ws(), (inst: Workspace) => inst.startBackfill())).toEqual({ started: false });
    const token = ((await (await send('POST', '/api/tokens', owner, { label: 'Geri doldurma' })).json()) as { token: string }).token;
    const ds = (await (await SELF.fetch(`${ORIGIN}/v1/data_sources/${inline}`, { headers: { authorization: `Bearer ${token}`, 'notion-version': '2025-09-03' } })).json()) as { database_parent: unknown };
    expect(ds.database_parent).toEqual({ type: 'block_id', block_id: c1 });
  });

  it('a race: a room copy landing between the pass\'s read and its write keeps the room\'s value (the pass writes only into a still-unknown place of a body it read)', async () => {
    const holder = await insertPage({ title: 'Yarışan tutucu', createdBy: owner.id, teamspace: genel });
    const db = (await newDb(owner, 'Yarışan kaynak', [], [], { parent: holder, subpageBlock: false })).id;
    const col = crypto.randomUUID();
    const roomCol = crypto.randomUUID();
    await e.DB.prepare('UPDATE pages SET content_json = ?2, content_edited_at = 5 WHERE id = ?1')
      .bind(holder, JSON.stringify([blk('columnList', {}, [blk('column', {}, [blk('database', { databaseId: db, linkId: '' })], col), blk('column', {}, [blk('paragraph', {})])])])).run();
    await e.DB.prepare('UPDATE databases SET parent_block = NULL WHERE page_id = ?').bind(db).run();
    await settleOthers([db]);
    await e.DB.prepare(`DELETE FROM meta WHERE key = ?`).bind(BLOCK_INDEX_DAY_KEY).run();
    const { parentBlockStep } = await import('../src/databases/backfill');
    // Between the step's read and its write a room copies a newer body, with the database now in another column.
    let n = 0;
    const racing = new Proxy(e.DB, {
      get(target, prop) {
        if (prop !== 'batch') return Reflect.get(target, prop).bind(target);
        return async (stmts: D1PreparedStatement[]) => {
          if (n++ === 1) {
            await e.DB.batch([
              e.DB.prepare('UPDATE pages SET content_edited_at = 9 WHERE id = ?').bind(holder),
              e.DB.prepare('UPDATE databases SET parent_block = ? WHERE page_id = ?').bind(roomCol, db),
            ]);
          }
          return target.batch(stmts);
        };
      },
    });
    const r = await parentBlockStep(racing as D1Database);
    expect(n).toBe(2);
    expect(r.placed).toBe(0);
    expect(await placed(db)).toBe(roomCol);
    // Charged only for rows written: the claimed row went back to the day's budget.
    expect(await spentToday()).toBe(0);
    // Without the race the same step writes it.
    await e.DB.prepare('UPDATE databases SET parent_block = NULL WHERE page_id = ?').bind(db).run();
    await e.DB.prepare('UPDATE pages SET content_edited_at = 5 WHERE id = ?').bind(holder).run();
    expect((await parentBlockStep(e.DB)).placed).toBe(1);
    expect(await placed(db)).toBe(col);
    expect(await spentToday()).toBe(1);
  });

  it('one daily budget for both passes: what the block_index pass spent today the parent_block pass cannot, and it waits for the next day', async () => {
    const holder = await insertPage({ title: 'Bütçe tutucu', createdBy: owner.id, teamspace: genel });
    const dbs = [
      (await newDb(owner, 'Bütçe 1', [], [], { parent: holder, subpageBlock: false })).id,
      (await newDb(owner, 'Bütçe 2', [], [], { parent: holder, subpageBlock: false })).id,
    ];
    await e.DB.prepare('UPDATE databases SET parent_block = NULL WHERE page_id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(dbs)).run();
    await settleOthers(dbs);
    const { parentBlockStep } = await import('../src/databases/backfill');
    const today = new Date().toISOString().slice(0, 10);
    // The block_index pass spent all but one container row of today's cap: the parent_block pass places one, then waits.
    await e.DB.prepare(`INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).bind(BLOCK_INDEX_DAY_KEY, `${today} ${BLOCK_INDEX_DAY_CONTAINERS - 1} x`).run();
    expect(await parentBlockStep(e.DB)).toEqual({ done: false, placed: 1, paused: true });
    expect(await spentToday()).toBe(BLOCK_INDEX_DAY_CONTAINERS);
    expect(await parentBlockStep(e.DB)).toEqual({ done: false, placed: 0, paused: true });
    expect((await Promise.all(dbs.map(placed))).filter((v) => v === null)).toHaveLength(1);
    // The next day the shared budget is fresh: the last one is placed.
    await e.DB.prepare(`UPDATE meta SET value = '2000-01-01 0 x' WHERE key = ?`).bind(BLOCK_INDEX_DAY_KEY).run();
    expect((await parentBlockStep(e.DB)).placed).toBe(1);
    expect((await Promise.all(dbs.map(placed))).filter((v) => v === null)).toHaveLength(0);
    expect(await spentToday()).toBe(1);
  });
});
