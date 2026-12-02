import { env, runInDurableObject } from 'cloudflare:test';
import { blocksToText, normalizeForSearch, type Block, type InlineContent, type Schema } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { BACKFILL_AT_KEY } from '../src/databases/backfill';
import type { Workspace } from '../src/databases/workspace-do';
import type { Env } from '../src/env';
import { dbHelpers, pid, rows } from './db-helpers';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, type Who } from './helpers';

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

  it('a restarted DO resumes from meta.backfill', async () => {
    const before = await insertPage({ title: 'Önceki', createdBy: owner.id, teamspace: genel });
    const mark = await insertPage({ title: 'İşaret', createdBy: owner.id, teamspace: genel });
    const after = await insertPage({ title: 'Sonraki', createdBy: owner.id, teamspace: genel });
    for (const id of [before, mark, after]) {
      await oldBody(id, [para(t('gövde'))]);
      await e.DB.prepare(`UPDATE pages SET content_text = 'bayat' WHERE id = ?`).bind(id).run();
    }
    await setProgress(String(await ridOf(mark)));
    // A new instance (as after a deploy or an eviction): its constructor reads meta.backfill and
    // makes a step due now on the DO's one alarm.
    const fresh = e.WORKSPACE.get(e.WORKSPACE.idFromName('restarted'));
    const started = await runInDurableObject(fresh, async (_inst: Workspace, state: DurableObjectState) => ({
      at: await state.storage.get<number>(BACKFILL_AT_KEY),
      alarm: await state.storage.getAlarm(),
    }));
    if (started.at !== undefined) expect(started.alarm).not.toBeNull();
    else expect(await progress()).toBe('done'); // the alarm already ran it
    await runAll(fresh);
    const text = async (id: string) => e.DB.prepare('SELECT content_text FROM pages WHERE id = ?').bind(id).first<string>('content_text');
    expect([await text(before), await text(mark), await text(after)]).toEqual(['bayat', 'bayat', 'gövde']);
    expect(await progress()).toBe('done');
    // Once done, a new instance starts nothing.
    const again = e.WORKSPACE.get(e.WORKSPACE.idFromName('restarted-again'));
    expect(await runInDurableObject(again, (_inst: Workspace, state: DurableObjectState) => state.storage.get(BACKFILL_AT_KEY))).toBeUndefined();
  });
});
