import { createExecutionContext, env, SELF, waitOnExecutionContext } from 'cloudflare:test';
import type { Block, Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { PREVIEW_BLOCKS, PREVIEW_BYTES } from '../src/pages/previews';

/** The rows read pinned for 50 previews (measured, spec §12). */
const PREVIEWS_50_ROWS = 370;
import { bootstrapOwner, countingDb, createTeamspace, insertPage, mintToken, newUser, ORIGIN, send, type Who } from './helpers';
import { dbHelpers, ops, pid, rows } from './db-helpers';

// Card previews (Plan 5 Task 6, F12): POST /api/pages/previews { ids ≤ 50 } answers the first ~2 KB
// of each body the caller may read, cut at a block boundary, in one D1 call after the session
// check; a page the caller cannot see (or that does not exist) is simply absent.

const e = env as unknown as Env;
let owner: Who;
let ali: Who;
let bea: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@onizleme.test');
  ali = await newUser(owner, 'ali@onizleme.test', 'member');
  bea = await newUser(owner, 'bea@onizleme.test', 'member');
  ts = await createTeamspace(owner, 'Önizleme alanı', 'closed');
});

/** A page of the teamspace with its own ACL: the owner (full) and the given people at the given levels. */
async function pageFor(grants: [Who, Level][], title = 'Kart'): Promise<string> {
  const id = await insertPage({ title, createdBy: owner.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id = ?1`).bind(id),
    // The owner writes the bodies.
    ...[[owner, 'full'] as [Who, Level], ...grants].map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}

const para = (text: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] }) as unknown as Block;

async function withBody(id: string, blocks: Block[]) {
  const res = await send('PUT', `/api/pages/${id}/content`, owner, { mode: 'replace', blocks });
  expect(res.status).toBe(200);
}

type Answer = { previews: { id: string; edited_at: number; blocks: { type: string; content?: { text: string }[] }[] }[] };
const previews = (who: Who, ids: unknown) => send('POST', '/api/pages/previews', who, { ids });
const textOf = (b: Answer['previews'][number]['blocks'][number]) => (b.content ?? []).map((c) => c.text).join('');

describe('POST /api/pages/previews', () => {
  it('previews of 3 pages return their first blocks in one D1 call', async () => {
    const pages = [];
    for (const n of [1, 2, 3]) {
      const id = await pageFor([[ali, 'view']], `Kart ${n}`);
      await withBody(id, [para(`Birinci ${n}`), para(`İkinci ${n}`)]);
      pages.push(id);
    }
    const counting = countingDb(e.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/pages/previews`, { method: 'POST', headers: { cookie: ali.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ids: pages }) }),
      { ...e, DB: counting.db } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Answer;
    const byId = new Map(body.previews.map((p) => [p.id, p.blocks.map(textOf)]));
    expect(Object.fromEntries(byId)).toEqual(Object.fromEntries(pages.map((id, i) => [id, [`Birinci ${i + 1}`, `İkinci ${i + 1}`]])));
    // The session check (1) and the previews' one statement (1). Measured: rows read printed (spec §12).
    expect(counting.calls()).toBe(2);
    console.log(`[measure] previews of 3 pages: ${counting.rowsRead()} rows read in ${counting.calls()} D1 calls`);
    // Measured 43 (65 before review M1; 37 before re-review N1 moved the body read after the rank):
    // the session, the pages, one rank per distinct ACL (here three custom ones), each visible body by id.
    expect(counting.rowsRead()).toBeLessThanOrEqual(45);
  });

  it('a page the caller cannot see is absent, not an error', async () => {
    const seen = await pageFor([[ali, 'view'], [bea, 'view']]);
    const secret = await pageFor([[ali, 'full']], 'Gizli kart');
    await withBody(seen, [para('Açık')]);
    await withBody(secret, [para('Gizli içerik')]);
    const unknown = crypto.randomUUID();
    const res = await previews(bea, [seen, secret, unknown]);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('Gizli');
    expect(text).not.toContain(secret);
    expect((JSON.parse(text) as Answer).previews.map((p) => p.id)).toEqual([seen]);
    // A trashed page is not previewed either.
    await e.DB.prepare('UPDATE pages SET trashed_at = ?2 WHERE id = ?1').bind(seen, Date.now()).run();
    expect(((await (await previews(bea, [seen])).json()) as Answer).previews).toEqual([]);
  });

  it('51 ids → invalid_request', async () => {
    const ids = Array.from({ length: 51 }, () => crypto.randomUUID());
    const res = await previews(ali, ids);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_request');
    for (const bad of [null, 'x', [42], ['not-an-id']]) expect((await previews(ali, bad)).status).toBe(400);
    expect((await previews(ali, ids.slice(0, 50))).status).toBe(200);
  });

  it('a body over 2 KB is cut at a block boundary', async () => {
    const id = await pageFor([[ali, 'view']]);
    // Ten paragraphs of ~400 bytes: the preview keeps the first whole ones within PREVIEW_BYTES.
    const blocks = Array.from({ length: 10 }, (_, i) => para(`${i}:${'ç'.repeat(190)}`));
    await withBody(id, blocks);
    const res = await previews(ali, [id]);
    const [p] = ((await res.json()) as Answer).previews;
    expect(p).toBeDefined();
    const kept = p!.blocks;
    expect(kept.length).toBeGreaterThan(1);
    expect(kept.length).toBeLessThan(10);
    expect(kept.map(textOf)).toEqual(blocks.slice(0, kept.length).map((b) => `${blocks.indexOf(b)}:${'ç'.repeat(190)}`));
    expect(new TextEncoder().encode(JSON.stringify(kept)).length).toBeLessThanOrEqual(PREVIEW_BYTES + 200);
    // An empty page answers no blocks; every preview carries its body's own edit time (review M2).
    const empty = await pageFor([[ali, 'view']]);
    const [blank] = ((await (await previews(ali, [empty])).json()) as Answer).previews;
    expect(blank).toEqual({ id: empty, edited_at: expect.any(Number), blocks: [] });
    expect(p!.edited_at).toBeGreaterThanOrEqual(blank!.edited_at - 60_000);
  });

  it('blocks come in body order (by index, never by scan order), and the body time follows a save (review M2, M12)', async () => {
    const id = await pageFor([[ali, 'view']]);
    await withBody(id, ['a', 'b', 'c', 'd'].map((x) => para(x)));
    const first = ((await (await previews(ali, [id])).json()) as Answer).previews[0]!;
    expect(first.blocks.map(textOf)).toEqual(['a', 'b', 'c', 'd']);
    await new Promise((r) => setTimeout(r, 5));
    await withBody(id, [para('yeni')]);
    const second = ((await (await previews(ali, [id])).json()) as Answer).previews[0]!;
    expect(second.blocks.map(textOf)).toEqual(['yeni']);
    expect(second.edited_at).toBeGreaterThan(first.edited_at);
  });

  /** Rows read by one previews call of `who` for `ids` (the session check included). */
  async function readsOf(who: Who, ids: string[]): Promise<{ rows: number; answer: Answer }> {
    const counting = countingDb(e.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/pages/previews`, { method: 'POST', headers: { cookie: who.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ids }) }),
      { ...e, DB: counting.db } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    return { rows: counting.rowsRead(), answer: (await res.json()) as Answer };
  }

  it('a page the caller cannot see costs the same reads whatever its body, and as a trashed one; a body is read only once the page is visible (re-review N1)', async () => {
    const big = await pageFor([[ali, 'full']], 'Büyük gizli');
    const small = await pageFor([[ali, 'full']], 'Küçük gizli');
    // Trashed, on the same kind of list as the hidden ones.
    const trashed = await pageFor([[ali, 'full']], 'Silinmiş');
    await withBody(big, Array.from({ length: 400 }, (_, i) => para(`${i} ${'x'.repeat(300)}`)));
    await e.DB.prepare('UPDATE pages SET trashed_at = ?2 WHERE id = ?1').bind(trashed, Date.now()).run();
    const hiddenBig = await readsOf(bea, [big]);
    const hiddenSmall = await readsOf(bea, [small]);
    const gone = await readsOf(bea, [trashed]);
    const unknown = await readsOf(bea, [crypto.randomUUID()]);
    for (const r of [hiddenBig, hiddenSmall, gone, unknown]) expect(r.answer.previews).toEqual([]);
    console.log(`[measure] previews of one id (bea): hidden with a 120 KB body ${hiddenBig.rows}, hidden and empty ${hiddenSmall.rows}, trashed ${gone.rows}, unknown ${unknown.rows} rows read`);
    // The body never decides the cost: the page row and its rank do, as for any page by id.
    expect(hiddenBig.rows).toBe(hiddenSmall.rows);
    expect(gone.rows).toBe(hiddenSmall.rows);
    expect(unknown.rows).toBeLessThanOrEqual(hiddenSmall.rows);
  });

  it('rows on the database\'s access list and rows with their own share, in one call: each by its own list (re-review N5)', async () => {
    const dbRes = await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Karışık erişim' });
    const db = ((await dbRes.json()) as { page: { id: string } }).page.id;
    // The database: ali (view) and bea (view) through the teamspace list.
    await e.DB.batch([
      e.DB.prepare('INSERT OR REPLACE INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`t:${ts}`, `u:${ali.id}`, 'view'),
      e.DB.prepare('INSERT OR REPLACE INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`t:${ts}`, `u:${bea.id}`, 'view'),
    ]);
    const r = await send('POST', `/api/databases/${db}/rows`, owner, { rows: [{ title: 'Ortak 1' }, { title: 'Ortak 2' }, { title: 'Yalnız ali' }, { title: 'Yalnız can' }] });
    const [a1, a2, onlyAli, onlyCan] = ((await r.json()) as { rows: { id: string }[] }).rows.map((x) => x.id);
    for (const id of [a1!, a2!, onlyAli!, onlyCan!]) await withBody(id, [para(`gövde ${id.slice(0, 4)}`)]);
    // A guest: only the pages shared with them.
    const can = await newUser(owner, 'can@onizleme.test', 'guest');
    // "Yalnız ali": its own share leaving bea out. "Yalnız can": its own share granting can, whom the database does not.
    await e.DB.batch([
      e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1 WHERE id IN (?1, ?2)`).bind(onlyAli, onlyCan),
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${onlyAli}`, `u:${ali.id}`, 'view'),
      e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${onlyCan}`, `u:${can.id}`, 'view'),
    ]);
    const ids = [a1!, a2!, onlyAli!, onlyCan!];
    const seen = async (who: Who) => ((await (await previews(who, ids)).json()) as Answer).previews.map((p) => p.id).sort();
    expect(await seen(ali)).toEqual([a1!, a2!, onlyAli!].sort());
    expect(await seen(bea)).toEqual([a1!, a2!].sort());
    expect(await seen(can)).toEqual([onlyCan!]);
  });

  it('previews show a granted row only (Plan 5b)', async () => {
    const guest = await newUser(owner, 'misafir@onizleme.test', 'guest');
    const { newDb } = dbHelpers(() => ({ owner, teamspace: ts }));
    const { id: db, schema } = await newDb(owner, 'Görevler', [{ name: 'Sorumlu', type: 'people' }]);
    const sorumlu = pid(schema, 'Sorumlu');
    await ops(owner, db, [{ op: 'update', id: sorumlu, config: { row_access: 'view' } }]);
    const [a, b] = await rows(owner, db, [{ title: 'A' }, { title: 'B' }]);
    for (const id of [a.id, b.id]) await withBody(id, [para(`gövde ${id}`)]);
    // The guest is listed on A only (written straight into D1: the triggers derive the grant).
    await e.DB.prepare(`UPDATE pages SET props = json_set(COALESCE(props, '{}'), '$."' || ?2 || '"', json(?3)) WHERE id = ?1`).bind(a.id, sorumlu, JSON.stringify([guest.id])).run();
    const res = await previews(guest, [a.id, b.id, db]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Answer;
    expect(body.previews.map((p) => p.id)).toEqual([a.id]);
    expect(textOf(body.previews[0]!.blocks[0]!)).toBe(`gövde ${a.id}`);
  });

  it('50 rows of a teamspace database with 12-block bodies: one D1 call, the rank read once per ACL (review M1)', async () => {
    const dbRes = await send('POST', '/api/databases', owner, { parent: { kind: 'teamspace', id: ts }, title: 'Önizleme panosu' });
    const db = ((await dbRes.json()) as { page: { id: string } }).page.id;
    await e.DB.prepare('INSERT OR REPLACE INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`t:${ts}`, `u:${ali.id}`, 'view').run();
    const ids: string[] = [];
    for (let i = 0; i < 50; i += 20) {
      const r = await send('POST', `/api/databases/${db}/rows`, owner, { rows: Array.from({ length: Math.min(20, 50 - i) }, (_, k) => ({ title: `Kart ${i + k}` })) });
      ids.push(...((await r.json()) as { rows: { id: string }[] }).rows.map((x) => x.id));
    }
    // Twelve short blocks and a long tail (the tail is never read as rows).
    for (const id of ids) await withBody(id, Array.from({ length: 30 }, (_, k) => para(`Blok ${k}`)));
    const counting = countingDb(e.DB);
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`${ORIGIN}/api/pages/previews`, { method: 'POST', headers: { cookie: ali.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ids }) }),
      { ...e, DB: counting.db } as never,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Answer;
    expect(body.previews).toHaveLength(50);
    expect(body.previews[0]!.blocks.length).toBeGreaterThan(1);
    expect(body.previews[0]!.blocks.length).toBeLessThanOrEqual(PREVIEW_BLOCKS);
    expect(counting.calls()).toBe(2);
    console.log(`[measure] previews of 50 rows (12+ blocks each, one teamspace ACL): ${counting.rowsRead()} rows read in ${counting.calls()} D1 calls`);
    // Measured 362 (spec §12; 4,014 before review M1, 270 before re-review N1): the session, the 50
    // pages' access columns (by id, then from the materialized set), one rank for their one ACL, and
    // each visible body by id after it; the blocks are expressions, no rows.
    expect(counting.rowsRead()).toBeLessThanOrEqual(PREVIEWS_50_ROWS);
  });
});

