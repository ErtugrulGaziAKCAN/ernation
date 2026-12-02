import type { FullView } from '@ernation/shared';
import { Copy, Link, Pencil, Smile, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useT } from '../../i18n';
import { IconPicker } from '../../page/IconPicker';
import { MenuDivider, MenuItem, Popover, type Anchor } from '../../ui/Popover';
import { toast } from '../../ui/toast';
import { ConfirmDialog } from '../ConfirmDialog';
import { viewLabel } from './ViewTabs';

// A view tab's menu (Plan 5 Task 3, `edit`): "Yeniden adlandır" (a field in place of the menu),
// "Simge", "Çoğalt" (the copy right after it), "Sil" (after a confirm; never the last view) and
// "Görünüm bağlantısını kopyala". Every change is one view operation (the store's updateViews).

/** Where a view's link leads (F32: the only "copy link" of a view): the database page with `?v=`, or a linked view's host page and block. */
export function viewLink(view: string, place: { db: string } | { host: string; block: string }): string {
  if ('db' in place) return `${location.origin}/p/${place.db}?v=${encodeURIComponent(view)}`;
  return `${location.origin}/p/${place.host}?v=${encodeURIComponent(view)}#b-${place.block}`;
}

/** Copies a view's link and says so. */
export async function copyViewLink(link: string, copied: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(link);
    toast(copied);
  } catch {
    // The browser refused the clipboard: nothing to say beyond what it showed.
  }
}

export function ViewMenu(props: {
  view: FullView;
  anchor: Anchor;
  /** The only view left cannot be deleted. */
  last: boolean;
  link: string;
  /** The page an uploaded icon is kept under. */
  pageId: string;
  onClose(): void;
  onRename(name: string): void;
  onIcon(icon: string | null): void;
  onDuplicate(): void;
  onDelete(): Promise<void>;
}) {
  const m = useT();
  const mv = m.database.views;
  const { view } = props;
  const name = viewLabel(m, view);
  const [mode, setMode] = useState<'menu' | 'rename' | 'icon' | 'delete'>('menu');
  const initial = view.name || name;
  const [text, setText] = useState(initial);

  if (mode === 'icon') {
    return <IconPicker anchor={props.anchor} hasIcon={!!view.icon} pageId={props.pageId} onClose={props.onClose} onPick={(v) => props.onIcon(v)} />;
  }
  if (mode === 'delete') {
    return (
      <ConfirmDialog label={mv.delete} text={mv.deleteConfirm(name)} action={mv.delete} danger onCancel={props.onClose} onConfirm={props.onDelete} />
    );
  }
  if (mode === 'rename') {
    const save = () => {
      // Unchanged text keeps the name as it was: an unnamed view stays unnamed (review M1).
      const t = text.trim();
      if (text !== initial && t !== view.name) props.onRename(t);
      props.onClose();
    };
    return (
      <Popover anchor={props.anchor} onClose={save} label={mv.rename} width={260} className="db-popover">
        <div className="db-field">
          <input
            className="text-input"
            value={text}
            aria-label={mv.viewName}
            maxLength={100}
            autoFocus
            data-testid="db-view-rename"
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
              e.preventDefault();
              save();
            }}
          />
        </div>
      </Popover>
    );
  }
  return (
    <Popover anchor={props.anchor} onClose={props.onClose} role="menu" label={mv.tabMenu(name)} width={260}>
      <MenuItem icon={<Pencil size={16} />} label={mv.rename} onSelect={() => setMode('rename')} />
      <MenuItem icon={<Smile size={16} />} label={mv.icon} onSelect={() => setMode('icon')} />
      <MenuItem
        icon={<Copy size={16} />}
        label={mv.duplicate}
        onSelect={() => {
          props.onClose();
          props.onDuplicate();
        }}
      />
      <MenuItem
        icon={<Link size={16} />}
        label={mv.copyLink}
        onSelect={() => {
          props.onClose();
          void copyViewLink(props.link, mv.linkCopied);
        }}
      />
      <MenuDivider />
      <MenuItem icon={<Trash2 size={16} />} label={mv.delete} danger disabled={props.last} onSelect={() => setMode('delete')} />
    </Popover>
  );
}
