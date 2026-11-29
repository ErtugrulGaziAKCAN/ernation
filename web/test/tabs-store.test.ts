import { describe, expect, it } from 'vitest';
import { createTabsStore, TABS_KEY } from '../src/shell/tabs-store';

/** A Storage stand-in backed by a Map; `broken` makes every call throw (private mode, blocked storage). */
function memoryStorage(broken = false): Storage {
  const m = new Map<string, string>();
  const guard = () => {
    if (broken) throw new Error('storage blocked');
  };
  return {
    get length() {
      return m.size;
    },
    clear: () => (guard(), m.clear()),
    getItem: (k) => (guard(), m.get(k) ?? null),
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => (guard(), void m.delete(k)),
    setItem: (k, v) => (guard(), void m.set(k, String(v))),
  };
}

const pageIds = (s: ReturnType<typeof createTabsStore>) => s.getState().tabs.map((t) => t.pageId);
const active = (s: ReturnType<typeof createTabsStore>) => s.getState().tabs.find((t) => t.id === s.getState().activeId);

describe('tabs store', () => {
  it('starts with one empty tab', () => {
    const s = createTabsStore(memoryStorage());
    expect(s.getState().tabs).toHaveLength(1);
    expect(active(s)?.pageId).toBeNull();
  });

  it('opens a page in the active tab, and activates the tab that already shows a page', () => {
    const s = createTabsStore(memoryStorage());
    s.open('a');
    expect(pageIds(s)).toEqual(['a']);
    s.open('b', { newTab: true });
    expect(pageIds(s)).toEqual(['a', 'b']);
    expect(active(s)?.pageId).toBe('b');
    s.open('a');
    expect(pageIds(s)).toEqual(['a', 'b']);
    expect(active(s)?.pageId).toBe('a');
  });

  it('a cmd-click (newTab) opens a second tab right after the active one', () => {
    const s = createTabsStore(memoryStorage());
    s.open('a');
    s.open('c', { newTab: true });
    s.activate(s.getState().tabs[0]!.id);
    s.open('b', { newTab: true });
    expect(pageIds(s)).toEqual(['a', 'b', 'c']);
    expect(active(s)?.pageId).toBe('b');
  });

  it('home shows the home view in the active tab', () => {
    const s = createTabsStore(memoryStorage());
    s.open('a');
    s.open('b', { newTab: true });
    s.home();
    expect(pageIds(s)).toEqual(['a', null]);
    expect(active(s)?.pageId).toBeNull();
  });

  it('newTab opens an empty tab and activates it', () => {
    const s = createTabsStore(memoryStorage());
    s.open('a');
    s.newTab();
    expect(pageIds(s)).toEqual(['a', null]);
    expect(active(s)?.pageId).toBeNull();
  });

  it('closing the active tab activates its right neighbour, else the left one', () => {
    const s = createTabsStore(memoryStorage());
    s.open('a');
    s.open('b', { newTab: true });
    s.open('c', { newTab: true });
    const [ta, tb] = s.getState().tabs;
    s.activate(tb!.id);
    s.close(tb!.id);
    expect(pageIds(s)).toEqual(['a', 'c']);
    expect(active(s)?.pageId).toBe('c');
    s.close(active(s)!.id);
    expect(active(s)?.pageId).toBe('a');
    expect(active(s)?.id).toBe(ta!.id);
  });

  it('closing an inactive tab keeps the active one', () => {
    const s = createTabsStore(memoryStorage());
    s.open('a');
    s.open('b', { newTab: true });
    s.close(s.getState().tabs[0]!.id);
    expect(pageIds(s)).toEqual(['b']);
    expect(active(s)?.pageId).toBe('b');
  });

  it('closing the last tab leaves one empty tab', () => {
    const s = createTabsStore(memoryStorage());
    s.open('a');
    s.close(active(s)!.id);
    expect(pageIds(s)).toEqual([null]);
  });

  it('reopenClosed (cmd-shift-T) brings back the last closed tab where it was, then the one before', () => {
    const s = createTabsStore(memoryStorage());
    s.open('a');
    s.open('b', { newTab: true });
    s.open('c', { newTab: true });
    const [, tb, tc] = s.getState().tabs;
    s.close(tb!.id);
    s.close(tc!.id);
    expect(pageIds(s)).toEqual(['a']);
    s.reopenClosed();
    expect(pageIds(s)).toEqual(['a', 'c']);
    expect(active(s)?.pageId).toBe('c');
    s.reopenClosed();
    expect(pageIds(s)).toEqual(['a', 'b', 'c']);
    expect(active(s)?.pageId).toBe('b');
    s.reopenClosed(); // nothing left: no change
    expect(pageIds(s)).toEqual(['a', 'b', 'c']);
  });

  it('reopening a page that is already open activates that tab instead of duplicating it', () => {
    const s = createTabsStore(memoryStorage());
    s.open('a');
    s.open('b', { newTab: true });
    s.close(active(s)!.id);
    s.open('b', { newTab: true });
    s.reopenClosed();
    expect(pageIds(s)).toEqual(['a', 'b']);
    expect(active(s)?.pageId).toBe('b');
  });

  it('keeps titles per tab and updates them for a page', () => {
    const s = createTabsStore(memoryStorage());
    s.open('a', { title: 'İş Ağacı 🧪' });
    s.open('b', { newTab: true });
    expect(s.getState().tabs[0]!.title).toBe('İş Ağacı 🧪');
    s.setPageInfo('b', { title: 'İkinci', icon: '📄' });
    expect(s.getState().tabs[1]).toMatchObject({ pageId: 'b', title: 'İkinci', icon: '📄' });
  });

  it('survives a reload: a new store on the same storage has the same tabs and active tab', () => {
    const storage = memoryStorage();
    const s = createTabsStore(storage);
    s.open('a', { title: 'A' });
    s.open('b', { newTab: true, title: 'B' });
    s.activate(s.getState().tabs[0]!.id);
    const again = createTabsStore(storage);
    expect(again.getState().tabs).toEqual(s.getState().tabs);
    expect(again.getState().activeId).toBe(s.getState().activeId);
    expect(storage.getItem(TABS_KEY)).not.toBeNull();
  });

  it.each([
    ['not JSON', '{nope'],
    ['wrong shape', JSON.stringify({ tabs: 'x' })],
    ['empty list', JSON.stringify({ tabs: [], activeId: 'x' })],
    ['bad entries', JSON.stringify({ tabs: [{ id: 1, pageId: {} }], activeId: 1 })],
    ['null', 'null'],
  ])('corrupt storage (%s) falls back to one empty tab', (_, raw) => {
    const storage = memoryStorage();
    storage.setItem(TABS_KEY, raw);
    const s = createTabsStore(storage);
    expect(pageIds(s)).toEqual([null]);
    expect(active(s)).toBeDefined();
  });

  it("another user's saved tabs are not shown (no page titles leak between accounts on one browser)", () => {
    const storage = memoryStorage();
    const alice = createTabsStore(storage, 'alice');
    alice.open('secret', { title: 'Gizli not' });
    const bob = createTabsStore(storage, 'bob');
    expect(pageIds(bob)).toEqual([null]);
    expect(JSON.stringify(bob.getState())).not.toContain('Gizli not');
    expect(pageIds(createTabsStore(storage, 'bob'))).toEqual([null]);
  });

  it('an active id that is not in the list falls back to the first tab', () => {
    const storage = memoryStorage();
    storage.setItem(TABS_KEY, JSON.stringify({ tabs: [{ id: 't1', pageId: 'a', title: 'A' }], activeId: 'gone' }));
    const s = createTabsStore(storage);
    expect(active(s)?.id).toBe('t1');
  });

  it('works without storage (blocked or missing)', () => {
    for (const storage of [memoryStorage(true), null]) {
      const s = createTabsStore(storage);
      s.open('a');
      s.open('b', { newTab: true });
      expect(pageIds(s)).toEqual(['a', 'b']);
    }
  });

  it('notifies subscribers and gives a new snapshot object on every change', () => {
    const s = createTabsStore(memoryStorage());
    let calls = 0;
    const off = s.subscribe(() => calls++);
    const before = s.getState();
    s.open('a');
    expect(calls).toBe(1);
    expect(s.getState()).not.toBe(before);
    off();
    s.open('b', { newTab: true });
    expect(calls).toBe(1);
  });

  it('forgetPage drops tabs of a page that is gone (trashed or no longer visible)', () => {
    const s = createTabsStore(memoryStorage());
    s.open('a');
    s.open('b', { newTab: true });
    s.forgetPage('b');
    expect(pageIds(s)).toEqual(['a']);
    expect(active(s)?.pageId).toBe('a');
  });
});