// A preview masks references to pages its reader cannot see, for every caller (final review F3,
// P7-R113): a mention, a link and a sub-page block of a hidden page read exactly as ones of a page
// that does not exist, with neither id nor title, for a web session and for an access token alike.
describe('POST /api/pages/previews masks hidden references', () => {
  const mention = (id: string, label: string) => ({ type: 'mention', props: { kind: 'page', id, date: '', label } });
  const naming = (id: string): Block[] =>
    [
      { id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text: 'Bak: ', styles: {} }, mention(id, 'Gizli plan'), { type: 'link', href: `/p/${id}`, content: [{ type: 'text', text: 'bağ', styles: {} }] }], children: [] },
      { id: crypto.randomUUID(), type: 'subpage', props: { pageId: id, label: 'Gizli plan' }, children: [] },
    ] as unknown as Block[];
  /** The answer without block ids, which differ between two pages. */
  const shape = (a: Answer) => JSON.stringify(a.previews.map((p) => p.blocks)).replaceAll(/"id":"[0-9a-f-]{36}",?/g, '');

  it('a web session and a token read a hidden page mention as a missing one; a visible one stays, by id only (P5b-R45)', async () => {
    const secret = await pageFor([], 'Gizli plan');
    const open = await pageFor([[bea, 'view']], 'Açık plan');
    const named = await pageFor([[bea, 'view']], 'Gizliye bakan');
    const none = await pageFor([[bea, 'view']], 'Yoğa bakan');
    const seen = await pageFor([[bea, 'view']], 'Açığa bakan');
    await withBody(named, naming(secret));
    await withBody(none, naming(crypto.randomUUID()));
    await withBody(seen, naming(open));
    const token = await mintToken(bea);
    const asToken = async (ids: string[]) => {
      const res = await SELF.fetch(`${ORIGIN}/api/pages/previews`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ids }) });
      return res;
    };
    for (const [who, read] of [
      ['session', (ids: string[]) => previews(bea, ids)],
      ['token', asToken],
    ] as const) {
      const a = (await (await read([named])).json()) as Answer;
      const b = (await (await read([none])).json()) as Answer;
      const text = JSON.stringify(a);
      expect(text, who).not.toContain(secret);
      expect(text, who).not.toContain('Gizli plan');
      expect(shape(a), who).toBe(shape(b));
      const c = JSON.stringify(await (await read([seen])).json());
      expect(c, who).toContain(open);
      // A visible page's reference stays, by its id only: a title stored before P5b-R45 is not served (the card draws the reader's).
      expect(c, who).not.toContain('Gizli plan');
    }
  });

  it('previews naming no page still answer in one D1 call after the session; naming pages costs one more', async () => {
    const plain = await pageFor([[ali, 'view']], 'Düz');
    await withBody(plain, [para('Sadece yazı')]);
    const hidden = await pageFor([], 'Gizli');
    const ref = await pageFor([[ali, 'view']], 'Bakan');
    await withBody(ref, naming(hidden));
    for (const [ids, calls] of [[[plain], 2], [[plain, ref], 3]] as const) {
      const counting = countingDb(e.DB);
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/pages/previews`, { method: 'POST', headers: { cookie: ali.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ids }) }),
        { ...e, DB: counting.db } as never,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(200);
      expect(JSON.stringify(await res.json())).not.toContain(hidden);
      expect(counting.calls()).toBe(calls);
    }
  });
});
