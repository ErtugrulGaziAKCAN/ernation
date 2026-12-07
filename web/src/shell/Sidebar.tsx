import { ChevronsLeft, ChevronsRight, ChevronDown, Home, Import, Inbox, LayoutGrid, Search, Settings, SquarePen, Trash2, X } from 'lucide-react';
import { useRef, useState, type DragEvent, type ReactNode } from 'react';
import type { User } from '../api';
import { useT } from '../i18n';
import { navigate } from '../router';
import { currentPlatform, shortcutLabel } from '../editor/shortcuts';
import { openSearch } from '../search/SearchDialog';
import { openImport } from '../io/import-ui';
import { openSettings } from '../settings/settings-ui';
import { openTeamspaceView } from '../teamspaces/teamspace-ui';
import { createPage, movePage, useCreatingPage } from './actions';
import { closeDrawer } from './drawer-store';
import { InboxPanel } from './InboxPanel';
import { useInbox } from '../inbox/inbox-store';
import { acceptsDrag, PageTree, type TreeContext } from './PageTree';
import { endDrag, getDragged, getDraggedRowDb, setHint, useDropHint } from './drag-state';
import { clampWidth, SIDEBAR_DEFAULT, sidebarLayout } from './sidebar-prefs';
import { useRecents, visibleRecents } from './recents-store';
import { SidebarSection } from './SidebarSection';
import { TeamspaceTree } from './TeamspaceTree';
import { TrashPanel } from './TrashPanel';
import { childrenOf, privateKey, type Model } from './tree-model';
import { useTree } from './tree-store';
import { WorkspaceBadge, WorkspaceMenu } from './WorkspaceMenu';
import { workspaceLabel } from '../settings/settings-model';

// The Notion-style sidebar, in Notion's order: workspace menu, Ara, Ana sayfa,
// Gelen Kutusu; sections Son açılanlar, Favoriler, Teamspace'ler (with "Teamspace'lere göz at"
// and a hover "+" that creates one), Paylaşılanlar, Özel; then
// Ayarlar (the settings window), İçe aktar (not for guests), Çöp kutusu. Şablonlar stays hidden until Plan 3.

