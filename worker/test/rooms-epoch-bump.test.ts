import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { bumpRoomsEpoch, ROOMS_EPOCH_SQL } from '../src/changes';
import type { Env } from '../src/env';

// The rooms epoch is a fresh random value on every bump, never `+1` (Plan 9 pre-flight F2, P9-R57):
// after a D1 Time Travel rewind, `+1` lands on a value device copies made after the rewound moment
// already carry, so their stale edits would sync back in. A random value is one no copy has.

const e = env as unknown as Env;
const epoch = async () => (await e.DB.prepare(`SELECT value FROM meta WHERE key = 'rooms_epoch'`).first<string>('value'))!;
const setEpoch = (v: string) => e.DB.prepare(`UPDATE meta SET value = ?1 WHERE key = 'rooms_epoch'`).bind(v).run();

describe('bumpRoomsEpoch', () => {
  it('sets a fresh random 16-hex value, never "0" and never the one before', async () => {
    const before = await epoch();
    await bumpRoomsEpoch(e.DB).run();
    const after = await epoch();
    expect(after).toMatch(/^[0-9a-f]{16}$/);
    expect(after).not.toBe(before);
    expect(after).not.toBe('0');
  });

  it('a rewind to an earlier value, then a bump, never lands on any value used before', async () => {
    const used = new Set([await epoch()]);
    for (let i = 0; i < 5; i++) {
      await bumpRoomsEpoch(e.DB).run();
      used.add(await epoch());
    }
    expect(used.size).toBe(6);
    // D1 Time Travel back to the second value: the next bump is none of the six (a `+1` would be).
    const rewound = [...used][1]!;
    await setEpoch(rewound);
    await bumpRoomsEpoch(e.DB).run();
    expect(used.has(await epoch())).toBe(false);
    // The numeric case the old `+1` got wrong: from '1' it went to '2', a value already handed out.
    await setEpoch('1');
    await bumpRoomsEpoch(e.DB).run();
    expect(['1', '2']).not.toContain(await epoch());
  });

  it('bumps only while its guard holds (binds from ?2)', async () => {
    const before = await epoch();
    await bumpRoomsEpoch(e.DB, `?2 = 'evet'`, ['hayır']).run();
    expect(await epoch()).toBe(before);
    await bumpRoomsEpoch(e.DB, `?2 = 'evet'`, ['evet']).run();
    expect(await epoch()).not.toBe(before);
  });

  it('the runbook’s SQL (docs/TASIMA.md §7.2) sets the same shape', async () => {
    const before = await epoch();
    await e.DB.prepare(ROOMS_EPOCH_SQL).run();
    expect(await epoch()).toMatch(/^[0-9a-f]{16}$/);
    expect(await epoch()).not.toBe(before);
  });
});
