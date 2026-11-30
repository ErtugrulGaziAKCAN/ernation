import { FileText } from 'lucide-react';
import { useState } from 'react';
import type { TreePage } from '../api';
import { useT } from '../i18n';
import { Popover, type Anchor } from '../ui/Popover';
import { PageIcon } from '../page/PageIcon';
import { renamePage } from './actions';

// Notion's small rename box under a sidebar row: icon + title field; Enter saves.

export function RenamePopover({ anchor, page, onClose }: { anchor: Anchor; page: TreePage; onClose: () => void }) {
  const m = useT();
  const [title, setTitle] = useState(page.title);
  const save = () => {
    onClose();
    if (title !== page.title) void renamePage(page.id, title);
  };
  return (
    <Popover anchor={anchor} onClose={save} width={340} label={m.rowMenu.rename}>
      <div className="rename-box">
        <span className="rename-icon">
          <PageIcon icon={page.icon} size={18} fallback={<FileText size={18} />} />
        </span>
        <input
          autoFocus
          aria-label={m.rowMenu.rename}
          className="text-input"
          value={title}
          placeholder={m.untitled}
          onChange={(e) => setTitle(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save();
          }}
        />
      </div>
    </Popover>
  );
}
