import { Inbox } from 'lucide-react';
import { useT } from '../i18n';
import { Popover, type Anchor } from '../ui/Popover';

// Gelen Kutusu: empty until mentions and comments arrive (Plan 5).

export function InboxPanel({ anchor, onClose }: { anchor: Anchor; onClose: () => void }) {
  const m = useT();
  return (
    <Popover anchor={anchor} onClose={onClose} placement="right-start" width={380} label={m.inbox.title} className="inbox-panel">
      <div className="panel-title">{m.inbox.title}</div>
      <div className="empty-state">
        <Inbox size={32} strokeWidth={1.5} />
        <div className="empty-title">{m.inbox.empty}</div>
        <div className="empty-hint">{m.inbox.emptyHint}</div>
      </div>
    </Popover>
  );
}
