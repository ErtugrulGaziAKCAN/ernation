import { bumpRoomsEpoch } from '../src/changes';
import { env, runInDurableObject } from 'cloudflare:test';
import { identityHeader, IDENTITY_HEADER } from '../src/rooms/access';
import { EDITOR_SCHEMA_VERSION, FRAGMENT, writeBlocks, type Block } from '@ernation/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { bootstrapOwner, createTeamspace, insertPage, type Who } from './helpers';
import { connectRoom, until, type RoomClient } from './room-client';

// The rooms epoch (Plan 8 Task 5, F24; P8-R76, R83): the hello, a room's first message on a socket,
// carries meta.rooms_epoch, read for every connection; every socket says in its URL the epoch its
// document was loaded under (`epoch=`, or `new` for an empty one), and the room closes a socket of
// another epoch with 4410 before it reads or applies a sync message.

const e = env as unknown as Env;
let owner: Who;
let ts = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@oda.test');
  ts = await createTeamspace(owner, 'Oda alanı', 'closed');
});

const setEpoch = (value: string) => e.DB.prepare(`UPDATE meta SET value = ?1 WHERE key = 'rooms_epoch'`).bind(value).run();
const connect = (pageId: string, epoch?: string, doc?: Y.Doc) =>
  connectRoom(pageId, { cookie: owner.cookie, query: epoch === undefined ? '' : `?epoch=${epoch}` }, doc);
const roomJson = (pageId: string) =>
  runInDurableObject(e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(pageId)), (inst: PageRoom) => JSON.stringify(inst.document.getXmlFragment(FRAGMENT).toJSON()));
const para = (text: string): Block => ({ id: crypto.randomUUID(), type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children: [] });

/** The hello a fresh socket gets. */
async function hello(pageId: string, epoch = 'new'): Promise<RoomClient> {
  const c = await connect(pageId, epoch);
  await until(() => c.custom.length > 0 || c.closed !== null, 3000, 'the hello');
  return c;
}

describe('the rooms epoch in the hello', () => {
  it('the hello carries meta.rooms_epoch and comes before any sync frame', async () => {
    await setEpoch('7');
    const id = await insertPage({ title: 'Oda', createdBy: owner.id, teamspace: ts });
    const c = await connect(id, 'new');
    await c.synced;
    expect(c.custom[0]).toEqual({ type: 'hello', roomsEpoch: '7' });
    // Every frame in arrival order: the hello is the first of all, binary sync included.
    expect(c.frames[0]).toBe('custom:hello');
    expect(c.frames.indexOf('sync')).toBeGreaterThan(0);
    c.close();
  });

  it('after a bump a new socket gets the new epoch, also from a room that stays awake', async () => {
    await setEpoch('1');
    const id = await insertPage({ title: 'Oda', createdBy: owner.id, teamspace: ts });
    const first = await hello(id);
    expect(first.custom[0]).toEqual({ type: 'hello', roomsEpoch: '1' });
    await bumpRoomsEpoch(e.DB).run();
    const bumped = (await e.DB.prepare(`SELECT value FROM meta WHERE key = 'rooms_epoch'`).first<string>('value'))!;
    expect(bumped).toMatch(/^[0-9a-f]{16}$/);
    const second = await hello(id);
    expect(second.custom[0]).toEqual({ type: 'hello', roomsEpoch: bumped });
    first.close();
    second.close();
  });
});

describe('the room refuses a socket of another epoch (P8-R83)', () => {
  it('a socket of the current epoch, or an empty document (new), is served', async () => {
    await setEpoch('3');
    const id = await insertPage({ title: 'Oda', createdBy: owner.id, teamspace: ts });
    for (const epoch of ['3', 'new']) {
      const c = await connect(id, epoch);
      await c.synced;
      expect(c.closed).toBeNull();
      c.close();
    }
  });

  it('a stale epoch is closed with 4410 and its document never reaches the room', async () => {
    await setEpoch('4');
    const id = await insertPage({ title: 'Oda', createdBy: owner.id, teamspace: ts });
    const stale = new Y.Doc();
    writeBlocks(stale, [para('Eski içerik')], 'append');
    const c = await connect(id, '3', stale);
    await until(() => c.closed !== null, 3000, 'the close');
    expect(c.closed).toEqual({ code: 4410, reason: 'stale' });
    // Not even the hello or a sync step 1: nothing of the room was sent, nothing of the client applied.
    expect(c.frames).toEqual([]);
    await new Promise((r) => setTimeout(r, 200));
    expect(await roomJson(id)).not.toContain('Eski içerik');
  });

  it('a missing epoch is closed once the room epoch is above 0, and served at 0 (old JS)', async () => {
    await setEpoch('2');
    const id = await insertPage({ title: 'Oda', createdBy: owner.id, teamspace: ts });
    const old = new Y.Doc();
    writeBlocks(old, [para('Eski bundle')], 'append');
    const c = await connect(id, undefined, old);
    await until(() => c.closed !== null, 3000, 'the close');
    expect(c.closed?.code).toBe(4410);
    await new Promise((r) => setTimeout(r, 200));
    expect(await roomJson(id)).not.toContain('Eski bundle');
    await setEpoch('0');
    const ok = await connect(id);
    await ok.synced;
    expect(ok.closed).toBeNull();
    ok.close();
  });

  it('a socket of the old epoch that stays connected through a bump is closed at its next connect', async () => {
    await setEpoch('5');
    const id = await insertPage({ title: 'Oda', createdBy: owner.id, teamspace: ts });
    const a = await connect(id, '5');
    await a.synced;
    await setEpoch('6');
    const again = await connect(id, '5');
    await until(() => again.closed !== null, 3000, 'the close');
    expect(again.closed?.code).toBe(4410);
    a.close();
  });
});

describe('an epoch the room cannot read (P8-R84 F5)', () => {
  it('closes the socket with 1011 epoch_unreadable, sends nothing and applies nothing', async () => {
    const id = await insertPage({ title: 'Oda', createdBy: owner.id, teamspace: ts });
    const stub = e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(id));
    const out = await runInDurableObject(stub, async (inst: PageRoom) => {
      const holder = inst as unknown as { env: Env };
      const live = holder.env;
      const sent: unknown[] = [];
      const closes: [number, string][] = [];
      const fake = {
        id: 'c1', state: undefined, readyState: 1,
        send: (m: unknown) => void sent.push(m),
        close: (code: number, reason: string) => void closes.push([code, reason]),
        setState(v: unknown) { (this as { state: unknown }).state = v; },
      };
      const identity = identityHeader({ uid: owner.id, name: 'Ali', write: true, credential: { kind: 'session', hash: 'h' }, checkedAt: Date.now(), schema: EDITOR_SCHEMA_VERSION });
      // D1 fails for the epoch lookup only.
      holder.env = { ...live, DB: new Proxy(live.DB, { get: (t, p) => (p === 'prepare' ? () => { throw new Error('D1 unavailable (test)'); } : Reflect.get(t, p)) }) };
      try {
        await inst.onConnect(fake as never, { request: new Request('https://ernation.test/', { headers: { [IDENTITY_HEADER]: identity, 'x-ern-epoch': 'new' } }) } as never);
      } finally {
        holder.env = live;
      }
      // A message that arrives afterwards is not applied either (the connection is gone).
      return { sent: sent.length, closes };
    });
    expect(out.closes).toEqual([[1011, 'epoch_unreadable']]);
    expect(out.sent).toBe(0);
  });
});
