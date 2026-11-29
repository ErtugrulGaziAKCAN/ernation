import { describe, expect, it } from 'vitest';
import { createRecentsStore, RECENTS_KEY, RECENTS_SHOWN, visibleRecents } from '../src/shell/recents-store';
import { memoryStorage } from './memory-storage';

describe('recents store (Son açılanlar)', () => {
  it('keeps opened pages most recent first, without duplicates', () => {
    const s = createRecentsStore(memoryStorage(), 'u1');
    s.visit('a');
    s.visit('b');
    s.visit('c');
    s.visit('a');
    expect(s.getState()).toEqual(['a', 'c', 'b']);
  });

  it('visiting the page already on top changes nothing (no new snapshot)', () => {
    const s = createRecentsStore(memoryStorage(), 'u1');
    s.visit('a');
    const before = s.getState();
    s.visit('a');
    expect(s.getState()).toBe(before);
  });

  it('shows the last 10 that are still visible in the tree', () => {
    const s = createRecentsStore(memoryStorage(), 'u1');
    for (let i = 0; i < 15; i++) s.visit(`p${i}`);
    const visible = new Set(['p14', 'p13', 'p11', 'p9', 'p8', 'p7', 'p6', 'p5', 'p4', 'p3', 'p2', 'p1', 'p0']);
    const shown = visibleRecents(s.getState(), (id) => visible.has(id));
    expect(RECENTS_SHOWN).toBe(10);
    expect(shown).toEqual(['p14', 'p13', 'p11', 'p9', 'p8', 'p7', 'p6', 'p5', 'p4', 'p3']);
  });

  it('survives a reload for the same user only', () => {
    const storage = memoryStorage();
    createRecentsStore(storage, 'u1').visit('secret');
    expect(createRecentsStore(storage, 'u1').getState()).toEqual(['secret']);
    expect(createRecentsStore(storage, 'u2').getState()).toEqual([]);
  });

  it('caps what it keeps', () => {
    const s = createRecentsStore(memoryStorage(), 'u1');
    for (let i = 0; i < 100; i++) s.visit(`p${i}`);
    expect(s.getState().length).toBeLessThanOrEqual(30);
    expect(s.getState()[0]).toBe('p99');
  });

  it('corrupt or blocked storage gives an empty list and still works', () => {
    const storage = memoryStorage();
    storage.setItem(RECENTS_KEY, '{nope');
    expect(createRecentsStore(storage, 'u1').getState()).toEqual([]);
    storage.setItem(RECENTS_KEY, JSON.stringify({ user: 'u1', ids: [1, {}] }));
    expect(createRecentsStore(storage, 'u1').getState()).toEqual([]);
    const blocked = createRecentsStore(memoryStorage(true), 'u1');
    blocked.visit('a');
    expect(blocked.getState()).toEqual(['a']);
  });

  it('notifies subscribers', () => {
    const s = createRecentsStore(memoryStorage(), 'u1');
    let n = 0;
    s.subscribe(() => n++);
    s.visit('a');
    expect(n).toBe(1);
  });
});
