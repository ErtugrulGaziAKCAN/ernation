import { env } from 'cloudflare:test';
import type { Block, Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { PREVIEW_BYTES, previewsBody } from '../src/pages/previews';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, send, type Who } from './helpers';

// POST /api/pages/previews (F12, Plan 5 Task 12, the gallery's card previews): the first ~2 KB of
// each page's body, in one D1 call, the rank checked in SQL. A page the caller cannot see (or that
// does not exist, or is in the trash) is simply absent: never an error, never its content.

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

const para = (text: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });

/** A page of the teamspace with its own ACL (exactly `grants`) and `blocks` as its body. */
async function pageWith(blocks: Block[], grants: [Who, Level][]): Promise<string> {
  const id = await insertPage({ title: 'Önizlenen', createdBy: owner.id, teamspace: ts });
  await e.DB.batch([
    e.DB.prepare(`UPDATE pages SET acl_id = 'c:' || id, perm_custom = 1, content_json = ?2 WHERE id = ?1`).bind(id, JSON.stringify(blocks)),
    ...grants.map(([who, level]) => e.DB.prepare('INSERT INTO acl_grants (acl_id, principal, level) VALUES (?, ?, ?)').bind(`c:${id}`, `u:${who.id}`, level)),
  ]);
  return id;
}

const post = (who: Who, body: unknown) => send('POST', '/api/pages/previews', who, body);
type Answer = { previews: { id: string; blocks: Block[] }[] };
const textOf = (b: Block) => (b.content as { text: string }[]).map((c) => c.text).join('');