export function Sidebar(props: {
  user: User; model: Model; activePageId: string | null; variant?: 'docked' | 'floating' | 'drawer'; onEnter?: () => void; onLeave?: () => void;
}) {
  const m = useT();
  const { user, model, activePageId, variant = 'docked', onEnter, onLeave } = props;
  const floating = variant === 'floating';
  const drawer = variant === 'drawer';
  const { width } = sidebarLayout.use();
  const [panel, setPanel] = useState<{ kind: 'workspace' | 'trash' | 'inbox'; anchor: HTMLElement } | null>(null);
  // A second press on the button that opened a panel closes it.
  const togglePanel = (kind: 'workspace' | 'trash' | 'inbox', anchor: HTMLElement) => setPanel((p) => (p?.kind === kind ? null : { kind, anchor }));
  const ctx: Omit<TreeContext, 'section'> = { model, activePageId, meId: user.id };
  const privateIds = childrenOf(model, privateKey(user.id)).map((p) => p.id);
  const privateHint = useDropHint('private');
  const isGuest = user.role === 'guest';
  const recents = visibleRecents(useRecents(user.id), (id) => model.byId.has(id));
  const workspace = useTree().tree?.workspace;
  const pending = workspace?.pending_signups ?? 0;

  const privateDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrag(e) || isGuest) return;
    e.preventDefault();
    setHint({ key: 'private', zone: 'inside' });
  };
  const privateDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!acceptsDrag(e) || isGuest) return;
    e.preventDefault();
    const dragged = getDragged()!;
    const rowDb = getDraggedRowDb();
    endDrag();
    void movePage(dragged, { kind: 'private', id: user.id }, undefined, { wasRow: rowDb !== null });
  };
  const newPrivatePage = () => void createPage({ kind: 'private', id: user.id });
  const newBusy = useCreatingPage({ kind: 'private', id: user.id });

  return (
    <nav
      className={`sidebar${floating ? ' floating' : ''}${drawer ? ' in-drawer' : ''}`}
      data-testid="sidebar"
      aria-label={m.appName}
      style={drawer ? undefined : { width }}
      onMouseEnter={floating ? onEnter : undefined}
      onMouseLeave={floating ? onLeave : undefined}
    >
      <div className="sidebar-top">
        <div className="workspace-row">
          <button
            type="button"
            className="workspace-button"
            aria-label={m.sidebar.workspaceMenu}
            onClick={(e) => togglePanel('workspace', e.currentTarget)}
          >
            <WorkspaceBadge />
            <span className="workspace-name" data-testid="workspace-name">
              {workspaceLabel(workspace?.name)}
            </span>
            <ChevronDown size={14} className="workspace-caret" />
          </button>
          {drawer ? (
            <button type="button" className="icon-button collapse-button" aria-label={m.phone.closeMenu} onClick={closeDrawer}>
              <X size={18} />
            </button>
          ) : floating ? (
            // The peeked sidebar docks again from here (Notion's "keep open").
            <button
              type="button"
              className="icon-button collapse-button"
              aria-label={m.sidebar.expand}
              title={`${m.sidebar.expand} (⌘\\)`}
              onClick={() => sidebarLayout.set((l) => ({ ...l, collapsed: false }))}
            >
              <ChevronsRight size={18} />
            </button>
          ) : (
            <button
              type="button"
              className="icon-button collapse-button"
              aria-label={m.sidebar.collapse}
              title={`${m.sidebar.collapse} (⌘\\)`}
              onClick={() => sidebarLayout.set((l) => ({ ...l, collapsed: true }))}
            >
              <ChevronsLeft size={18} />
            </button>
          )}
          {!isGuest && (
            <button type="button" className="icon-button" aria-label={m.sidebar.newPage} title={m.sidebar.newPage} aria-busy={newBusy} onClick={newPrivatePage}>
              <SquarePen size={18} />
            </button>
          )}
        </div>
        <NavRow
          icon={<Search size={18} />}
          label={m.sidebar.search}
          title={`${m.sidebar.search} (${shortcutLabel(currentPlatform(), { mod: true, key: 'K' })})`}
          onClick={() => openSearch({ mode: 'open' })}
        />
        <NavRow
          icon={<Home size={18} />}
          label={m.sidebar.home}
          active={activePageId === null}
          onClick={() => navigate('/')}
        />
        <InboxRow onClick={(el) => togglePanel('inbox', el)} />
      </div>

      <div className="sidebar-scroll">
        {recents.length > 0 && (
          <SidebarSection id="recents" label={m.sidebar.recents}>
            <PageTree ctx={{ ...ctx, section: 'recents' }} ids={recents} depth={0} />
          </SidebarSection>
        )}
        {model.favorites.length > 0 && (
          <SidebarSection id="favorites" label={m.sidebar.favorites}>
            <PageTree ctx={{ ...ctx, section: 'favorites' }} ids={model.favorites} depth={0} favoritesRoot />
          </SidebarSection>
        )}
        {!isGuest && (
          <SidebarSection
            id="teamspaces"
            label={m.sidebar.teamspaces}
            onAdd={() => openTeamspaceView({ kind: 'create' })}
            addLabel={m.sidebar.addTeamspace}
            footer={<NavRow icon={<LayoutGrid size={16} />} label={m.sidebar.browseTeamspaces} muted onClick={() => openTeamspaceView({ kind: 'browse' })} />}
          >
            {model.teamspaces.map((ts) => (
              <TeamspaceTree key={ts.id} ts={ts} ctx={ctx} />
            ))}
          </SidebarSection>
        )}
        {model.shared.length > 0 && (
          <SidebarSection id="shared" label={m.sidebar.shared}>
            <PageTree ctx={{ ...ctx, section: 'shared' }} ids={model.shared} depth={0} />
          </SidebarSection>
        )}
        {!isGuest && (
          <SidebarSection id="private" label={m.sidebar.private} onAdd={newPrivatePage} onDragOver={privateDragOver} onDrop={privateDrop} dropping={privateHint !== null}>
            <PageTree ctx={{ ...ctx, section: 'private' }} ids={privateIds} depth={0} />
          </SidebarSection>
        )}

        <div className="sidebar-bottom">
          <NavRow
            icon={<Settings size={18} />}
            label={m.sidebar.settings}
            badge={pending}
            badgeLabel={pending ? m.settings.pendingRequests(pending) : undefined}
            onClick={() => (pending ? openSettings('people', 'requests') : openSettings('account'))}
          />
          {/* "İçe aktar" (Plan 6 Task 10): asks where the result goes; not for guests. */}
          {!isGuest && <NavRow icon={<Import size={18} />} label={m.importer.entry} onClick={() => openImport({ target: null })} />}
          <NavRow icon={<Trash2 size={18} />} label={m.sidebar.trash} onClick={(el) => togglePanel('trash', el)} />
        </div>
      </div>

      {variant === 'docked' && <ResizeHandle />}
      {panel?.kind === 'workspace' && <WorkspaceMenu anchor={panel.anchor} user={user} onClose={() => setPanel(null)} />}
      {panel?.kind === 'trash' && <TrashPanel anchor={panel.anchor} model={model} onClose={() => setPanel(null)} />}
      {panel?.kind === 'inbox' && <InboxPanel anchor={panel.anchor} user={user} onClose={() => setPanel(null)} />}
    </nav>
  );
}

