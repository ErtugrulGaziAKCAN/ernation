import { Inbox } from 'lucide-react';
import { tr } from '../i18n/tr';
import { Popover, type Anchor } from '../ui/Popover';

// Gelen Kutusu: empty until mentions and comments arrive (Plan 5).

export function InboxPanel({ anchor, onClose }: { anchor: Anchor; onClose: () => void }) {
  return (
    <Popover anchor={anchor} onClose={onClose} placement="right-start" width={380} label={tr.inbox.title} className="inbox-panel">
      <div className="panel-title">{tr.inbox.title}</div>
      <div className="empty-state">
        <Inbox size={32} strokeWidth={1.5} />
        <div className="empty-title">{tr.inbox.empty}</div>
        <div className="empty-hint">{tr.inbox.emptyHint}</div>
      </div>
    </Popover>
  );
}
