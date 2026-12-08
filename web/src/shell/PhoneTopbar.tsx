import { ArrowLeft, Eye, FileText, History, MessageSquare, MoreHorizontal, Share2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { TreePage } from '../api';
import { useCommentPage } from '../comments/comment-state';
import { PhonePresence } from '../editor/Presence';
import { useT } from '../i18n';
import { ExportDialog } from '../io/ExportDialog';
import { CustomizePage } from '../page/CustomizePage';
import { PageIcon } from '../page/PageIcon';
import { openComments, openHistory } from '../page/page-state';
import { back, canGoBack, navigate } from '../router';
import { ShareMenu } from '../share/ShareMenu';
import { MenuItem } from '../ui/Popover';
import { openPage } from './actions';
import { DrawerButton } from './DrawerButton';
import { useOffTreeChain } from './off-tree';
import { usePageActions } from './page-actions';
import { RowMenu } from './RowMenu';
import { PageMenuExtra } from './Topbar';
import { ancestors, type Model } from './tree-model';

// The compact header of a phone (≤ 767 px): ☰ (the drawer), back, the page's icon and title on one line, the other people on the page
// (editor/Presence.tsx PhonePresence), "Salt okunur" as an eye and ⋯. The ⋯ menu (a sheet) lists Paylaş, Yorumlar with the open count and Geçmiş before the row actions (Favori, Bağlantıyı kopyala, …)
// and the page options after them. It sits outside the page's scroller, so it stays put while the page scrolls.

/**
 * Back: the app's own history when it has some, else the page above this one (`above`: the off-tree chain for a row or a page under one,
 * else the tree's ancestors), else Home.
 */
export function phoneBack(page: TreePage | null, model: Model | null, above?: TreePage[]): () => void {
  return () => {
    if (canGoBack()) return back();
    const parent = page && model ? (above && above.length ? above : ancestors(model, page.id)).at(-1) : undefined;
    if (parent) return openPage(parent.id);
    navigate('/');
  };
}

export function PhoneTopbar(props: { model: Model | null; page: TreePage | null; meId: string }) {
  const m = useT();
  const { model, page, meId } = props;
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [share, setShare] = useState<HTMLElement | null>(null);
  const [customize, setCustomize] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  // The share menu and "Sayfayı özelleştir" belong to the page they were opened on.
  useEffect(() => {
    setShare(null);
    setCustomize(false);
    setMenu(null);
  }, [page?.id]);
  const actions = usePageActions(page, model);
  const { detail, readOnly, history } = actions;
  const openCount = useCommentPage(page?.id ?? null).open ?? 0;
  // As the desktop header: a page's or row's comments, not a database's.
  const comments = !!page && !!detail && detail.id === page.id && detail.kind !== 'database';
  const offTree = useOffTreeChain(model, page);
  const above = page && model && !model.byId.has(page.id) ? offTree : undefined;

  return (
    <header className="topbar phone-topbar" data-testid="topbar">
      <DrawerButton />
      {page && (
        <button type="button" className="icon-button" aria-label={m.phone.back} data-testid="phone-back" onClick={phoneBack(page, model, above)}>
          <ArrowLeft size={20} />
        </button>
      )}
      <div className="phone-title" data-testid="phone-title">
        {page ? (
          <>
            <span className="phone-title-icon">
              <PageIcon icon={page.icon} size={16} fallback={<FileText size={16} />} />
            </span>
            <span className="phone-title-text">{page.title || m.untitled}</span>
          </>
        ) : (
          m.sidebar.home
        )}
      </div>
      {page && <PhonePresence pageId={page.id} />}
      {page && readOnly && (
        <span className="phone-readonly" data-testid="read-only-chip" role="img" aria-label={m.topbar.readOnly}>
          <Eye size={18} aria-hidden />
        </span>
      )}
      {page && (
        <button
          type="button"
          className="icon-button"
          aria-label={m.topbar.more}
          aria-haspopup="menu"
          aria-expanded={!!menu}
          data-testid="phone-more"
          onClick={(e) => setMenu(menu ? null : e.currentTarget)}
        >
          <MoreHorizontal size={20} />
        </button>
      )}
      {share && page && <ShareMenu key={page.id} anchor={share} page={page} meId={meId} onClose={() => setShare(null)} />}
      {customize && detail && detail.id === page?.id && <CustomizePage detail={detail} onClose={() => setCustomize(false)} />}
      {menu && page && model && (
        <RowMenu
          anchor={menu}
          page={page}
          model={model}
          meId={meId}
          placement="bottom-end"
          inTopbar
          onClose={() => setMenu(null)}
          lead={
            <>
              <MenuItem
                icon={<Share2 size={16} />}
                label={m.topbar.share}
                disabled={!!detail?.template}
                onSelect={() => {
                  setShare(menu);
                  setMenu(null);
                }}
              />
              {comments && (
                <MenuItem
                  icon={<MessageSquare size={16} />}
                  label={m.phone.commentsCount(openCount)}
                  onSelect={() => {
                    setMenu(null);
                    openComments(page.id);
                  }}
                />
              )}
              {history && (
                <MenuItem
                  icon={<History size={16} />}
                  label={m.topbar.history}
                  onSelect={() => {
                    setMenu(null);
                    openHistory(page.id);
                  }}
                />
              )}
            </>
          }
          extra={
            actions.canExport || actions.importable || actions.canEditOptions ? (
              <PageMenuExtra
                page={page}
                actions={actions}
                withoutHistory
                closeMenu={() => setMenu(null)}
                onExport={() => setExporting(page.id)}
                onCustomize={() => setCustomize(true)}
              />
            ) : undefined
          }
        />
      )}
      {exporting && <ExportDialog target={{ page: exporting }} onClose={() => setExporting(null)} />}
    </header>
  );
}
