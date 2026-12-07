import { ArrowUpRight, Copy, CornerUpRight, Link2, PenLine, Star, StarOff, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { TreePage } from '../api';
import { useT } from '../i18n';
import { MenuDivider, MenuItem, Popover, type Anchor } from '../ui/Popover';
import { useIsPhone } from '../ui/viewport';
import { copyLink, duplicatePage, openPage, setFavorite, trashPage } from './actions';
import { MovePicker } from './MovePicker';
import { RenamePopover } from './RenamePopover';
import { canEdit, canManage, type Model } from './tree-model';

// The "⋯" menu of a page (sidebar row and top bar): favorite, copy link,
// duplicate, rename, move, delete, open in a new tab. "Çoğalt" from the top bar
// opens the copy; from the sidebar the copy is selected in place.

export function RowMenu(props: {
  anchor: Anchor;
  page: TreePage;
  model: Model;
  meId: string;
  onClose: () => void;
  placement?: 'bottom-start' | 'bottom-end';
  /** Items before Favorite: the phone header's Paylaş, Yorumlar and Geçmiş. */
  lead?: ReactNode;
  /** Items only the top bar's page menu has (Tam genişlik). */
  extra?: ReactNode;
  /** The top bar's page menu: "Çoğalt" opens the copy. */
  inTopbar?: boolean;
}) {
  const m = useT();
  const phone = useIsPhone();
  const { anchor, page, model, meId, onClose, placement, lead, extra, inTopbar } = props;
  const [mode, setMode] = useState<'menu' | 'rename' | 'move'>('menu');
  const favorite = model.favorites.includes(page.id);
  const run = (fn: () => void) => () => {
    onClose();
    fn();
  };

  if (mode === 'rename') return <RenamePopover anchor={anchor} page={page} onClose={onClose} />;
  if (mode === 'move') return <MovePicker anchor={anchor} page={page} model={model} meId={meId} onClose={onClose} />;
  return (
    <Popover anchor={anchor} onClose={onClose} role="menu" label={page.title || m.untitled} width={260} placement={placement}>
      {lead && (
        <>
          {lead}
          <MenuDivider />
        </>
      )}
      <MenuItem
        icon={favorite ? <StarOff size={16} /> : <Star size={16} />}
        label={favorite ? m.rowMenu.unfavorite : m.rowMenu.favorite}
        onSelect={run(() => void setFavorite(page.id, !favorite))}
      />
      <MenuDivider />
      <MenuItem icon={<Link2 size={16} />} label={m.rowMenu.copyLink} onSelect={run(() => void copyLink(page.id))} />
      <MenuItem
        icon={<Copy size={16} />}
        label={inTopbar ? m.topbar.duplicate : m.sidebar.duplicate}
        onSelect={run(() => void duplicatePage(page.id, { open: inTopbar }))}
      />
      <MenuItem icon={<PenLine size={16} />} label={m.rowMenu.rename} disabled={!canEdit(page)} onSelect={() => setMode('rename')} />
      <MenuItem icon={<CornerUpRight size={16} />} label={m.rowMenu.moveTo} disabled={!canManage(page)} onSelect={() => setMode('move')} />
      <MenuItem icon={<Trash2 size={16} />} label={m.rowMenu.delete} disabled={!canManage(page)} onSelect={run(() => void trashPage(page.id))} />
      {extra && (
        <>
          <MenuDivider />
          {extra}
        </>
      )}
      {/* There is no tab strip on a phone. */}
      {!phone && (
        <>
          <MenuDivider />
          <MenuItem
            icon={<ArrowUpRight size={16} />}
            label={m.rowMenu.openInNewTab}
            onSelect={run(() => openPage(page.id, { newTab: true, title: page.title, icon: page.icon }))}
          />
        </>
      )}
    </Popover>
  );
}