/** "Gelen Kutusu" with the unread count as its badge (≥ 1; "99+" past 99): "Gelen Kutusu, 3 okunmamış" to screen readers. */
function InboxRow({ onClick }: { onClick: (el: HTMLElement) => void }) {
  const m = useT();
  const { unread } = useInbox();
  const shown = unread > 99 ? m.inbox.many : unread;
  return (
    <NavRow icon={<Inbox size={18} />} label={m.sidebar.inbox} onClick={onClick} badge={unread > 0 ? shown : undefined} badgeLabel={unread > 0 ? m.inbox.unread(shown) : undefined} />
  );
}

/**
 * A sidebar row button. `badgeLabel` says what the badge counts: it is the
 * tooltip and joins the label in the accessible name ("Ayarlar, 2 bekleyen
 * katılma isteği"), since the badge itself is hidden from screen readers.
 */
export function NavRow(props: {
  icon: ReactNode; label: string; onClick?: (el: HTMLElement) => void; active?: boolean; disabled?: boolean; title?: string; muted?: boolean;
  badge?: number | string; badgeLabel?: string;
}) {
  const { icon, label, onClick, active, disabled, title, muted, badge, badgeLabel } = props;
  return (
    <button
      type="button"
      className={`row nav-row${active ? ' active' : ''}${muted ? ' muted' : ''}`}
      disabled={disabled}
      aria-disabled={disabled}
      aria-label={badge && badgeLabel ? `${label}, ${badgeLabel}` : undefined}
      title={badgeLabel ?? title}
      onClick={(e) => onClick?.(e.currentTarget)}
    >
      <span className="row-icon">
        <span className="row-icon-glyph">{icon}</span>
      </span>
      <span className="row-title">{label}</span>
      {!!badge && (
        <span className="nav-badge" aria-hidden data-testid="nav-badge">
          {badge}
        </span>
      )}
    </button>
  );
}

/** Drag the right edge to change the width; double-click resets it. */
function ResizeHandle() {
  const m = useT();
  const start = useRef<{ x: number; w: number } | null>(null);
  return (
    <div
      className="sidebar-resize"
      data-testid="sidebar-resize"
      role="separator"
      aria-orientation="vertical"
      aria-label={m.sidebar.resize}
      title={m.sidebar.resize}
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, w: sidebarLayout.get().width };
        document.body.classList.add('resizing');
      }}
      onPointerMove={(e) => {
        if (!start.current) return;
        const w = clampWidth(start.current.w + e.clientX - start.current.x);
        sidebarLayout.set((l) => ({ ...l, width: w }));
      }}
      onPointerUp={(e) => {
        start.current = null;
        e.currentTarget.releasePointerCapture(e.pointerId);
        document.body.classList.remove('resizing');
      }}
      onDoubleClick={() => sidebarLayout.set((l) => ({ ...l, width: SIDEBAR_DEFAULT }))}
    />
  );
}
