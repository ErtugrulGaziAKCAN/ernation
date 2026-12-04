import { describe, expect, it, vi } from 'vitest';
import type { InboxItem, InboxPage, PageInboxItem, SystemInboxItem } from '../src/api';
import { setLocale } from '../src/i18n';
import { createInboxStore, groupByPage, hiddenKinds, itemPath, openItem, systemLine, withKinds, type InboxDeps } from '../src/inbox/inbox-store';

// The Inbox store (Plan 6 Task 7): the badge count follows the Inbox sequence of the change-log
// polls (a rise reads the count once, and the list while the panel is open); read and archive
// actions show at once and roll back with a toast when the server refuses.

const item = (id: string, o: Partial<PageInboxItem> = {}): PageInboxItem => ({
  id, kind: 'mention', page: { id: 'p1', title: 'Sayfa', icon: null, kind: 'page', parent_id: null, parent_title: null },
  thread_id: null, comment_id: null, block_id: null, property_id: null, property_name: null,
  actor: { id: 'u1', name: 'Ali', avatar: null }, snippet: 'Not', created_at: 1, read: false, archived: false, resolved: false, can_reply: false, ...o,
});

function harness(page: InboxPage = { items: [item('a'), item('b')], unread: 2, next_cursor: null }, over: Partial<InboxDeps> = {}) {
  const toasts: string[] = [];
  const deps: InboxDeps = {
    list: vi.fn(async () => page),
    count: vi.fn(async () => page.unread),
    read: vi.fn(async () => ({ ok: true })),
    archive: vi.fn(async () => ({ ok: true })),
    now: () => 1000,
    toast: (t) => toasts.push(t),
    ...over,
  };
  return { deps, toasts, store: createInboxStore(deps) };
}
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('the count', () => {
  it('a rising inbox number refetches the count once', async () => {
    const { deps, store } = harness();
    await store.start();
    expect(deps.count).toHaveBeenCalledTimes(1);
    expect(store.unread()).toBe(2);
    // The first number is the baseline (it reads the count once: something may have come since the start).
    store.onInboxSeq(5);
    await flush();
    expect(deps.count).toHaveBeenCalledTimes(2);
    // The same number, or a lower one, reads nothing.
    store.onInboxSeq(5);
    store.onInboxSeq(4);
    await flush();
    expect(deps.count).toHaveBeenCalledTimes(2);
    // A rise reads it once; the list is not read while the panel is closed.
    store.onInboxSeq(6);
    await flush();
    expect(deps.count).toHaveBeenCalledTimes(3);
    expect(deps.list).not.toHaveBeenCalled();
    // While the panel is open a rise reads its list too.
    await store.open('inbox', false);
    store.onInboxSeq(7);
    await flush();
    expect(deps.count).toHaveBeenCalledTimes(4);
    expect(deps.list).toHaveBeenCalledTimes(2);
  });

  it('rises during a count read it once more after it, not once each', async () => {
    let release: (n: number) => void = () => {};
    const count = vi.fn(() => new Promise<number>((r) => (release = r)));
    const { store } = harness(undefined, { count });
    store.onInboxSeq(1);
    store.onInboxSeq(2);
    store.onInboxSeq(3);
    expect(count).toHaveBeenCalledTimes(1);
    release(4);
    await flush();
    expect(count).toHaveBeenCalledTimes(2);
    release(5);
    await flush();
    expect(store.unread()).toBe(5);
  });
});

