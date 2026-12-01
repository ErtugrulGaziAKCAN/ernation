import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DbRow } from '../src/api';
import { createDbStore } from '../src/database/db-store';
import { defaultPending } from '../src/shell/leave-guard';
import { markUnsynced, onBeforeUnload } from '../src/page/unsynced';

// P4-R38: an optimistic cell write the server has not answered yet counts as an unsynced edit
// for the leave guard (in-app and window close), like a page body the room has not confirmed.

const DB = '33333333-3333-4333-8333-333333333333';
const ROW = '44444444-4444-4444-8444-444444444444';
const row = (values: Record<string, unknown>): DbRow => ({
  id: ROW, title: 'Satır', icon: null, level: 'full', position: 'a0', parent_item: null, unique_id: null,
  created_at: 1, created_by: 'u', edited_at: 1, edited_by: 'u', props_edited_at: 1, locked: false, values,
});

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

afterEach(() => {
  markUnsynced(ROW, { pending: false, atRisk: false });
  vi.unstubAllGlobals();
});

describe('leave guard and database writes', () => {
  it('a pending cell write makes the default pending true; with none and no unsynced room edits it is false', async () => {
    let answer!: (r: DbRow) => void;
    const store = createDbStore(DB, {
      query: async () => ({ version: 1, total: 1, rows: [row({})], next_cursor: null }),
      database: async () => ({ id: DB, title: 'Db', icon: null, level: 'full', locked: false, schema: { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }], sub_items: null }, views: [], version: 1, schema_version: 1 }),
      connect: () => () => {},
      now: () => 0,
      write: () => new Promise((resolve) => (answer = resolve)),
    });
    store.start();
    await flush();
    expect(defaultPending(DB)).toBe(false);
    expect(defaultPending(ROW)).toBe(false);

    const done = store.write(ROW, { title: 'Yeni' });
    expect(defaultPending(DB)).toBe(true);
    expect(defaultPending(ROW)).toBe(true);
    // Closing the window asks too (the existing beforeunload path).
    const e = { preventDefault: vi.fn(), returnValue: undefined as unknown } as unknown as BeforeUnloadEvent;
    onBeforeUnload(e);
    expect(e.preventDefault).toHaveBeenCalled();

    answer(row({}));
    await done;
    expect(defaultPending(DB)).toBe(false);
    expect(defaultPending(ROW)).toBe(false);
    const quiet = { preventDefault: vi.fn() } as unknown as BeforeUnloadEvent;
    onBeforeUnload(quiet);
    expect(quiet.preventDefault).not.toHaveBeenCalled();
    store.stop();
  });

  it('an older desktop shell that shows no dialog closes even with a write in flight', async () => {
    vi.stubGlobal('window', { ...globalThis.window, ernationDesktop: { leaveGuard: false } });
    const store = createDbStore(DB, {
      query: async () => ({ version: 1, total: 1, rows: [row({})], next_cursor: null }),
      database: async () => ({ id: DB, title: 'Db', icon: null, level: 'full', locked: false, schema: { properties: [{ id: 'title', name: 'Ad', type: 'title', config: {} }], sub_items: null }, views: [], version: 1, schema_version: 1 }),
      connect: () => () => {},
      now: () => 0,
      write: () => new Promise((resolve) => (answer = resolve)),
    });
    let answer!: (r: DbRow) => void;
    store.start();
    await flush();
    const done = store.write(ROW, { title: 'Yeni' });
    const e = { preventDefault: vi.fn() } as unknown as BeforeUnloadEvent;
    onBeforeUnload(e);
    expect(e.preventDefault).not.toHaveBeenCalled();
    store.stop();
    // The write answers, so the store leaves the guard's list (no leak into later tests).
    answer(row({}));
    await done;
    expect(defaultPending(DB)).toBe(false);
  });

  it('unsynced room edits still count', () => {
    markUnsynced(ROW, { pending: true, atRisk: true });
    expect(defaultPending(ROW)).toBe(true);
  });
});
