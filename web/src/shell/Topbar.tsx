import { ALargeSmall, ChevronsRight, Download, Eye, FileText, History, Import, Lock, LockOpen, MessageSquare, MoreHorizontal, MoveHorizontal, PanelTop, Star } from 'lucide-react';
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type { PageDetail, PageFont, TreePage } from '../api';
import { Presence } from '../editor/Presence';
import { openImport } from '../io/import-ui';
import { useT } from '../i18n';
import { bodyEditable, closeComments, closeHistory, historyAllowed, openComments, openHistory, savePage, useCommentsOpen, useHistoryOpen, usePageState } from '../page/page-state';
import { ShareMenu } from '../share/ShareMenu';
import { CustomizePage } from '../page/CustomizePage';
import { useCommentPage } from '../comments/comment-state';
import { MenuDivider, MenuItem } from '../ui/Popover';
import { openPage, setFavorite } from './actions';
import { RowMenu } from './RowMenu';
import { TeamspaceIcon } from './TeamspaceIcon';
import { ancestors, rootOf, type Model } from './tree-model';
import { PageIcon } from '../page/PageIcon';
import { useOffTreeChain } from './off-tree';
import { currentUser } from '../me';
import { ExportDialog } from '../io/ExportDialog';
import { useIsPhone } from '../ui/viewport';
import { DrawerButton } from './DrawerButton';

// The 44 px bar above a page: breadcrumb (space / ancestors / page), then the avatars of the
// other people on the page (editor/Presence.tsx), "Salt okunur" when the body cannot be edited here, Paylaş (the share menu), Geçmiş (the
// version history, for content-write levels; a database's for `edit`), the favorite star and the
// "⋯" page menu: Sürüm geçmişi (the same levels), Dışa aktar (Plan 6 Task 9), İçe aktar (`edit_content` on a page,
// Plan 6 Task 10), Stil (Varsayılan / Serif / Mono), Küçük metin, Tam genişlik and the lock, for `edit` and above (parity 2.5, 2.17).
// Plan 6 Task 5: "Yorumlar" between Paylaş and Geçmiş (a page or a row page: the comments panel, with the open count)
// and "⋯ › Sayfayı özelleştir" (the page's comment options, `edit`).