describe('the badge equals the panel (review I1)', () => {
  it('a failed count after a rise is read again on the next changes answer, without a rise', async () => {
    let fail = true;
    const count = vi.fn(async () => (fail ? Promise.reject(new Error('503')) : 3));
    const { store } = harness(undefined, { count });
    store.onInboxSeq(1);
    store.onInboxSeq(2);
    await flush();
    expect(store.unread()).toBe(0);
    fail = false;
    store.onInboxSeq(2); // the same number: read again because the last one failed
    await flush();
    expect(store.unread()).toBe(3);
    const calls = count.mock.calls.length;
    store.onInboxSeq(2); // now fresh: nothing
    await flush();
    expect(count).toHaveBeenCalledTimes(calls);
  });

  it('a count read across a local action is dropped and read again on the next answer', async () => {
    let release: (n: number) => void = () => {};
    const count = vi.fn(() => new Promise<number>((r) => (release = r)));
    const { store } = harness(undefined, { count });
    await store.open('inbox', false);
    store.onInboxSeq(1);
    await store.setRead(['a'], true); // the action happens while the count is out
    release(2);
    await flush();
    expect(store.unread()).toBe(1); // the optimistic value stands
    store.onInboxSeq(1);
    expect(count).toHaveBeenCalledTimes(2);
  });

  it('a tree reload that may hide or show pages reads the count and the open list again', async () => {
    const { deps, store } = harness();
    await store.start();
    store.onMasking();
    await flush();
    expect(deps.count).toHaveBeenCalledTimes(2);
    expect(deps.list).not.toHaveBeenCalled();
    await store.open('inbox', false);
    store.onMasking();
    await flush();
    expect(deps.list).toHaveBeenCalledTimes(2);
  });

  it("an action answering the next number needs no refetch in this window; one that skipped a number does", async () => {
    let next = 6;
    const { deps, store } = harness(undefined, { read: vi.fn(async () => ({ ok: true, inbox: next })) });
    store.onInboxSeq(5);
    await flush();
    const counts = (deps.count as ReturnType<typeof vi.fn>).mock.calls.length;
    await store.setRead(['a'], true);
    store.onInboxSeq(6); // the poll sees our own bump only
    await flush();
    expect(deps.count).toHaveBeenCalledTimes(counts);
    next = 8; // a notification came between: 7 was someone else's
    await store.setRead(['b'], true);
    store.onInboxSeq(8);
    await flush();
    expect(deps.count).toHaveBeenCalledTimes(counts + 1);
  });

  it('at the 100 cap an own action reads the count again instead of counting down from "99+" (review N1)', async () => {
    const unread = Array.from({ length: 3 }, (_, i) => item(`u${i}`));
    let server = 100;
    const count = vi.fn(async () => server);
    const { store } = harness({ items: unread, unread: 100, next_cursor: 'c' }, { count, read: vi.fn(async () => ({ ok: true, inbox: 6 })) });
    store.onInboxSeq(5);
    await flush();
    await store.open('inbox', false);
    expect(store.unread()).toBe(100);
    const before = count.mock.calls.length;
    await store.setRead(['u0'], true); // 150 unread on the server: still 100 after it
    await flush();
    expect(count).toHaveBeenCalledTimes(before + 1);
    expect(store.unread()).toBe(100);
    // Below the cap the answer's number is taken and nothing is read.
    server = 40;
    await store.start();
    const below = count.mock.calls.length;
    await store.setRead(['u1'], true);
    await flush();
    expect(count).toHaveBeenCalledTimes(below);
  });

  it('a list read across a local action does not stay loading; the next answer reads it again', async () => {
    let release: (p: InboxPage) => void = () => {};
    const list = vi.fn(() => new Promise<InboxPage>((r) => (release = r)));
    const { store } = harness(undefined, { list });
    store.onInboxSeq(1); // the baseline (the panel is closed: the count only)
    const opening = store.open('inbox', false);
    void store.markAllRead();
    release({ items: [item('a')], unread: 1, next_cursor: null });
    await opening;
    expect(store.get().list!.loading).toBe(false);
    store.onInboxSeq(1); // no rise, but the dropped list is read again
    expect(list).toHaveBeenCalledTimes(2);
  });
});

describe('actions', () => {
  it('mark read shows at once and lowers the count; the server is told the ids', async () => {
    const { deps, store } = harness();
    await store.open('inbox', false);
    await store.setRead(['a'], true);
    expect(store.items('inbox', false)!.map((i) => [i.id, i.read])).toEqual([['a', true], ['b', false]]);
    expect(store.unread()).toBe(1);
    expect(deps.read).toHaveBeenCalledWith({ ids: ['a'], read: true });
    await store.markAllRead();
    expect(store.unread()).toBe(0);
    expect(deps.read).toHaveBeenLastCalledWith({ all: true, read: true });
  });

  it('a failed archive rolls back and toasts', async () => {
    setLocale('tr');
    const { store, toasts } = harness(undefined, { archive: vi.fn(async () => Promise.reject(new Error('503'))) });
    await store.open('inbox', false);
    const archiving = store.setArchived(['a'], true);
    // Gone at once…
    expect(store.items('inbox', false)!.map((i) => i.id)).toEqual(['b']);
    expect(store.unread()).toBe(1);
    await archiving;
    // …and back when the server refused.
    expect(store.items('inbox', false)!.map((i) => i.id)).toEqual(['a', 'b']);
    expect(store.unread()).toBe(2);
    expect(toasts).toEqual(['Gelen Kutusu güncellenemedi. Tekrar deneyin.']);
  });

  it('archive read keeps unread items; archive all empties the list; more appends the next page', async () => {
    const first: InboxPage = { items: [item('a', { read: true }), item('b')], unread: 1, next_cursor: 'c1' };
    const second: InboxPage = { items: [item('c')], unread: 1, next_cursor: null };
    const list = vi.fn(async (_v: string, _u: boolean, cursor?: string | null) => (cursor ? second : first));
    const { store, deps } = harness(first, { list });
    await store.open('inbox', false);
    await store.more();
    expect(list).toHaveBeenLastCalledWith('inbox', false, 'c1');
    expect(store.items('inbox', false)!.map((i) => i.id)).toEqual(['a', 'b', 'c']);
    await store.archiveScope('read');
    expect(store.items('inbox', false)!.map((i) => i.id)).toEqual(['b', 'c']);
    expect(deps.archive).toHaveBeenLastCalledWith({ scope: 'read', archived: true });
    await store.archiveScope('all');
    expect(store.items('inbox', false)).toEqual([]);
    expect(store.unread()).toBe(0);
  });
});

