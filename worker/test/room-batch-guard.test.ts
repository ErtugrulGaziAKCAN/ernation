/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';

// Plan 9 Task 2 (P9-R64): every D1 write a room makes starts with the epoch guard, so every one goes
// through PageRoom.roomBatch / roomRun (the only places that call `.batch(` on the room's D1) and none
// calls `.run()` on a statement. The two files of worker/src/rooms that are not the room's own writers
// are named with their reason.

const files = import.meta.glob('../src/rooms/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/** Files in worker/src/rooms that never write on behalf of a live room. */
const NOT_ROOM_WRITERS: Record<string, string> = {
  'access.ts': 'read-only access checks (batches of SELECTs)',
  'purge.ts': 'the cron’s purge drain (not a room: it deletes the room’s queue rows)',
  'epoch.ts': 'defines the guard',
};

const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('no raw .batch( or write .run( in worker/src/rooms outside roomBatch', () => {
  it('finds the room folder', () => {
    expect(Object.keys(files).some((f) => f.endsWith('/page-room.ts'))).toBe(true);
  });

  for (const [path, text] of Object.entries(files)) {
    const name = path.split('/').at(-1)!;
    if (NOT_ROOM_WRITERS[name]) continue;
    it(`${name} has no unguarded D1 write`, () => {
      const src = code(text);
      const batches = src.match(/\.batch\(/g)?.length ?? 0;
      // roomBatch's own two calls (the guarded one and the one for a room without a recorded epoch), purge's
      // unguarded delete of the room's own room_d1_lag row and importState's unguarded insert of it (P9-R87: a
      // restored room runs under RESTORE_MODE, where roomBatch refuses every write).
      expect(batches).toBe(name === 'page-room.ts' ? 4 : 0);
      expect(src.match(/\.run\(/g)?.length ?? 0).toBe(0);
      expect(src).not.toMatch(/\.exec\(\s*['"`]\s*(INSERT|UPDATE|DELETE)[^'"`]*\b(pages|history|page_links|block_index|notifications|comment_threads|comments)\b/i);
    });
  }
});
