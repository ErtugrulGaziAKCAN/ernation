import type { InboxItem } from '../api';
import { messages } from '../i18n';
import { inbox, openItem, type InboxStore } from './inbox-store';

// System notifications for new Inbox items (Plan 6 Task 7, P6-R3): only in the desktop shell
// (window.ernationDesktop), only while its window is not focused, only for items created after the
// app started, and once per item. The shell grants the page the Notification permission
// (desktop/src/main.js); the web app never asks for it. A click brings the window to the front —
// `focusWindow()` where the shell offers it, else `window.focus()` (shells 0.1.0–0.1.3, F28) — and
// opens the item. Notifications need an open window: on macOS, closing the window leaves no page
// to show them (spec §10).

export type NotifyState = { desktop: boolean; focused: boolean; startedAt: number; shown: Set<string> };

/** True when `item` should become a system notification now; a true answer records it in `shown` (once per item). */
export function shouldNotify(item: InboxItem, s: NotifyState): boolean {
  if (!s.desktop || s.focused || item.read || item.archived || item.created_at <= s.startedAt || s.shown.has(item.id)) return false;
  s.shown.add(item.id);
  return true;
}

/** The notification's title: "{actor} · {page}". */
export const notifyTitle = (item: InboxItem): string => `${item.actor.name || messages().inbox.someone} · ${item.page.title || messages().untitled}`;

/** Shows `item` as a system notification; a click brings the window forward and opens the item. */
export function desktopNotify(item: InboxItem, open: (item: InboxItem) => void = (i) => openItem(i)): Notification | null {
  if (typeof Notification === 'undefined') return null;
  const n = new Notification(notifyTitle(item), { body: item.snippet, tag: item.id });
  n.onclick = () => {
    const shell = window.ernationDesktop;
    if (typeof shell?.focusWindow === 'function') void shell.focusWindow();
    else window.focus();
    open(item);
    n.close();
  };
  return n;
}

/**
 * Wires the app's Inbox to system notifications: on every rise of the Inbox sequence while the
 * desktop window is unfocused, the newest unread items are read and the new ones notified.
 * Returns the stop function.
 */
export function startDesktopNotifications(store: InboxStore = inbox, startedAt = Date.now()): () => void {
  if (typeof window === 'undefined' || !window.ernationDesktop || typeof Notification === 'undefined') return () => {};
  const state: NotifyState = { desktop: true, focused: document.hasFocus(), startedAt, shown: new Set() };
  let stopped = false;
  const check = async () => {
    state.focused = document.hasFocus();
    if (stopped || state.focused) return;
    try {
      const page = await store.peekUnread();
      for (const item of page) if (!stopped && shouldNotify(item, { ...state, focused: document.hasFocus() })) desktopNotify(item);
    } catch {
      // the next rise tries again
    }
  };
  const off = store.onRise(() => void check());
  return () => {
    stopped = true;
    off();
  };
}
