import { LogOut, Settings } from 'lucide-react';
import { api, type User } from '../api';
import { tr } from '../i18n/tr';
import { navigate } from '../router';
import { openSettings } from '../settings/settings-ui';
import { MenuDivider, MenuItem, Popover, type Anchor } from '../ui/Popover';
import { resetTree } from './tree-store';

// The workspace name menu: who is signed in, Ayarlar (the theme moved to
// Ayarlar > Tercihler with Task 13) and sign out.

export function WorkspaceMenu({ anchor, user, onClose }: { anchor: Anchor; user: User; onClose: () => void }) {
  return (
    <Popover anchor={anchor} onClose={onClose} role="menu" label={tr.sidebar.workspaceMenu} width={280}>
      <div className="menu-account">
        <span className="workspace-avatar large" aria-hidden>
          {[...tr.appName][0]}
        </span>
        <span className="menu-account-text">
          <span className="menu-account-name">{tr.appName}</span>
          <span className="menu-account-email">{user.email}</span>
        </span>
      </div>
      <MenuDivider />
      <MenuItem
        icon={<Settings size={16} />}
        label={tr.workspaceMenu.settings}
        onSelect={() => {
          onClose();
          openSettings('account');
        }}
      />
      <MenuDivider />
      <MenuItem
        icon={<LogOut size={16} />}
        label={tr.workspaceMenu.logout}
        onSelect={async () => {
          onClose();
          await api.logout().catch(() => undefined);
          resetTree();
          window.dispatchEvent(new Event('ern:signed-out'));
          navigate('/login', { replace: true });
        }}
      />
    </Popover>
  );
}