describe('model', () => {
  it('groups by page in the order of their newest item', () => {
    const p2 = { id: 'p2', title: 'İki', icon: null, kind: 'page' as const, parent_id: null, parent_title: null };
    const groups = groupByPage([item('a'), item('b', { page: p2 }), item('c')]);
    expect(groups.map((g) => [g.page?.id, g.items.map((i) => i.id)])).toEqual([['p1', ['a', 'c']], ['p2', ['b']]]);
  });

  it('backup alerts (Plan 9 Task 3): one page-less group, a sentence from their code, and they open Ayarlar › Yedekler', () => {
    const sys = (id: string, snippet: string): SystemInboxItem => ({
      id, kind: 'system', page: null, thread_id: null, comment_id: null, block_id: null, property_id: null, property_name: null, actor: null,
      snippet, created_at: 1, read: false, archived: false, resolved: false, can_reply: false,
    });
    const items: InboxItem[] = [sys('s1', 'backup_stale:37'), item('a'), sys('s2', 'drill_due:36')];
    expect(groupByPage(items).map((g) => [g.page?.id ?? null, g.items.map((i) => i.id)])).toEqual([[null, ['s1', 's2']], ['p1', ['a']]]);
    setLocale('tr');
    expect(systemLine(sys('s', 'backup_stale:37'))).toBe('Gece yedeği 37 saattir alınamadı.');
    expect(systemLine(sys('s', 'backup_failed:store_upload_failed'))).toBe('Son gece yedeği başarısız oldu (store_upload_failed).');
    expect(systemLine(sys('s', 'drill_due:36'))).toBe('Yedekten geri yükleme provası 36 gündür yapılmadı.');
    expect(systemLine(sys('s', 'other:1'))).toBe('other:1');
    setLocale('en');
    expect(systemLine(sys('s', 'backup_stale:37'))).toBe('The nightly backup hasn’t run for 37 hours.');
    setLocale('tr');
    const setRead = vi.fn(async () => undefined);
    openItem(sys('s1', 'backup_stale:37'), { setRead } as never);
    expect(setRead).toHaveBeenCalledWith(['s1'], true);
  });

  it('where an item opens: a body mention at its block, a comment with its thread (a row in its database\'s peek), an assignment the row', () => {
    expect(itemPath(item('a', { block_id: 'b1' }))).toBe('/p/p1#b-b1');
    expect(itemPath(item('a', { kind: 'reply', thread_id: 't1' }))).toBe('/p/p1?thread=t1');
    const row = { id: 'r1', title: 'Satır', icon: null, kind: 'row' as const, parent_id: 'db1', parent_title: 'Görevler' };
    expect(itemPath(item('a', { kind: 'comment', thread_id: 't1', page: row }))).toBe('/p/db1?peek=r1&thread=t1');
    // A row whose database the reader cannot see opens as its own page.
    expect(itemPath(item('a', { kind: 'comment', thread_id: 't1', page: { ...row, parent_id: null, parent_title: null } }))).toBe('/p/r1?thread=t1');
    expect(itemPath(item('a', { kind: 'assigned', property_id: 'f1', page: row }))).toBe('/p/r1');
    expect(itemPath(item('a', { kind: 'share' }))).toBe('/p/p1');
  });

  it('the kinds to show: comments and replies go together; prefs keep a fixed order', () => {
    const hidden = hiddenKinds('assigned,bogus');
    expect([...hidden]).toEqual(['assigned']);
    expect(withKinds(hidden, 'comments', false)).toEqual(['comment', 'reply', 'assigned']);
    expect(withKinds(new Set(['comment', 'reply', 'assigned']), 'assigned', true)).toEqual(['comment', 'reply']);
  });
});
