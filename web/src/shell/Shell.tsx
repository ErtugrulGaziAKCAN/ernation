import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type TreePage, type User } from '../api';
import { useT } from '../i18n';
import { HomeView, NotFoundView } from '../page/StateViews';
import { PageView } from '../page/PageView';
import { back, forward, navigate, pagePath, useRoute } from '../router';
import { reloadMe, setCurrentUser } from '../me';
import { SettingsWindow } from '../settings/Settings';
import { useImportRequest } from '../io/import-ui';
import { TeamspaceWindows } from '../teamspaces/TeamspaceWindows';
import { LeaveConfirm } from './LeaveConfirm';
import { setUnsyncedOwner, startUnsyncedFlush } from '../page/unsynced';
import { Toasts } from '../ui/toast';
import { CommentFeedback } from '../comments/feedback';
import { currentPlatform } from '../editor/shortcuts';
import { openFind } from '../editor/FindBar';
import { copyLink, createPage, openPage, toggleTheme } from './actions';
import { DesktopUpdateBar } from './DesktopUpdateBar';
import { Sidebar } from './Sidebar';
import { PhoneDrawer } from './PhoneDrawer';
import { toggleDrawer } from './drawer-store';
import { isPhone, useIsPhone } from '../ui/viewport';
import { sidebarLayout } from './sidebar-prefs';
import { recentsStore } from './recents-store';
import { Tabs } from './Tabs';
import { ignoresRepeat, modalBlocks, shellShortcut, type ShellAction } from './shortcuts';
import { initTabs, tabsStore, useTabs } from './tabs-store';
import { Topbar } from './Topbar';
import { PhoneTopbar } from './PhoneTopbar';
import { startTreeSync, useTree } from './tree-store';
import { refTitles } from '../editor/blocks/ref-titles-store';
import { ancestors, type Model } from './tree-model';
import { parseIcon } from '../page/icons';
import { useOffTreePage } from './off-tree';
import { Peek } from '../database/peek/Peek';
import { closeSearch, openSearch, searchOpen, SearchWindow } from '../search/SearchDialog';

// The signed-in app: tab strip on top, sidebar on the left, the active tab's
// page on the right. The URL (/p/<id>) follows the active tab and the other
// way round (back/forward, a pasted link). A page the tree does not hold (a
// database row, a page under a row, P4-R35) is read with GET /api/pages/:id
// (off-tree.ts). A row address (/p/GOREV-12) is resolved first and the address
// replaced by /p/<uuid>, so tabs, recents and favorites only hold ids (P4-R39).
// A page address with `?peek=<row>` (Plan 5 Task 9) shows the page and that row in a peek over it.

// The import window loads when it first opens (Plan 6 Task 10): its CSV and Markdown code stays out of the first load.
const ImportWindow = lazy(() => import('../io/ImportDialog'));

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const mod = (e: KeyboardEvent) => e.metaKey || e.ctrlKey;

/**
 * Runs a shell key's action; false when it does nothing here, and the key is then left to the
 * browser (⌘F and ⌘L outside a page are the browser's find and address bar).
 */
function runShellAction(action: ShellAction, user: User, page: TreePage | null, model: Model | null): boolean {
  switch (action) {
    case 'copyLink':
      if (!page) return false;
      void copyLink(page.id);
      return true;
    case 'find':
      if (!page) return false;
      openFind(page.id);
      return true;
    case 'back':
      back();
      return true;
    case 'forward':
      forward();
      return true;
    case 'parent': {
      if (!page || !model) return false;
      const parent = ancestors(model, page.id).at(-1);
      if (parent) openPage(parent.id);
      return true;
    }
    case 'newPage':
      // At the top of the private pages; a guest has none.
      if (user.role === 'guest') return false;
      void createPage({ kind: 'private', id: user.id }, { after: null });
      return true;
    case 'toggleTheme':
      void toggleTheme(user);
      return true;
    case 'search':
      // Opens or closes the quick find, also before the tree is read (the server can still search).
      if (searchOpen()) closeSearch();
      else openSearch({ mode: 'open' });
      return true;
  }
}

/** The desktop app (its bridge is there): only there ⌘T reaches the page (a browser keeps it for its own new tab). */
const inDesktopApp = () => typeof window !== 'undefined' && !!window.ernationDesktop;

/** How long the peeked sidebar stays after the pointer leaves it (or what opened it), so it can cross the gap. */
const PEEK_HIDE_MS = 300;

