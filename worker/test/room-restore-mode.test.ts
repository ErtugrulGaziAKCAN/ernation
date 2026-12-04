import { env, runInDurableObject } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import type { PageRoom } from '../src/rooms/page-room';
import { bootstrapOwner, createTeamspace, insertPage, type Who } from './helpers';

// Plan 9 Task 6 (review F2): RESTORE_MODE also stops the D1 copy of a room that survived into the new D1.
// Every write of a room goes through `roomBatch`; while the mode is on it fails (the alarm retries it) and the
// half-restored `pages` row is untouched. Off again, the same batch lands.

const e = env as unknown as Env;
let owner: Who;
let page = '';

beforeAll(async () => {
  owner = await bootstrapOwner('sahip@oda-geri.test');
  const ts = await createTeamspace(owner, 'Oda geri', 'open');
  page = await insertPage({ title: 'Oda kopyası', createdBy: owner.id, teamspace: ts });
});

describe('a room’s D1 copy during RESTORE_MODE', () => {
  it('is refused while RESTORE_MODE is on and lands when it is off', async () => {
    const stub = e.PAGE_ROOM.get(e.PAGE_ROOM.idFromName(page));
    const write = (inst: PageRoom, title: string) =>
      (inst as unknown as { roomBatch(s: D1PreparedStatement[]): Promise<unknown> }).roomBatch([e.DB.prepare('UPDATE pages SET title = ?1 WHERE id = ?2').bind(title, page)]);
    await runInDurableObject(stub, async (inst: PageRoom) => {
      const room = inst as unknown as { env: Env };
      const was = room.env;
      room.env = { ...was, RESTORE_MODE: 'on' } as Env;
      try {
        await expect(write(inst, 'Geri yükleme sırasında')).rejects.toThrow();
      } finally {
        room.env = was;
      }
    });
    expect((await e.DB.prepare('SELECT title FROM pages WHERE id = ?1').bind(page).first<{ title: string }>())!.title).toBe('Oda kopyası');
    await runInDurableObject(stub, (inst: PageRoom) => write(inst, 'Kapalıyken'));
    expect((await e.DB.prepare('SELECT title FROM pages WHERE id = ?1').bind(page).first<{ title: string }>())!.title).toBe('Kapalıyken');
  });
});