export function Topbar(props: {
  model: Model | null; page: TreePage | null; meId: string; sidebarCollapsed: boolean; onExpandSidebar: () => void; onPeek: () => void; onPeekEnd: () => void;
}) {
  const m = useT();
  const { model, page, meId, sidebarCollapsed, onExpandSidebar, onPeek, onPeekEnd } = props;
  const phone = useIsPhone();
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [share, setShare] = useState<HTMLElement | null>(null);
  const [customize, setCustomize] = useState(false);
  // The share menu and "Sayfayı özelleştir" belong to the page they were opened on.
  useEffect(() => {
    setShare(null);
    setCustomize(false);
  }, [page?.id]);
  const state = usePageState(page?.id ?? null);
  const detail = state.detail;
  const readOnly = !!page && !!detail && !bodyEditable(page, state);
  const favorite = !!page && !!model?.favorites.includes(page.id);
  // A page's history needs the content-write level; a database's needs `edit` (P4-R16), and opens DatabaseHistory.
  const dbHistory = !!detail && detail.kind === 'database' && (detail.level === 'edit' || detail.level === 'full') && detail.trashed_at === null;
  const history = !!page && (historyAllowed(state) || dbHistory);
  const historyOpen = useHistoryOpen(page?.id ?? null);
  // "Dışa aktar" (Plan 6 Task 9): anyone who sees the page; a guest only with full access (parity §2.3).
  const [exporting, setExporting] = useState<string | null>(null);
  const level = detail?.level ?? page?.level ?? 'none';
  const canExport = !!page && level !== 'none' && (currentUser()?.role !== 'guest' || level === 'full');
  // Import into this page: a live, unlocked page (not a database) whose body this person may write.
  const importable = !!detail && detail.kind === 'page' && detail.trashed_at === null && !detail.locked && ['edit_content', 'edit', 'full'].includes(detail.level);

  return (
    <header className="topbar" data-testid="topbar">
      {phone && <DrawerButton />}
      {!phone && sidebarCollapsed && (
        <button
          type="button"
          className="icon-button"
          aria-label={m.sidebar.expand}
          title={`${m.sidebar.expand} (⌘\\)`}
          onClick={onExpandSidebar}
          onMouseEnter={onPeek}
          onMouseLeave={onPeekEnd}
        >
          <ChevronsRight size={18} />
        </button>
      )}
      <nav className="breadcrumb" aria-label={m.topbar.breadcrumb}>
        {model && page && <Crumbs model={model} page={page} />}
      </nav>
      {page && (
        <div className="topbar-actions">
          <Presence pageId={page.id} />
          {readOnly && (
            <span className="topbar-chip" data-testid="read-only-chip">
              <Eye size={14} aria-hidden /> {m.topbar.readOnly}
            </span>
          )}
          {/* A database template follows its database's sharing (Plan 6 Task 8, F43): its menu says so and opens nothing. */}
          <button
            type="button"
            className={`share-button${share ? ' open' : ''}`}
            aria-haspopup="dialog"
            aria-expanded={!!share}
            disabled={!!detail?.template}
            title={detail?.template ? m.templates.shareFollows : undefined}
            data-testid="share-button"
            onClick={(e) => setShare(share ? null : e.currentTarget)}
          >
            {m.topbar.share}
          </button>
          {detail && detail.id === page.id && detail.kind !== 'database' && <CommentsButton pageId={page.id} />}
          {history && (
            <button
              type="button"
              className={`icon-button${historyOpen ? ' open' : ''}`}
              aria-label={m.topbar.history}
              title={m.topbar.history}
              aria-pressed={historyOpen}
              data-testid="history-button"
              onClick={() => (historyOpen ? closeHistory(page.id) : openHistory(page.id))}
            >
              <History size={18} />
            </button>
          )}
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
          extra={
            history || canExport || importable || (detail && (detail.level === 'edit' || detail.level === 'full')) ? (
              <>
                {history && <MenuItem icon={<History size={16} />} label={m.topbar.versionHistory} onSelect={() => (setMenu(null), openHistory(page.id))} />}
                {canExport && <MenuItem icon={<Download size={16} />} label={m.exportDialog.title} onSelect={() => (setMenu(null), setExporting(page.id))} />}
                {/* "İçe aktar" (Plan 6 Task 10): files become pages under this page. */}
                {importable && <MenuItem icon={<Import size={16} />} label={m.importer.entry} onSelect={() => (setMenu(null), openImport({ target: { kind: 'page', id: page.id } }))} />}
                {(history || canExport || importable) && detail && (detail.level === 'edit' || detail.level === 'full') && <MenuDivider />}
                {detail && (detail.level === 'edit' || detail.level === 'full') && (
                  <PageOptions detail={detail} onCustomize={() => (setMenu(null), setCustomize(true))} />
                )}
              </>
            ) : undefined
          }
        />
      )}
      {exporting && <ExportDialog target={{ page: exporting }} onClose={() => setExporting(null)} />}
    </header>
  );
}

const FONTS: PageFont[] = ['default', 'serif', 'mono'];

/**
 * The "⋯" menu's page options: the style row, the two toggles, "Sayfayı özelleştir" (a page or a row
 * page: what shows around its body) and the lock (all `edit`, a database's lock `full`; none writes a
 * tree change).
 */
