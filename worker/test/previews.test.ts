import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import type { Block, Level } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { PREVIEW_BYTES } from '../src/pages/previews';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, type Who } from './helpers';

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

type Answer = { previews: { id: string; blocks: { type: string; content?: { text: string }[] }[] }[] };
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
    // Measured 65: the session, and per page its row, its rank (grants, user, teamspace) and at most PREVIEW_BLOCKS blocks.
    expect(counting.rowsRead()).toBeLessThanOrEqual(70);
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
    // An empty page answers no blocks.
    const empty = await pageFor([[ali, 'view']]);
    expect(((await (await previews(ali, [empty])).json()) as Answer).previews).toEqual([{ id: empty, blocks: [] }]);
  });
});
