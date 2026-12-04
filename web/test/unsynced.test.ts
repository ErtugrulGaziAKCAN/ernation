import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { ASK_AFTER_MS, ASK_AGAIN_MS, covers, createStore, trackUnsynced, type RoomStatus } from '../src/editor/room';
import { guardTabs } from '../src/shell/leave-guard';
import { createTabsStore } from '../src/shell/tabs-store';
import { allowReload, hasUnsynced, markUnsynced, onBeforeUnload } from '../src/page/unsynced';

// Unsynced edits (F2): this browser's own updates wait until the room's state vector holds them;
// the shell asks before leaving such a page and the window before closing.

const REMOTE = Symbol('provider');
const svOf = (doc: Y.Doc) => Y.decodeStateVector(Y.encodeStateVector(doc));

function setup(status: RoomStatus = 'synced') {
  const doc = new Y.Doc();
  const st = createStore<RoomStatus>(status);
  const asks: number[] = [];
  const t = trackUnsynced(doc, { remoteOrigin: REMOTE, status: st, ask: (id) => asks.push(id) });
  const type = (text: string) => doc.getText('t').insert(0, text);
  return { doc, st, asks, t, type };
}

describe('trackUnsynced', () => {
  afterEach(() => vi.useRealTimers());

  it('an own edit is unsynced until the room answers with a state vector that holds it', () => {
    vi.useFakeTimers();
    const { doc, asks, t, type } = setup();
    type('a');
    expect(t.pending.get()).toBe(true);
    vi.advanceTimersByTime(ASK_AFTER_MS);
    expect(asks).toEqual([1]);
    t.answer(1, svOf(doc));
    expect([t.unsynced.get(), t.pending.get()]).toEqual([false, false]);
  });

  it('an answer that lacks the edit, or an edit after the ask, keeps it unsynced and asks again', () => {
    vi.useFakeTimers();
    const { doc, asks, t, type } = setup();
    type('a');
    vi.advanceTimersByTime(ASK_AFTER_MS);
    t.answer(1, new Map());
    expect(t.unsynced.get()).toBe(true);
    vi.advanceTimersByTime(ASK_AGAIN_MS);
    expect(asks).toEqual([1, 2]);
    const sv = svOf(doc);
    type('b'); // typed while the question was out
    t.answer(2, sv);
    expect(t.unsynced.get()).toBe(true);
    vi.advanceTimersByTime(ASK_AFTER_MS);
    t.answer(3, svOf(doc));
    expect(t.unsynced.get()).toBe(false);
  });

  it('the room\'s own updates are not edits; nothing is asked while not synced, the ask follows the sync', () => {
    vi.useFakeTimers();
    const { doc, st, asks, t, type } = setup('reconnecting');
    const other = new Y.Doc();
    other.getText('t').insert(0, 'uzak');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other), REMOTE);
    expect(t.unsynced.get()).toBe(false);
    type('çevrimdışı');
    vi.advanceTimersByTime(10_000);
    expect(asks).toEqual([]);
    st.set('synced');
    vi.advanceTimersByTime(300);
    expect(asks).toEqual([1]);
  });

  it('a read-only room (its updates refused) stops asking and is not pending, though still unsynced', () => {
    vi.useFakeTimers();
    const { asks, t, type } = setup();
    type('a');
    t.pause(true);
    vi.advanceTimersByTime(10_000);
    expect(asks).toEqual([]);
    expect([t.unsynced.get(), t.pending.get()]).toEqual([true, false]);
    t.pause(false);
    expect(t.pending.get()).toBe(true);
  });

  it('covers compares every client clock', () => {
    expect(covers(new Map([[1, 5], [2, 3]]), new Map([[1, 5]]))).toBe(true);
    expect(covers(new Map([[1, 4]]), new Map([[1, 5]]))).toBe(false);
    expect(covers(new Map(), new Map([[9, 1]]))).toBe(false);
  });
});

