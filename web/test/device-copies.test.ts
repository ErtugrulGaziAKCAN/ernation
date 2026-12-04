import { EDITOR_SCHEMA_VERSION } from '@ernation/shared';
import { describe, expect, it, vi } from 'vitest';

// Device copies are named with the editor schema version (P6-R79 A): a newer editor never opens, and
// so never shares, the copy an older one writes. The start's cleanup also knows the older names: an
// old copy is never sent (P6-R80); of a page the marker names it is kept for recovery, else deleted.

vi.hoisted(() => {
  const g = globalThis as Record<string, unknown>;
  const m = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k), clear: () => m.clear() },
  });
  g.__deleted = [] as string[];
  g.__dbs = [] as string[];
  Object.defineProperty(globalThis, 'indexedDB', {
    configurable: true,
    value: {
      databases: async () => (g.__dbs as string[]).map((name) => ({ name, version: 1 })),
      deleteDatabase: (name: string) => {
        (g.__deleted as string[]).push(name);
        const req: Record<string, unknown> = {};
        queueMicrotask(() => (req.onsuccess as () => void)?.());
        return req;
      },
    },
  });
  Object.defineProperty(globalThis.navigator, 'locks', {
    configurable: true,
    value: { request: async (_n: string, _o: unknown, cb: (lock: unknown) => unknown) => cb({}) },
  });
});

import { keepForRecovery, legacyCopyNames, localCopyName, recoveryCopyOf, setUnsyncedOwner, startUnsyncedFlush } from '../src/page/unsynced';

const g = globalThis as unknown as { __deleted: string[]; __dbs: string[] };

describe('device copy names (P6-R79 A)', () => {
  it('carry the editor schema version, and never start with the name an older bundle cleans up', () => {
    expect(localCopyName('u', 'p')).toBe(`ern-v${EDITOR_SCHEMA_VERSION}-page-u-p`);
    expect(localCopyName('u', 'p').startsWith('ern-page-')).toBe(false);
    expect(legacyCopyNames('u', 'p')).toEqual(['ern-page-u-p', ...Array.from({ length: EDITOR_SCHEMA_VERSION - 2 }, (_, i) => `ern-v${i + 2}-page-u-p`)]);
  });

  it('the start sends marked current copies, keeps marked old ones for recovery (never sent), and deletes unmarked ones of both kinds', async () => {
    localStorage.setItem('ern.unsynced.u1', JSON.stringify(['a', 'c']));
    g.__dbs = [localCopyName('u1', 'a'), localCopyName('u1', 'b'), legacyCopyNames('u1', 'c')[0]!, legacyCopyNames('u1', 'd')[0]!, legacyCopyNames('u1', 'e')[0]!, 'ern-page-someone-else'];
    setUnsyncedOwner('u1');
    keepForRecovery('u1', 'e', legacyCopyNames('u1', 'e')[0]!);
    const flushed: string[][] = [];
    await startUnsyncedFlush('u1', async () => ({ flushStoredRooms: async (_uid: string, ids: string[]) => void flushed.push(ids) }) as never);
    expect(flushed).toEqual([['a']]);
    expect(g.__deleted.sort()).toEqual([localCopyName('u1', 'b'), legacyCopyNames('u1', 'd')[0]!].sort());
    expect(recoveryCopyOf('c')).toBe(legacyCopyNames('u1', 'c')[0]);
    expect(recoveryCopyOf('e')).toBe(legacyCopyNames('u1', 'e')[0]);
  });
});
