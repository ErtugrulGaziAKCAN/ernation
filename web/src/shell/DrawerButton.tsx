import { Menu } from 'lucide-react';
import { useInbox } from '../inbox/inbox-store';
import { useT } from '../i18n';
import { openDrawer } from './drawer-store';

/** The header's ☰ on a phone: opens the drawer; a dot says there is something unread in the Inbox. The drawer's focus returns here. */
export function DrawerButton() {
  const m = useT();
  const { unread } = useInbox();
  return (
    <button
      type="button"
      className={`icon-button drawer-button${unread > 0 ? ' unread' : ''}`}
      aria-label={unread > 0 ? m.phone.openMenuUnread(unread) : m.phone.openMenu}
      aria-haspopup="dialog"
      data-drawer-opener=""
      data-testid="drawer-button"
      onClick={openDrawer}
    >
      <Menu size={20} />
    </button>
  );
}
