import { describe, expect, it } from 'vitest';
import { RELOAD_EVERY_MS, reloadForUpdate } from '../src/editor/update-reload';
import { memoryStorage } from './memory-storage';

// A room refused this tab's editor as older than its schema (close 4426, P6-R77): the tab reloads to
// get the current bundle, at most once a minute, so a bundle the server keeps refusing (a stale cache,
// a minimum set above the deployed client) never loops; it shows the notice and its Reload button.

describe('reload for an update', () => {
  it('reloads once, then not again within a minute; after a minute it may reload again', () => {
    const storage = memoryStorage();
    let reloads = 0;
    const reload = () => void reloads++;
    expect(reloadForUpdate({ storage, now: 1_000_000, reload })).toBe(true);
    expect(reloads).toBe(1);
    // The reloaded page still meets a refusal (two rooms at once, or a stale bundle): no loop.
    expect(reloadForUpdate({ storage, now: 1_000_000 + 1, reload })).toBe(false);
    expect(reloadForUpdate({ storage, now: 1_000_000 + RELOAD_EVERY_MS - 1, reload })).toBe(false);
    expect(reloads).toBe(1);
    expect(reloadForUpdate({ storage, now: 1_000_000 + RELOAD_EVERY_MS, reload })).toBe(true);
    expect(reloads).toBe(2);
    expect(RELOAD_EVERY_MS).toBe(60_000);
  });

  it('without storage it never reloads by itself (it could not tell a loop)', () => {
    let reloads = 0;
    expect(reloadForUpdate({ storage: memoryStorage(true), now: 5, reload: () => void reloads++ })).toBe(false);
    expect(reloadForUpdate({ storage: null, now: 5, reload: () => void reloads++ })).toBe(false);
    expect(reloads).toBe(0);
  });

  it('a clock set back counts as a recent reload', () => {
    const storage = memoryStorage();
    let reloads = 0;
    expect(reloadForUpdate({ storage, now: 10 * RELOAD_EVERY_MS, reload: () => void reloads++ })).toBe(true);
    expect(reloadForUpdate({ storage, now: RELOAD_EVERY_MS, reload: () => void reloads++ })).toBe(false);
    expect(reloads).toBe(1);
  });
});
