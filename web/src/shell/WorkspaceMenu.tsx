import { LogOut, Settings } from 'lucide-react';
import { api, type User } from '../api';
import { useT } from '../i18n';
import { navigate } from '../router';
import { openSettings } from '../settings/settings-ui';
import { MenuDivider, MenuItem, Popover, type Anchor } from '../ui/Popover';
import { workspaceLabel } from '../settings/settings-model';
import { resetTree, useTree } from './tree-store';

// The workspace name menu: who is signed in, Ayarlar (the theme moved to
// Ayarlar > Tercihler with Task 13) and sign out.

/** The workspace's icon (R20), else the first letter of its name. */
export function WorkspaceBadge({ large }: { large?: boolean }) {
  const ws = useTree().tree?.workspace;
  return (
    <span className={`workspace-avatar${large ? ' large' : ''}${ws?.icon ? ' icon' : ''}`} aria-hidden>
      {ws?.icon ?? [...workspaceLabel(ws?.name)][0]}
    </span>
  );
}

export function WorkspaceMenu({ anchor, user, onClose }: { anchor: Anchor; user: User; onClose: () => void }) {
  const m = useT();
  const ws = useTree().tree?.workspace;
  return (
    <Popover anchor={anchor} onClose={onClose} role="menu" label={m.sidebar.workspaceMenu} width={280}>
      <div className="menu-account">
        <WorkspaceBadge large />
        <span className="menu-account-text">
          <span className="menu-account-name">{workspaceLabel(ws?.name)}</span>
          <span className="menu-account-email">{user.email}</span>
        </span>
      </div>
      <MenuDivider />
      <MenuItem
        icon={<Settings size={16} />}
        label={m.workspaceMenu.settings}
        onSelect={() => {
          onClose();
          openSettings('account');
        }}
      />
      <MenuDivider />
      <MenuItem
        icon={<LogOut size={16} />}
        label={m.workspaceMenu.logout}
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
