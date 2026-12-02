import { env, evictDurableObject } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { bootstrapOwner, createTeamspace, insertPage, type Who } from './helpers';
import { connectRoom, until } from './room-client';

// The rooms epoch (Plan 8 Task 5, F24): the hello, a room's first message on a socket, carries
// meta.rooms_epoch, so a device copy made under another epoch is dropped before it syncs.

const e = env as unknown as Env;
let owner: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@oda.test');
  ts = await createTeamspace(owner, 'Oda alanı', 'closed');
});

const setEpoch = (value: string) => e.DB.prepare(`UPDATE meta SET value = ?1 WHERE key = 'rooms_epoch'`).bind(value).run();

/** The hello a fresh socket gets, with the messages that follow it. */
async function hello(pageId: string): Promise<{ first: { type: string; roomsEpoch?: string }; all: { type: string }[] }> {
  const c = await connectRoom(pageId, { cookie: owner.cookie });
  await until(() => c.custom.length > 0, 3000, 'the hello');
  await c.synced;
  const out = { first: c.custom[0] as { type: string; roomsEpoch?: string }, all: [...c.custom] };
  c.close();
  return out;
}

describe('the rooms epoch in the hello', () => {
  it('the hello carries meta.rooms_epoch', async () => {
    await setEpoch('7');
    const id = await insertPage({ title: 'Oda', createdBy: owner.id, teamspace: ts });
    const { first } = await hello(id);
    expect(first).toEqual({ type: 'hello', roomsEpoch: '7' });
  });

  it('after a bump a new socket gets the new epoch, also from a room that stays awake', async () => {
    await setEpoch('1');
    const id = await insertPage({ title: 'Oda', createdBy: owner.id, teamspace: ts });
    const first = await connectRoom(id, { cookie: owner.cookie });
    await until(() => first.custom.length > 0, 3000, 'the hello');
    expect(first.custom[0]).toEqual({ type: 'hello', roomsEpoch: '1' });
    // The bump command of the runbook; the first socket keeps the room awake.
    await e.DB.prepare(`UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'rooms_epoch'`).run();
    expect((await hello(id)).first.roomsEpoch).toBe('2');
    first.close();
  });
});
