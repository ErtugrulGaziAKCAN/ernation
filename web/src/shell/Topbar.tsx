import { ChevronsRight, FileText, Lock, MoreHorizontal, MoveHorizontal, Star } from 'lucide-react';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type { TreePage } from '../api';
import { useT } from '../i18n';
import { fullWidthPages, toggleFullWidth } from '../page/page-prefs';
import { ShareMenu } from '../share/ShareMenu';
import { MenuItem } from '../ui/Popover';
import { openPage, setFavorite } from './actions';
import { RowMenu } from './RowMenu';
import { TeamspaceIcon } from './TeamspaceIcon';
import { ancestors, rootOf, type Model } from './tree-model';

// The 44 px bar above a page: breadcrumb (space / ancestors / page), then
// Paylaş (the share menu), the favorite star and the "⋯" page menu.

export function Topbar(props: { model: Model | null; page: TreePage | null; meId: string; sidebarCollapsed: boolean; onExpandSidebar: () => void; onPeek: () => void }) {
  const m = useT();
  const { model, page, meId, sidebarCollapsed, onExpandSidebar, onPeek } = props;
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [share, setShare] = useState<HTMLElement | null>(null);
  // The share menu belongs to the page it was opened on.
  useEffect(() => setShare(null), [page?.id]);
  const fullWidth = fullWidthPages.use();
  const favorite = !!page && !!model?.favorites.includes(page.id);

  return (
    <header className="topbar" data-testid="topbar">
      {sidebarCollapsed && (
        <button type="button" className="icon-button" aria-label={m.sidebar.expand} title={`${m.sidebar.expand} (⌘\\)`} onClick={onExpandSidebar} onMouseEnter={onPeek}>
          <ChevronsRight size={18} />
        </button>
      )}
      <nav className="breadcrumb" aria-label={m.topbar.breadcrumb}>
        {model && page && <Crumbs model={model} page={page} />}
      </nav>
      {page && (
        <div className="topbar-actions">
          <button
            type="button"
            className={`share-button${share ? ' open' : ''}`}
            aria-haspopup="dialog"
            aria-expanded={!!share}
            onClick={(e) => setShare(share ? null : e.currentTarget)}
          >
            {m.topbar.share}
          </button>
          <button
            type="button"
            className={`icon-button${favorite ? ' starred' : ''}`}
            aria-label={favorite ? m.topbar.unfavorite : m.topbar.favorite}
            aria-pressed={favorite}
            onClick={() => void setFavorite(page.id, !favorite)}
          >
            <Star size={18} fill={favorite ? 'currentColor' : 'none'} />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={m.topbar.more}
            aria-haspopup="menu"
            aria-expanded={!!menu}
            onClick={(e) => setMenu(menu ? null : e.currentTarget)}
          >
            <MoreHorizontal size={18} />
          </button>
        </div>
      )}
      {share && page && <ShareMenu key={page.id} anchor={share} page={page} meId={meId} onClose={() => setShare(null)} />}
      {menu && page && model && (
        <RowMenu
          anchor={menu}
          page={page}
          model={model}
          meId={meId}
          placement="bottom-end"
          onClose={() => setMenu(null)}
          extra={
            <MenuItem
              kind="checkbox"
              icon={<MoveHorizontal size={16} />}
              checked={!!fullWidth[page.id]}
              label={m.topbar.fullWidth}
              onSelect={() => toggleFullWidth(page.id)}
            />
          }
        />
      )}
    </header>
  );
}

function Crumbs({ model, page }: { model: Model; page: TreePage }) {
  const m = useT();
  const root = rootOf(model, page.id);
  const items: { key: string; icon: ReactNode; label: string; id?: string }[] = [];
  if (root.kind === 'teamspace') {
    const ts = model.teamspaces.find((t) => t.id === root.id);
    if (ts) items.push({ key: ts.id, icon: <TeamspaceIcon name={ts.name} icon={ts.icon} size={16} />, label: ts.name });
  } else if (root.kind === 'private') {
    items.push({ key: 'private', icon: <Lock size={14} />, label: m.sidebar.private });
  }
  for (const p of [...ancestors(model, page.id), page]) {
    items.push({ key: p.id, id: p.id, icon: p.icon ? <span className="emoji">{p.icon}</span> : <FileText size={14} />, label: p.title || m.untitled });
  }
  return (
    <>
      {items.map((it, i) => (
        <Fragment key={it.key}>
          {i > 0 && <span className="crumb-sep">/</span>}
          <button type="button" className="crumb" disabled={!it.id} onClick={() => it.id && openPage(it.id)} title={it.label}>
            <span className="crumb-icon">{it.icon}</span>
            <span className="crumb-label">{it.label}</span>
          </button>
        </Fragment>
      ))}
    </>
  );
}