function PageOptions({ detail, onCustomize }: { detail: PageDetail; onCustomize: () => void }) {
  const m = useT();
  const id = detail.id;
  return (
    <>
      <div className="menu-heading" id={`style-${id}`}>
        {m.topbar.style}
      </div>
      <div className="style-row" role="group" aria-labelledby={`style-${id}`}>
        {FONTS.map((f) => (
          <button
            key={f}
            type="button"
            role="menuitemradio"
            aria-checked={detail.font === f}
            className={`style-choice font-${f}${detail.font === f ? ' selected' : ''}`}
            onClick={() => void savePage(id, { font: f })}
          >
            <span className="style-sample" aria-hidden>
              {m.topbar.fontSample}
            </span>
            <span className="style-name">{m.topbar.fonts[f]}</span>
          </button>
        ))}
      </div>
      <MenuDivider />
      <MenuItem kind="checkbox" icon={<ALargeSmall size={16} />} checked={detail.small_text} label={m.topbar.smallText} onSelect={() => void savePage(id, { small_text: !detail.small_text })} />
      <MenuItem kind="checkbox" icon={<MoveHorizontal size={16} />} checked={detail.full_width} label={m.topbar.fullWidth} onSelect={() => void savePage(id, { full_width: !detail.full_width })} />
      {detail.kind !== 'database' && <MenuItem icon={<PanelTop size={16} />} label={m.topbar.customize} onSelect={onCustomize} />}
      {/* A database's lock needs full access (P5-R71); a page's, `edit`. */}
      {(detail.kind !== 'database' || detail.level === 'full') && (
        <>
          <MenuDivider />
          {detail.locked ? (
            <MenuItem
              icon={<LockOpen size={16} />}
              label={detail.kind === 'database' ? m.database.settings.unlock : m.topbar.unlockPage}
              onSelect={() => void savePage(id, { locked: false })}
            />
          ) : (
            <MenuItem
              icon={<Lock size={16} />}
              label={detail.kind === 'database' ? m.database.settings.lock : m.topbar.lockPage}
              onSelect={() => void savePage(id, { locked: true })}
            />
          )}
        </>
      )}
    </>
  );
}

/**
 * "Yorumlar" (Plan 6 Task 5): opens and closes the comments panel of a page or row (the topbar's, or
 * the peek's for its row), with the page's open comment count once its editor has read the threads.
 */
export function CommentsButton({ pageId, testId = 'comments-button' }: { pageId: string; testId?: string }) {
  const m = useT();
  const open = useCommentsOpen(pageId);
  const count = useCommentPage(pageId).open ?? 0;
  const label = count > 0 ? `${m.topbar.comments}, ${m.topbar.openComments(count)}` : m.topbar.comments;
  return (
    <button
      type="button"
      className={`icon-button comments-button${open ? ' open' : ''}`}
      aria-label={label}
      title={count > 0 ? m.topbar.openComments(count) : m.topbar.comments}
      aria-pressed={open}
      data-testid={testId}
      data-count={count}
      onClick={() => (open ? closeComments(pageId) : openComments(pageId))}
    >
      <MessageSquare size={18} aria-hidden />
      {count > 0 && <span className="comments-count">{count}</span>}
    </button>
  );
}

/**
 * Space, ancestors, page. A page the tree does not hold (a row, a page under a row) gets its chain
 * from GET /api/pages/:id: a row's is its database's chain and the row, a page under a row the
 * row's chain and the page (P4-R35).
 */
function Crumbs({ model, page }: { model: Model; page: TreePage }) {
  const m = useT();
  const offTree = useOffTreeChain(model, page);
  const above = model.byId.has(page.id) ? ancestors(model, page.id) : offTree;
  const top = above.find((p) => model.byId.has(p.id)) ?? page;
  const root = rootOf(model, top.id);
  const items: { key: string; icon: ReactNode; label: string; id?: string }[] = [];
  if (root.kind === 'teamspace') {
    const ts = model.teamspaces.find((t) => t.id === root.id);
    if (ts) items.push({ key: ts.id, icon: <TeamspaceIcon name={ts.name} icon={ts.icon} size={16} />, label: ts.name });
  } else if (root.kind === 'private') {
    items.push({ key: 'private', icon: <Lock size={14} />, label: m.sidebar.private });
  }
  for (const p of [...above, page]) {
    items.push({ key: p.id, id: p.id, icon: <PageIcon icon={p.icon} size={14} fallback={<FileText size={14} />} />, label: p.title || m.untitled });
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
