// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxItem, PageInboxItem, SystemInboxItem } from '../src/api';
import { setLocale } from '../src/i18n';
import { desktopNotify, shouldNotify, startDesktopNotifications, type NotifyState } from '../src/inbox/desktop-notify';
import type { InboxStore } from '../src/inbox/inbox-store';

// System notifications for new Inbox items (Plan 6 Task 7, P6-R3, F28): only in the desktop
// shell, only while its window is unfocused, only for items created after the app started, once
// per item. A click brings the window forward (focusWindow when the shell has it, else
// window.focus for shells 0.1.0–0.1.3) and opens the item.

const item = (id: string, createdAt = 2000, o: Partial<PageInboxItem> = {}): PageInboxItem => ({
  id, kind: 'mention', page: { id: 'p1', title: 'Plan', icon: null, kind: 'page', parent_id: null, parent_title: null },
  thread_id: 't1', comment_id: 'c1', block_id: null, property_id: null, property_name: null,
  actor: { id: 'u1', name: 'Ali', avatar: null }, snippet: 'Bakar mısın?', created_at: createdAt, read: false, archived: false, resolved: false, can_reply: true, ...o,
});
const state = (o: Partial<NotifyState> = {}): NotifyState => ({ desktop: true, focused: false, startedAt: 1000, shown: new Set(), ...o });

describe('shouldNotify', () => {
  it('notifies only in the desktop shell, unfocused, once per item, never for items older than the start', () => {
    expect(shouldNotify(item('a'), state({ desktop: false }))).toBe(false);
    expect(shouldNotify(item('a'), state({ focused: true }))).toBe(false);
    expect(shouldNotify(item('a', 999), state())).toBe(false);
    expect(shouldNotify(item('a', 1000), state())).toBe(false);
    expect(shouldNotify(item('a', 2000, { read: true }), state())).toBe(false);
    const s = state();
    expect(shouldNotify(item('a'), s)).toBe(true);
    expect(shouldNotify(item('a'), s)).toBe(false);
    expect(shouldNotify(item('b'), s)).toBe(true);
    expect([...s.shown]).toEqual(['a', 'b']);
  });
});

describe('desktopNotify', () => {
  const made: { title: string; opts: NotificationOptions; n: { onclick: null | (() => void); close: () => void } }[] = [];
  beforeEach(() => {
    setLocale('tr');
    made.length = 0;
    vi.stubGlobal(
      'Notification',
      class {
        onclick: null | (() => void) = null;
        close = vi.fn();
        constructor(title: string, opts: NotificationOptions) {
          made.push({ title, opts, n: this });
        }
      },
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (window as { ernationDesktop?: unknown }).ernationDesktop;
  });

  it('shows "{actor} · {page}" with the snippet, tagged with the item id', () => {
    desktopNotify(item('a'), () => {});
    expect(made.map((x) => [x.title, x.opts])).toEqual([['Ali · Plan', { body: 'Bakar mısın?', tag: 'a' }]]);
  });

  it('a backup alert (Plan 9 Task 3) shows "Yedekler" with its sentence', () => {
    const sys: SystemInboxItem = {
      id: 's', kind: 'system', page: null, thread_id: null, comment_id: null, block_id: null, property_id: null, property_name: null, actor: null,
      snippet: 'backup_failed:door_unreachable', created_at: 2000, read: false, archived: false, resolved: false, can_reply: false,
    };
    const items: InboxItem[] = [sys];
    desktopNotify(items[0]!, () => {});
    expect(made.map((x) => [x.title, x.opts])).toEqual([['Yedekler', { body: 'Son gece yedeği başarısız oldu (door_unreachable).', tag: 's' }]]);
  });

  it('a click calls focusWindow when the shell has it, else window.focus', () => {
    const opened: string[] = [];
    const focusWindow = vi.fn(async () => undefined);
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => {});
    (window as { ernationDesktop?: unknown }).ernationDesktop = { focusWindow };
    desktopNotify(item('a'), (i) => opened.push(i.id));
    made[0]!.n.onclick!();
    expect(focusWindow).toHaveBeenCalledTimes(1);
    expect(focus).not.toHaveBeenCalled();
    expect(opened).toEqual(['a']);
    expect(made[0]!.n.close).toHaveBeenCalled();

    // An older shell (0.1.0–0.1.3) has no focusWindow.
    (window as { ernationDesktop?: unknown }).ernationDesktop = { version: '0.1.3' };
    desktopNotify(item('b'), (i) => opened.push(i.id));
    made[1]!.n.onclick!();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(opened).toEqual(['a', 'b']);
  });
});

describe('startDesktopNotifications (review Minor 9)', () => {
  const titles: string[] = [];
  beforeEach(() => {
    setLocale('tr');
    titles.length = 0;
    vi.stubGlobal('Notification', class {
      onclick = null;
      close() {}
      constructor(title: string) {
        titles.push(title);
      }
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  /** A store whose rises the test fires; its unread items and newest time are the test's. */
  function fakeStore(newest: number, unread: InboxItem[][]) {
    let rise: () => void = () => {};
    const peeks = vi.fn(async () => unread.shift() ?? []);
    const store = { onRise: (cb: () => void) => ((rise = cb), () => (rise = () => {})), peekUnread: peeks, newestAt: async () => newest } as unknown as InboxStore;
    return { store, peeks, rise: async () => (rise(), await flush()) };
  }
  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it('a failed baseline read is tried again on the next rise (review N2)', async () => {
    let fail = true;
    const peeks = vi.fn(async () => [item('n', 9000)]);
    let rise: () => void = () => {};
    const store = {
      onRise: (cb: () => void) => ((rise = cb), () => {}),
      peekUnread: peeks,
      newestAt: vi.fn(async () => (fail ? Promise.reject(new Error('offline')) : 5000)),
    } as unknown as InboxStore;
    startDesktopNotifications(store, { desktop: true, hasFocus: () => false });
    await flush();
    rise();
    await flush();
    expect(titles).toEqual([]); // no baseline yet: nothing is new
    fail = false;
    rise();
    await flush();
    expect(titles).toEqual(['Ali · Plan']);
  });

  it('on a rise while unfocused, items newer than the newest at start (server time) are notified, once; focused or outside the shell, none', async () => {
    let focused = false;
    const f = fakeStore(5000, [[item('old', 5000), item('new', 5001)], [item('new', 5001), item('next', 6000)], [item('later', 7000)]]);
    const stop = startDesktopNotifications(f.store, { desktop: true, hasFocus: () => focused });
    await f.rise();
    expect(titles).toEqual(['Ali · Plan']);
    await f.rise();
    expect(titles).toHaveLength(2); // "new" again is not repeated; "next" is
    focused = true;
    await f.rise();
    expect(titles).toHaveLength(2);
    expect(f.peeks).toHaveBeenCalledTimes(2); // focused: not even read
    stop();
    const web = fakeStore(0, [[item('x', 1)]]);
    startDesktopNotifications(web.store, { desktop: false, hasFocus: () => false });
    await web.rise();
    expect(web.peeks).not.toHaveBeenCalled();
  });
});
