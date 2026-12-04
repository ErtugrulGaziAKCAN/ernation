import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from 'cloudflare:test';
import { EDITOR_SCHEMA_VERSION, type Block } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { bootstrapOwner, countingDb, createTeamspace, insertPage, newUser, ORIGIN, send, type Who } from './helpers';
import { attach } from './room-client';

// What opening a page that names 20 other pages costs (P5b-R45, spec §12): the room's upgrade in
// the Worker and the room's own D1 work for the connection (access check, and nothing for the
// references: the doc holds only their ids and the editor draws each title from the reader's
// tree). Measured for a second reader of a warm room and for the first reader of a cold one.

const e = env as unknown as Env;
let owner: Who;
let member: Who;
let page = '';
const REFS = 20;

const para = (text: string, inline: unknown[] = []): Block =>
  ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }, ...inline], children: [] }) as unknown as Block;

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@acilis.test');
  member = await newUser(owner, 'uye@acilis.test', 'member');
  const ts = await createTeamspace(owner, 'Açılış', 'open');
  page = await insertPage({ title: 'Başvurulu sayfa', createdBy: owner.id, teamspace: ts });
  // 8 sub-pages, 6 page links and 6 page mentions: 20 references, all visible to the member.
  const targets = await Promise.all(Array.from({ length: REFS }, (_, i) => insertPage({ title: `Hedef ${i}`, createdBy: owner.id, ...(i < 8 ? { parent: page } : { teamspace: ts }) })));
  const blocks: Block[] = [para('Giriş')];
  targets.forEach((id, i) => {
    if (i < 8) blocks.push({ id: crypto.randomUUID(), type: 'subpage', props: { pageId: id, label: '' }, children: [] } as unknown as Block);
    else if (i < 14) blocks.push({ id: crypto.randomUUID(), type: 'pageLink', props: { pageId: id, label: '' }, children: [] } as unknown as Block);
    else blocks.push(para('Bakınız ', [{ type: 'mention', props: { kind: 'page', id, label: '', date: '' } }]));
  });
  const put = await send('PUT', `/api/pages/${page}/content`, owner, { mode: 'replace', blocks });
  expect(put.status, await put.clone().text()).toBe(200);
});

/** Rows the Worker (upgrade) and the room (its own D1) read for one connection that syncs and answers a round trip. */
async function openCost(who: Who): Promise<{ worker: number; room: number }> {
  const stub = e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(page));
  const room = countingDb(e.DB);
  await runInDurableObject(stub, (inst: PageRoom) => {
    const holder = inst as unknown as { env: Env };
    holder.env = { ...holder.env, DB: room.db };
  });
  const counting = countingDb(e.DB);
  const ctx = createExecutionContext();
  try {
    const res = await worker.fetch(new Request(`${ORIGIN}/api/rooms/${page}?schema=${EDITOR_SCHEMA_VERSION}`, { headers: { upgrade: 'websocket', cookie: who.cookie } }), { ...e, DB: counting.db } as never, ctx);
    expect(res.status).toBe(101);
    const client = attach(res.webSocket!);
    await client.synced;
    await client.roundTrip();
    await client.roundTrip();
    expect(client.closed).toBeNull();
    client.close();
    await waitOnExecutionContext(ctx);
    return { worker: counting.rowsRead(), room: room.rowsRead() };
  } finally {
    await runInDurableObject(stub, (inst: PageRoom) => {
      const holder = inst as unknown as { env: Env };
      holder.env = { ...holder.env, DB: e.DB };
    });
  }
}

describe('opening a page that names 20 pages (P5b-R45, spec §12)', () => {
  it('reads only the access check: no per-reader reference lookup in the room', async () => {
    const cold = await openCost(member);
    const warm = await openCost(member);
    const ownerWarm = await openCost(owner);
    console.log(`page open, 20 references: cold member ${cold.worker} + ${cold.room} rows (Worker + room), warm member ${warm.worker} + ${warm.room}, warm owner ${ownerWarm.worker} + ${ownerWarm.room}`);
    // The references cost nothing on the server: the warm room reads only its access check.
    expect(warm.room).toBeLessThanOrEqual(20);
  });
});