describe('POST /api/pages/previews', () => {
  it('previews of 3 pages return their first blocks in one D1 call', async () => {
    const ids = [
      await pageWith([para('Bir'), para('İki')], [[ali, 'view']]),
      await pageWith([para('Üç')], [[ali, 'edit']]),
      await pageWith([], [[ali, 'view']]),
    ];
    const counting = countingDb(e.DB);
    const out = await previewsBody(counting.db, { id: ali.id }, ids);
    expect(counting.calls()).toBe(1);
    expect(out.previews.map((p) => [p.id, p.blocks.map(textOf)])).toEqual([
      [ids[0], ['Bir', 'İki']],
      [ids[1], ['Üç']],
      [ids[2], []],
    ]);
    // Over HTTP the same answer.
    const res = await post(ali, { ids });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Answer).previews.map((p) => p.id)).toEqual(ids);
  });

  it('a page the caller cannot see is absent, not an error', async () => {
    const mine = await pageWith([para('Görülen')], [[ali, 'view']]);
    const hidden = await pageWith([para('Gizli içerik')], [[bea, 'full']]);
    const trashed = await pageWith([para('Çöpteki')], [[ali, 'full']]);
    await e.DB.prepare('UPDATE pages SET trashed_at = ?2 WHERE id = ?1').bind(trashed, Date.now()).run();
    const res = await post(ali, { ids: [hidden, mine, crypto.randomUUID(), trashed] });
    expect(res.status).toBe(200);
    const text = await res.clone().text();
    expect(text).not.toContain('Gizli içerik');
    expect(text).not.toContain('Çöpteki');
    expect(((await res.json()) as Answer).previews.map((p) => p.id)).toEqual([mine]);
    // The person it is shared with gets it.
    expect(((await (await post(bea, { ids: [hidden] })).json()) as Answer).previews.map((p) => p.id)).toEqual([hidden]);
  });

  it('51 ids → invalid_request', async () => {
    const ids = Array.from({ length: 51 }, () => crypto.randomUUID());
    const res = await post(ali, { ids });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_request');
    for (const bad of [{}, { ids: 'x' }, { ids: ['nicht-uuid'] }, { ids: [1] }]) expect((await post(ali, bad)).status).toBe(400);
    expect((await send('POST', '/api/pages/previews', null, { ids: [] })).status).toBe(401);
  });

  it('a body over 2 KB is cut at a block boundary', async () => {
    const long = Array.from({ length: 40 }, (_, i) => para(`Satır ${i + 1}: ${'x'.repeat(80)}`));
    const id = await pageWith(long, [[ali, 'view']]);
    const out = (await (await post(ali, { ids: [id] })).json()) as Answer;
    const blocks = out.previews[0]!.blocks;
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.length).toBeLessThan(40);
    // Whole blocks only, in order, within the budget.
    expect(blocks.map(textOf)).toEqual(long.slice(0, blocks.length).map(textOf));
    expect(new TextEncoder().encode(JSON.stringify(blocks)).byteLength).toBeLessThanOrEqual(PREVIEW_BYTES);
    // One block longer than the budget alone is kept, its text shortened.
    const huge = await pageWith([para('y'.repeat(10_000)), para('Sonraki')], [[ali, 'view']]);
    const one = ((await (await post(ali, { ids: [huge] })).json()) as Answer).previews[0]!.blocks;
    expect(one).toHaveLength(1);
    expect(textOf(one[0]!).length).toBeLessThan(2_000);
    expect(new TextEncoder().encode(JSON.stringify(one)).byteLength).toBeLessThanOrEqual(PREVIEW_BYTES);
  });

  it('bytes are capped in D1, per page and per call; page references carry no stored label (review I4, M8)', async () => {
    // A first block over the cap (a 40 KB paragraph): no preview rather than a large read.
    const huge = await pageWith([para('z'.repeat(40_000)), para('Sonra')], [[ali, 'view']]);
    expect(((await (await post(ali, { ids: [huge] })).json()) as Answer).previews[0]!.blocks).toEqual([]);
    // 50 pages of 30 blocks of 1 KB each: the answer stays within 50 × PREVIEW_BYTES.
    const big = Array.from({ length: 30 }, (_, i) => para(`${i}: ${'k'.repeat(1000)}`));
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push(await pageWith(big, [[ali, 'view']]));
    const res = await post(ali, { ids });
    const body = await res.text();
    expect(new TextEncoder().encode(body).byteLength).toBeLessThan(50 * (PREVIEW_BYTES + 200));
    // A mention, a page link and a subpage keep their page id; their stored labels are left out.
    const hidden = crypto.randomUUID();
    const refs: Block[] = [
      { ...para('x'), content: [{ type: 'mention', props: { kind: 'page', id: hidden, label: 'ESKİ-AD-1', date: '' } }] } as unknown as Block,
      { id: crypto.randomUUID(), type: 'pageLink', props: { pageId: hidden, label: 'ESKİ-AD-2' }, children: [] } as unknown as Block,
      { id: crypto.randomUUID(), type: 'subpage', props: { pageId: hidden, label: 'ESKİ-AD-3' }, children: [] } as unknown as Block,
    ];
    const withRefs = await pageWith(refs, [[ali, 'view']]);
    const text = await (await post(ali, { ids: [withRefs] })).text();
    expect(text).not.toMatch(/ESKİ-AD/);
    expect(text).toContain(hidden);
  });

  it('nested blocks are left out, a column list shows its columns’ blocks', async () => {
    const toggle: Block = { ...para('Açılır'), type: 'toggleListItem', children: [para('İçeride gizli kalan')] };
    const columns: Block = {
      id: crypto.randomUUID(), type: 'columnList', props: {}, children: [
        { id: crypto.randomUUID(), type: 'column', props: { width: 1 }, children: [para('Sol')] },
        { id: crypto.randomUUID(), type: 'column', props: { width: 1 }, children: [para('Sağ')] },
      ],
    } as Block;
    const id = await pageWith([toggle, columns], [[ali, 'view']]);
    const blocks = ((await (await post(ali, { ids: [id] })).json()) as Answer).previews[0]!.blocks;
    expect(blocks.map(textOf)).toEqual(['Açılır', 'Sol', 'Sağ']);
    expect(blocks.every((b) => b.children.length === 0)).toBe(true);
  });
});
