import { LogOut, Monitor, Moon, Sun } from 'lucide-react';
import { api, type User } from '../api';
import { tr } from '../i18n/tr';
import { navigate } from '../router';
import { setTheme, useThemeChoice } from '../theme';
import { MenuDivider, MenuItem, Popover, type Anchor } from '../ui/Popover';
import { resetTree } from './tree-store';

// The workspace name menu: who is signed in, the theme (light, dark, system;
// moves to Ayarlar > Tercihler with Task 13) and sign out.

export function WorkspaceMenu({ anchor, user, onClose }: { anchor: Anchor; user: User; onClose: () => void }) {
  const theme = useThemeChoice();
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
      <div className="menu-heading">{tr.workspaceMenu.theme}</div>
      <MenuItem kind="radio" checked={theme === 'light'} icon={<Sun size={16} />} label={tr.workspaceMenu.light} onSelect={() => setTheme('light')} />
      <MenuItem kind="radio" checked={theme === 'dark'} icon={<Moon size={16} />} label={tr.workspaceMenu.dark} onSelect={() => setTheme('dark')} />
      <MenuItem kind="radio" checked={theme === 'system'} icon={<Monitor size={16} />} label={tr.workspaceMenu.system} onSelect={() => setTheme('system')} />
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
