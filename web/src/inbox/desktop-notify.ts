import type { InboxItem } from '../api';
import { messages } from '../i18n';
import { inbox, openItem, systemLine, type InboxStore } from './inbox-store';

// System notifications for new Inbox items (Plan 6 Task 7, P6-R3): only in the desktop shell
// (window.ernationDesktop), only while its window is not focused, only for items newer than the
// newest one when the app started (server times), and once per item. The shell grants the page the Notification permission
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

/** The notification's title: "{actor} · {page}"; a backup alert's (Plan 9 Task 3): "Yedekler". */
export const notifyTitle = (item: InboxItem): string =>
  item.kind === 'system'
    ? messages().settings.tabs.backups
    : `${item.actor.name || messages().inbox.someone}${item.actor.via ? ` (${item.actor.via})` : ''} · ${item.page.title || messages().untitled}`;

/** The notification's body: the snippet; a backup alert's sentence. */
const notifyBody = (item: InboxItem): string => (item.kind === 'system' ? systemLine(item) : item.snippet);

/** Shows `item` as a system notification; a click brings the window forward and opens the item. */
export function desktopNotify(item: InboxItem, open: (item: InboxItem) => void = (i) => openItem(i)): Notification | null {
  if (typeof Notification === 'undefined') return null;
  const n = new Notification(notifyTitle(item), { body: notifyBody(item), tag: item.id });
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
 * desktop window is unfocused, the newest unread items are read (`notifications_unread`) and the
 * new ones notified. "New" is measured on the server's clock (review Minor 5): the baseline is the
 * newest Inbox item's time when the app starts, never this machine's time. Returns the stop function.
 */
export function startDesktopNotifications(store: InboxStore = inbox, env: { desktop: boolean; hasFocus(): boolean } = defaultEnv()): () => void {
  if (!env.desktop) return () => {};
  const state: NotifyState = { desktop: true, focused: env.hasFocus(), startedAt: Number.MAX_SAFE_INTEGER, shown: new Set() };
  let stopped = false;
  // Until the baseline is read, nothing is new (an unread item from before the start is not
  // notified); a failed read is tried again on the next rise (review N2).
  let baseline: Promise<boolean> | null = null;
  const loadBaseline = () =>
    (baseline ??= store.newestAt().then(
      (t) => ((state.startedAt = t), true),
      () => ((baseline = null), false),
    ));
  void loadBaseline();
  const check = async () => {
    if (!(await loadBaseline())) return;
    if (stopped || env.hasFocus()) return;
    try {
      const items = await store.peekUnread();
      for (const item of items) if (!stopped && shouldNotify(item, { ...state, focused: env.hasFocus() })) desktopNotify(item);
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

/** The desktop shell with the Notification API, and the window's focus. */
function defaultEnv() {
  const desktop = typeof window !== 'undefined' && !!window.ernationDesktop && typeof Notification !== 'undefined';
  return { desktop, hasFocus: () => document.hasFocus() };
}