/**
 * The collapsed sidebar's peek (Notion's hover sidebar): shown while the pointer is on the left
 * edge, on the topbar's open button or on the peeked sidebar itself, hidden a moment after it
 * leaves all of them. Collapsing or opening the sidebar ends it.
 */
function usePeek(collapsed: boolean) {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    clearTimeout(timer.current);
    setOpen(false);
  }, [collapsed]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(true);
  }, []);
  const hide = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(false), PEEK_HIDE_MS);
  }, []);
  return { open, show, hide };
}

export function Shell({ user }: { user: User }) {
  const m = useT();
  initTabs(user.id);
  setCurrentUser(user);
  const route = useRoute();
  const { tabs, activeId } = useTabs();
  const tree = useTree();
  const layout = sidebarLayout.use();
  // A phone (≤ 767 px): the sidebar is a drawer behind the header's ☰ and there is no tab strip (the desktop preference is read, never written).
  const phone = useIsPhone();
  const peek = usePeek(layout.collapsed);
  const importOpen = useImportRequest() !== null;
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0]!;
  const model = tree.model;
  const inTree = active.pageId && model ? model.byId.get(active.pageId) ?? null : null;
  const offTree = useOffTreePage(model && active.pageId && !inTree ? active.pageId : null);
  const page = inTree ?? offTree.page;
  // The titles asked for references the tree lacks live for one page view (P5b-R46).
  // A layout effect: it runs before the passive effects in which the new page's references ask for theirs.
  useLayoutEffect(() => refTitles.reset(), [active.pageId]);
  // A row address that resolved to nothing: not found, and no tab holds it.
  const [unresolved, setUnresolved] = useState<string | null>(null);

  useEffect(() => startTreeSync(), []);

  // Edits a closed window kept on this device are sent now (F2); stale local copies are deleted.
  useEffect(() => {
    setUnsyncedOwner(user.id);
    void startUnsyncedFlush(user.id).catch(() => undefined);
  }, [user.id]);

  // A role change (Ayarlar > Kişiler) reaches this client through an `acl`
  // row and the tree refetch; the tree says the role it was read with.
  const treeRole = tree.tree?.role;
  useEffect(() => {
    if (treeRole && treeRole !== user.role) reloadMe();
  }, [treeRole, user.role]);

  // URL → tabs: a pasted /p/<id> link opens that page; "/" on load keeps the
  // saved active tab (its address is put back); later "/" shows home.
  const routePage = route.name === 'page' ? route.pageId : null;
  const resolving = !!routePage && !UUID.test(routePage);
  const first = useRef(true);
  useEffect(() => {
    if (routePage && !UUID.test(routePage)) {
      // A row's address (GOREV-12): its id replaces it, then this effect opens that (P4-R39). The
      // load is past: a later "/" shows home rather than the saved tab.
      first.current = false;
      let live = true;
      setUnresolved(null);
      api.resolve(routePage).then(
        (id) => live && navigate(pagePath(id.toLowerCase()), { replace: true }),
        () => live && setUnresolved(routePage),
      );
      return () => void (live = false);
    }
    setUnresolved(null);
    const store = tabsStore();
    const current = store.getState().tabs.find((t) => t.id === store.getState().activeId);
    const onLoad = first.current;
    first.current = false;
    if (routePage && current?.pageId !== routePage) store.open(routePage);
    else if (!routePage && current?.pageId) {
      if (onLoad) navigate(pagePath(current.pageId), { replace: true });
      else store.home();
    }
  }, [routePage]);

  // Active tab → URL (read from the store: the effect above may just have changed it). An address
  // being resolved stays until its id replaces it (one that resolved to nothing gives way).
  useEffect(() => {
    if (resolving && unresolved !== routePage) return;
    const s = tabsStore().getState();
    navigate(pagePath(s.tabs.find((t) => t.id === s.activeId)?.pageId ?? null));
  }, [active.id, active.pageId]);

  // Tabs follow page titles and icons.
  useEffect(() => {
    if (!model) return;
    for (const t of tabsStore().getState().tabs) {
      const p = t.pageId ? model.byId.get(t.pageId) : undefined;
      if (p) tabsStore().setPageInfo(p.id, { title: p.title, icon: p.icon });
    }
    if (offTree.page) tabsStore().setPageInfo(offTree.page.id, { title: offTree.page.title, icon: offTree.page.icon });
  }, [model, tabs.length, offTree.page]);

  // Son açılanlar: every page shown in the active tab.
  useEffect(() => {
    if (page) recentsStore(user.id).visit(page.id);
  }, [page?.id, user.id]);

  useEffect(() => {
    const emoji = parseIcon(page?.icon);
    document.title = page ? `${emoji?.kind === 'emoji' ? `${emoji.emoji} ` : ''}${page.title || m.untitled}` : m.appName;
  }, [page]);

  // The shell's keys (Ctrl on Windows and Linux): ⌘T, ⌘W, ⌘⇧T, ⌘\ here, and shellShortcut's
  // (shortcuts.ts): ⌘L, ⌘F, ⌘[, ⌘], ⌘⇧U, ⌘N, ⌘⇧L, ⌘P / ⌘K. They read the page shown now. A modal
  // turns them off, except ⌘P / ⌘K, which open or close the quick find from anywhere (modalBlocks).
  // In the desktop app ⌘T opens the new tab with the quick find over it (parity 2.21).
  const shown = useRef<{ page: TreePage | null; model: Model | null }>({ page, model });
  shown.current = { page, model };
  useEffect(() => {
    const platform = currentPlatform();
    const onKey = (e: KeyboardEvent) => {
      const action = shellShortcut(e, platform);
      if (action) {
        // ⌘P / ⌘K are kept from the browser (print, its search box) even where they open nothing.
        if (modalBlocks(action, document)) return void (action === 'search' && e.preventDefault());
        if (ignoresRepeat(action, e)) return void e.preventDefault();
        if (runShellAction(action, user, shown.current.page, shown.current.model)) e.preventDefault();
        return;
      }
      if (!mod(e) || e.altKey) return;
      const key = e.key.toLowerCase();
      const store = tabsStore();
      if (key === 't' && e.shiftKey) store.reopenClosed();
      else if (key === 't') {
        store.newTab();
        if (inDesktopApp()) openSearch({ mode: 'new_tab', tabOpened: true });
      } else if (key === 'w' && !e.shiftKey) store.close(store.getState().activeId);
      else if (e.key === '\\' || e.code === 'Backslash') {
        if (isPhone()) toggleDrawer();
        else sidebarLayout.set((l) => ({ ...l, collapsed: !l.collapsed }));
      }
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [user]);

  return (
    <div className="app">
      {!phone && <Tabs model={model} />}
      <DesktopUpdateBar />
      <div className="app-body">
        {phone && model && <PhoneDrawer user={user} model={model} activePageId={active.pageId} />}
        {!phone && !layout.collapsed && model && <Sidebar user={user} model={model} activePageId={active.pageId} />}
        {!phone && layout.collapsed && (
          <div className="sidebar-peek-edge" data-testid="sidebar-peek-edge" aria-hidden onMouseEnter={peek.show} onMouseLeave={peek.hide} />
        )}
        {!phone && layout.collapsed && peek.open && model && (
          <Sidebar user={user} model={model} activePageId={active.pageId} variant="floating" onEnter={peek.show} onLeave={peek.hide} />
        )}
        <main className="main" data-testid="main">
          {phone ? (
            <PhoneTopbar model={model} page={page} meId={user.id} />
          ) : (
            <Topbar
              model={model}
              page={page}
              meId={user.id}
              sidebarCollapsed={layout.collapsed}
              onExpandSidebar={() => sidebarLayout.set((l) => ({ ...l, collapsed: false }))}
              onPeek={peek.show}
              onPeekEnd={peek.hide}
            />
          )}
          {tree.status === 'error' && !model && (
            <div className="state-view">
              <div className="empty-title">{tree.error}</div>
            </div>
          )}
          {model && unresolved && <NotFoundView />}
          {model && !unresolved && !resolving && !active.pageId && <HomeView user={user} />}
          {model && !unresolved && !resolving && active.pageId && (page ? <PageView key={page.id} page={page} /> : offTree.status !== 'loading' && <NotFoundView />)}
          {model && !unresolved && !resolving && page && route.name === 'page' && route.peek && route.pageId === page.id && UUID.test(route.peek) && (
            <Peek pageId={page.id} view={route.view ?? null} rowId={route.peek.toLowerCase()} />
          )}
        </main>
      </div>
      {user.role !== 'guest' && <TeamspaceWindows meId={user.id} />}
      <SettingsWindow user={user} />
      <SearchWindow model={model} meId={user.id} />
      {importOpen && (
        <Suspense fallback={null}>
          <ImportWindow user={user} />
        </Suspense>
      )}
      <LeaveConfirm />
      <Toasts />
      {/* The comments' confirm window and live region (Plan 6 Task 4): one for every editor, a peeked row's too. */}
      <CommentFeedback />
    </div>
  );
}
