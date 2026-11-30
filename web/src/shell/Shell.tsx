import { useEffect, useRef, useState } from 'react';
import type { User } from '../api';
import { useT } from '../i18n';
import { HomeView, NotFoundView } from '../page/StateViews';
import { PageView } from '../page/PageView';
import { navigate, pagePath, useRoute } from '../router';
import { reloadMe, setCurrentUser } from '../me';
import { SettingsWindow } from '../settings/Settings';
import { TeamspaceWindows } from '../teamspaces/TeamspaceWindows';
import { Toasts } from '../ui/toast';
import { createPage } from './actions';
import { DesktopUpdateBar } from './DesktopUpdateBar';
import { Sidebar } from './Sidebar';
import { sidebarLayout } from './sidebar-prefs';
import { recentsStore } from './recents-store';
import { Tabs } from './Tabs';
import { initTabs, tabsStore, useTabs } from './tabs-store';
import { Topbar } from './Topbar';
import { startTreeSync, useTree } from './tree-store';
import { parseIcon } from '../page/icons';

// The signed-in app: tab strip on top, sidebar on the left, the active tab's
// page on the right. The URL (/p/<id>) follows the active tab and the other
// way round (back/forward, a pasted link).

const mod = (e: KeyboardEvent) => e.metaKey || e.ctrlKey;

export function Shell({ user }: { user: User }) {
  const m = useT();
  initTabs(user.id);
  setCurrentUser(user);
  const route = useRoute();
  const { tabs, activeId } = useTabs();
  const tree = useTree();
  const layout = sidebarLayout.use();
  const [peek, setPeek] = useState(false);
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0]!;
  const model = tree.model;
  const page = active.pageId && model ? model.byId.get(active.pageId) ?? null : null;

  useEffect(() => startTreeSync(), []);

  // A role change (Ayarlar > Kişiler) reaches this client through an `acl`
  // row and the tree refetch; the tree says the role it was read with.
  const treeRole = tree.tree?.role;
  useEffect(() => {
    if (treeRole && treeRole !== user.role) reloadMe();
  }, [treeRole, user.role]);

  // URL → tabs: a pasted /p/<id> link opens that page; "/" on load keeps the
  // saved active tab (its address is put back); later "/" shows home.
  const routePage = route.name === 'page' ? route.pageId : null;
  const first = useRef(true);
  useEffect(() => {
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

  // Active tab → URL (read from the store: the effect above may just have changed it).
  useEffect(() => {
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
  }, [model, tabs.length]);

  // Son açılanlar: every page shown in the active tab.
  useEffect(() => {
    if (page) recentsStore(user.id).visit(page.id);
  }, [page?.id, user.id]);

  useEffect(() => {
    const emoji = parseIcon(page?.icon);
    document.title = page ? `${emoji?.kind === 'emoji' ? `${emoji.emoji} ` : ''}${page.title || m.untitled}` : m.appName;
  }, [page]);

  // ⌘T, ⌘W, ⌘⇧T, ⌘\, ⌘N (Ctrl on Windows and Linux).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!mod(e) || e.altKey) return;
      const key = e.key.toLowerCase();
      const store = tabsStore();
      if (key === 't' && e.shiftKey) store.reopenClosed();
      else if (key === 't') store.newTab();
      else if (key === 'w' && !e.shiftKey) store.close(store.getState().activeId);
      else if (e.key === '\\' || e.code === 'Backslash') sidebarLayout.set((l) => ({ ...l, collapsed: !l.collapsed }));
      else if (key === 'n' && !e.shiftKey && user.role !== 'guest') void createPage({ kind: 'private', id: user.id });
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [user]);

  return (
    <div className="app">
      <Tabs model={model} />
      <DesktopUpdateBar />
      <div className="app-body">
        {!layout.collapsed && model && <Sidebar user={user} model={model} activePageId={active.pageId} />}
        {layout.collapsed && peek && model && (
          <Sidebar user={user} model={model} activePageId={active.pageId} floating onLeave={() => setPeek(false)} />
        )}
        <main className="main" data-testid="main">
          <Topbar
            model={model}
            page={page}
            meId={user.id}
            sidebarCollapsed={layout.collapsed}
            onExpandSidebar={() => {
              setPeek(false);
              sidebarLayout.set((l) => ({ ...l, collapsed: false }));
            }}
            onPeek={() => setPeek(true)}
          />
          {tree.status === 'error' && !model && (
            <div className="state-view">
              <div className="empty-title">{tree.error}</div>
            </div>
          )}
          {model && !active.pageId && <HomeView user={user} />}
          {model && active.pageId && (page ? <PageView key={page.id} page={page} /> : <NotFoundView />)}
        </main>
      </div>
      {user.role !== 'guest' && <TeamspaceWindows meId={user.id} />}
      <SettingsWindow user={user} />
      <Toasts />
    </div>
  );
}