describe('leave guard', () => {
  function tabs(pending: string[]) {
    const raw = createTabsStore(null, 'u');
    const asked: string[] = [];
    let answer = false;
    const stayed: string[] = [];
    const store = guardTabs(raw, {
      pending: (id) => pending.includes(id),
      ask: async () => (asked.push('ask'), answer),
      stayed: (id) => stayed.push(id),
    });
    return { store, asked, stayed, setAnswer: (v: boolean) => (answer = v) };
  }
  const shown = (s: ReturnType<typeof createTabsStore>) => s.getState().tabs.find((t) => t.id === s.getState().activeId)?.pageId;

  it('leaving a page with unsynced edits asks; staying keeps it and puts the address back, leaving goes', async () => {
    const { store, asked, stayed, setAnswer } = tabs(['p1']);
    store.open('p1');
    store.open('p2');
    await Promise.resolve();
    expect(asked).toEqual(['ask']);
    await Promise.resolve();
    expect(shown(store)).toBe('p1');
    expect(stayed).toEqual(['p1']);
    setAnswer(true);
    store.home();
    await new Promise((r) => setTimeout(r));
    expect(shown(store)).toBe(null);
  });

  it('nothing to ask: another page without unsynced edits, the same page, or a background tab closing', () => {
    const { store, asked } = tabs(['p1']);
    store.open('p2');
    store.open('p3');
    expect(shown(store)).toBe('p3');
    store.open('p1');
    store.open('p1');
    store.newTab();
    expect(asked).toEqual(['ask']);
  });
});

describe('the shell side', () => {
  it('beforeunload and the leave guard ask only while some page has unconfirmed edits and no connection', () => {
    const e = { preventDefault: vi.fn(), returnValue: undefined as unknown } as unknown as BeforeUnloadEvent;
    onBeforeUnload(e);
    expect(e.preventDefault).not.toHaveBeenCalled();
    // Connected: the edit is on its way (the room stays open in the background until confirmed).
    markUnsynced('p1', { pending: true, atRisk: false });
    expect(hasUnsynced('p1')).toBe(false);
    onBeforeUnload(e);
    expect(e.preventDefault).not.toHaveBeenCalled();
    markUnsynced('p1', { pending: true, atRisk: true });
    expect(hasUnsynced('p1')).toBe(true);
    onBeforeUnload(e);
    expect(e.preventDefault).toHaveBeenCalled();
    markUnsynced('p1', { pending: false, atRisk: true });
    expect(hasUnsynced()).toBe(false);
  });

  it('a stale reload bypasses the guard even while another page has at-risk edits (P8-R84 F3)', () => {
    const e = { preventDefault: vi.fn(), returnValue: undefined as unknown } as unknown as BeforeUnloadEvent;
    markUnsynced('x', { pending: true, atRisk: false });
    markUnsynced('y', { pending: true, atRisk: true });
    allowReload();
    onBeforeUnload(e);
    expect(e.preventDefault).not.toHaveBeenCalled();
    allowReload(false);
    markUnsynced('x', { pending: false, atRisk: false });
    markUnsynced('y', { pending: false, atRisk: false });
  });

  it('in the desktop app it blocks the unload only when the shell shows its own Stay/Leave dialog (leaveGuard); an older shell closes normally (N1)', () => {
    const g = globalThis as unknown as { window?: unknown };
    const had = 'window' in g;
    const before = g.window;
    const asked = () => {
      const e = { preventDefault: vi.fn(), returnValue: undefined as unknown } as unknown as BeforeUnloadEvent;
      onBeforeUnload(e);
      return (e.preventDefault as ReturnType<typeof vi.fn>).mock.calls.length > 0;
    };
    markUnsynced('p2', { pending: true, atRisk: true });
    try {
      g.window = { ernationDesktop: { version: '0.1.0', platform: 'darwin', leaveGuard: true } };
      expect(asked()).toBe(true);
      // A shell without the dialog would cancel the unload silently: the window must close (the edits stay in the device copy).
      g.window = { ernationDesktop: { version: '0.1.0', platform: 'darwin' } };
      expect(asked()).toBe(false);
      // A browser asks as before.
      g.window = {};
      expect(asked()).toBe(true);
    } finally {
      markUnsynced('p2', { pending: false, atRisk: false });
      if (had) g.window = before;
      else delete g.window;
    }
  });
});
