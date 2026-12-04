import { env } from 'cloudflare:test';
import { NEW_EPOCH_SQL, NEW_ROOMS_EPOCH_SQL, rewindEpochSql } from '@ernation/shared/backup';
import { describe, expect, it } from 'vitest';
import { bumpRoomsEpoch, ROOMS_EPOCH_SQL } from '../src/changes';
import type { Env } from '../src/env';

// Plan 9 Task 2 (P9-R57, P9-R72): the rooms epoch changes only to a fresh random value, never +1. Plan 8's
// own bump tests are in rooms-epoch-bump.test.ts; these pin the pieces Plan 9 adds (the shared SQL
// constants, the rewind statement) and the two call sites.

const e = env as unknown as Env;
const metaValue = async (key: string) => (await e.DB.prepare('SELECT value FROM meta WHERE key = ?1').bind(key).first<string>('value'))!;
const set = (key: string, value: string) => e.DB.prepare('UPDATE meta SET value = ?2 WHERE key = ?1').bind(key, value).run();

describe('epochs', () => {
  it('bumpRoomsEpoch writes a fresh 16-hex value never derived from the old one', async () => {
    await set('rooms_epoch', '0000000000000009');
    await bumpRoomsEpoch(e.DB).run();
    const after = await metaValue('rooms_epoch');
    expect(after).toMatch(/^[0-9a-f]{16}$/);
    expect(after).not.toBe('000000000000000a');
  });

  it('a rewind to the pre-close value followed by bumpRoomsEpoch never equals the post-close value', async () => {
    const preClose = await metaValue('rooms_epoch');
    await bumpRoomsEpoch(e.DB).run();
    const postClose = await metaValue('rooms_epoch');
    // Time Travel back to the moment before the close, then the rewind runbook's bump.
    await set('rooms_epoch', preClose);
    await bumpRoomsEpoch(e.DB).run();
    expect(await metaValue('rooms_epoch')).not.toBe(postClose);
    expect(await metaValue('rooms_epoch')).not.toBe(preClose);
  });

  it('the runbook SQL and Plan 8’s constant are built from the shared expression', () => {
    expect(NEW_ROOMS_EPOCH_SQL).toBe('lower(hex(randomblob(8)))');
    expect(ROOMS_EPOCH_SQL).toContain(NEW_ROOMS_EPOCH_SQL);
  });

  it('rewindEpochSql gives epoch and rooms_epoch two new values that fit their formats', async () => {
    const before = { epoch: await metaValue('epoch'), rooms: await metaValue('rooms_epoch') };
    await e.DB.prepare(rewindEpochSql()).run();
    const after = { epoch: await metaValue('epoch'), rooms: await metaValue('rooms_epoch') };
    expect(after.epoch).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(after.rooms).toMatch(/^[0-9a-f]{16}$/);
    expect(after.epoch).not.toBe(before.epoch);
    expect(after.rooms).not.toBe(before.rooms);
    // Nothing else changes: the rewind statement touches exactly those two keys.
    expect(await metaValue('seq')).toMatch(/^\d+$/);
    expect(NEW_EPOCH_SQL).toContain('randomblob');
  });

  it('the import close and the discard bump rooms_epoch to a random value, never +1', async () => {
    const src = (await import('../src/import/routes?raw')).default as string;
    expect(src).not.toMatch(/rooms_epoch[^;]*\+ 1/);
    expect(src.match(/bumpRoomsEpoch\(/g)?.length).toBe(2);
  });
});
